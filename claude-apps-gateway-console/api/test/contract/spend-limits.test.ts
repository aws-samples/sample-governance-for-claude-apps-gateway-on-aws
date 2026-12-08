// Spend limits redesign: the console API walks the gateway's cursor-paged lists
// once (cached a minute) and serves totals, filter counts, search, sort and pages; a server-built CSV; the caps list's
// read-limit flag; version checks on cap settings and caps (409 + the current value); the cap history's filters.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/router.js';
import { type Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { CAP_READ_LIMIT, csvCell, exportFilename } from '../../src/routes/quotas.js';
import type { AdminResponder } from '../harness/fakeFetch.js';

type B = Record<string, any>;
const ADMIN = 'admin@example.com';
const claimsOf = (email: string, groups: string[]) => ({ email, 'cognito:username': `u-${email}`, 'cognito:groups': groups });
const ADMIN_CLAIMS = claimsOf(ADMIN, ['console-admins']);
const call = (method: string, p: string, opts: { body?: unknown; query?: Record<string, string>; claims?: Record<string, unknown>; headers?: Record<string, string> } = {}) =>
  dispatch({ method, path: p, query: opts.query ?? {}, headers: { 'x-console-session': 't', ...(opts.headers ?? {}) } as Req['headers'], viewerIp: null, claims: opts.claims ?? ADMIN_CLAIMS, body: opts.body }) as Promise<{ status: number; body: B }>;

/* ---------- a fake gateway admin API with cursors and no totals, like 2.1.274 ---------- */
const sub = (i: number) => `user-${String(i).padStart(4, '0')}-0000`;
/** seen: the meter has a row for them (default: they've spent). left: no longer in the directory. */
interface Person { sub: string; email: string; groups: string[]; spendCents: number; seen?: boolean; left?: boolean }
let people: Person[] = [];
let limits: Array<{ id: string; type: 'spend_limit'; scope: B; amount: string | null; period: string; created_at?: string; updated_at?: string }> = [];
let auditLog: Array<B> = [];
const effCalls: string[] = [];
const auditCalls: string[] = [];
const sent: Array<{ method: string; path: string; body?: B }> = [];
let limitPages = 0; // > 0: the caps list always says has_more (to hit the read limit)
const PAGE = 200;
function capFor(p: Person, period: string) {
  const own = limits.find((l) => l.period === period && l.scope.type === 'user' && l.scope.user_id === p.sub);
  if (own) return { l: own, source: { type: 'user', user_id: p.sub } };
  const g = limits.filter((l) => l.period === period && l.scope.type === 'rbac_group' && p.groups.includes(l.scope.rbac_group_id)).sort((a, b) => Number(a.amount) - Number(b.amount))[0];
  if (g) return { l: g, source: { type: 'rbac_group', rbac_group_id: g.scope.rbac_group_id } };
  const o = limits.find((l) => l.period === period && l.scope.type === 'organization');
  return o ? { l: o, source: { type: 'organization' } } : null;
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const admin: AdminResponder = (url, init) => {
  const method = init?.method ?? 'GET';
  const p = url.pathname;
  if (method === 'GET' && p === '/v1/organizations/spend_limits/effective') {
    effCalls.push(url.search);
    const periods = url.searchParams.getAll('period[]');
    const period = periods[0] ?? 'monthly';
    const start = Number(url.searchParams.get('page') ?? 0);
    const sort = url.searchParams.get('sort');
    // Like 2.1.309 (recorded 2026-11-04): only spend_desc is accepted, and only with exactly one period[].
    if (sort !== null && sort !== 'spend_desc') return json({ type: 'error', error: { type: 'invalid_request_error', message: 'sort: must be spend_desc' } }, 400);
    if (sort && periods.length !== 1) return json({ type: 'error', error: { type: 'invalid_request_error', message: 'sort=spend_desc requires exactly one period[]' } }, 400);
    // The plain list is everyone the meter has seen, $0 this period included, people who left included, in the
    // gateway's own order (not by spend). sort=spend_desc keeps only people with spend this period. Asked by id, it
    // answers for anyone.
    const ids = url.searchParams.getAll('user_ids[]');
    const seen = (x: Person) => x.seen ?? x.spendCents > 0;
    const listed = ids.length ? people.filter((x) => ids.includes(x.sub)) : people.filter(seen);
    const sorted = sort ? listed.filter((x) => x.spendCents > 0).sort((a, b) => b.spendCents - a.spendCents) : [...listed].reverse();
    // Someone the gateway hasn't seen sign in has no email or groups there (asked by id it still answers, with the cap).
    const data = sorted.slice(start, start + PAGE).map((x) => { const c = capFor(x, period); return { scope: { type: 'user', user_id: x.sub }, groups: seen(x) ? x.groups : [], actor: { type: 'user_actor', user_id: x.sub, name: null, email_address: seen(x) ? x.email : null, deleted: false }, amount: c?.l.amount ?? null, currency: 'USD', period, source: c?.source ?? null, spend_limit_id: c?.l.id ?? null, period_to_date_spend: String(x.spendCents) }; });
    return json({ data, next_page: start + PAGE < sorted.length ? String(start + PAGE) : null });
  }
  if (method === 'GET' && p === '/v1/organizations/spend_limits/audit') {
    auditCalls.push(url.search);
    const after = url.searchParams.get('after_id');
    const limit = Number(url.searchParams.get('limit') ?? 100);
    const from = after ? auditLog.findIndex((r) => r.id === after) + 1 : 0;
    const data = auditLog.slice(from, from + limit);
    return json({ data, has_more: from + limit < auditLog.length });
  }
  if (method === 'GET' && p === '/v1/organizations/spend_limits') {
    if (limitPages) { const after = Number((url.searchParams.get('after_id') ?? 'spl_0').slice(4)); const data = Array.from({ length: 100 }, (_, i) => ({ id: `spl_${after + i + 1}`, type: 'spend_limit', scope: { type: 'user', user_id: sub(after + i + 1) }, amount: '1000', period: 'monthly' })); return json({ data, has_more: true, last_id: data.at(-1)!.id }); }
    return json({ data: limits, has_more: false });
  }
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  sent.push({ method, path: p, body });
  if (method === 'POST' && p === '/v1/organizations/spend_limits') {
    const key = (s: B) => `${s.type}|${s.user_id ?? s.rbac_group_id ?? ''}`;
    let l = limits.find((x) => key(x.scope) === key(body.scope) && x.period === body.period);
    const before = l ? { ...l } : null;
    if (l) { l.amount = body.amount; l.updated_at = '2026-10-03T20:30:00Z'; } else { l = { id: `spl_n${limits.length + 1}`, type: 'spend_limit', ...body, created_at: '2026-10-03T20:30:00Z' }; limits.push(l!); }
    auditLog.unshift({ id: `aud_${auditLog.length + 1}`, created_at: '2026-10-03T20:30:00Z', actor: 'admin-key:operator', action: before ? 'spend_limit.update' : 'spend_limit.create', target_id: l!.id, before, after: { ...l } });
    return json(l);
  }
  if (method === 'DELETE') {
    const id = p.split('/').pop(); const l = limits.find((x) => x.id === id);
    limits = limits.filter((x) => x.id !== id);
    auditLog.unshift({ id: `aud_${auditLog.length + 1}`, created_at: '2026-10-03T20:30:00Z', actor: 'admin-key:operator', action: 'spend_limit.delete', target_id: id, before: l, after: null });
    return json({ type: 'spend_limit_deleted', id });
  }
  throw new Error(`unexpected admin call ${method} ${p}`);
};
let stored: string | null = null;
let secretFails = 0;
const overrides = {
  'secrets.GetSecretValueCommand': (i: unknown) => { if (secretFails > 0) { secretFails--; throw Object.assign(new Error('ExpiredToken'), { name: 'ExpiredTokenException' }); } return { SecretString: (i as B).SecretId.endsWith('write-key') ? 'WRITE' : 'READ' }; },
  'cognito.ListUsersCommand': () => ({ Users: people.filter((x) => !x.left).map((x) => ({ Username: x.sub, Attributes: [{ Name: 'sub', Value: x.sub }, { Name: 'email', Value: x.email }], UserStatus: 'CONFIRMED', Enabled: true })) }),
  'cognito.AdminListGroupsForUserCommand': (i: unknown) => ({ Groups: (people.find((x) => x.sub === (i as B).Username)?.groups ?? []).map((g) => ({ GroupName: g })) }),
  'cognito.ListGroupsCommand': () => ({ Groups: [] }),
  'logs.StartQueryCommand': () => ({ queryId: 'q' }),
  'logs.GetQueryResultsCommand': () => ({ status: 'Complete', results: [] }),
  's3.GetObjectCommand': (i: unknown) => { const k = String((i as B).Key); if (k === 'console/settings.json') { if (!stored) throw Object.assign(new Error('nope'), { name: 'NoSuchKey' }); return { Body: { transformToString: async () => stored } }; } if (k.startsWith('console/')) throw Object.assign(new Error('nope'), { name: 'NoSuchKey' }); return undefined; },
  's3.ListObjectsV2Command': () => ({ Contents: [] }),
  's3.PutObjectCommand': (i: unknown) => { stored = String((i as B).Body); return {}; },
};

/** 450 people: spend falls with the index; 0-9 are in eng (group cap $50), 10-19 have their own $20 cap, 20 is at $0. */
function seed() {
  people = Array.from({ length: 450 }, (_, i) => ({ sub: sub(i), email: `person-${i}@example.com`, groups: i < 10 ? ['eng'] : i === 30 ? ['=cmd'] : [], spendCents: (450 - i) * 10 }));
  limits = [
    { id: 'spl_eng', type: 'spend_limit', scope: { type: 'rbac_group', rbac_group_id: 'eng' }, amount: '5000', period: 'monthly', created_at: '2026-10-01T00:00:00Z' },
    ...Array.from({ length: 10 }, (_, k) => ({ id: `spl_u${10 + k}`, type: 'spend_limit' as const, scope: { type: 'user', user_id: sub(10 + k) }, amount: '2000', period: 'monthly', created_at: '2026-10-01T00:00:00Z' })),
    { id: 'spl_zero', type: 'spend_limit', scope: { type: 'user', user_id: sub(20) }, amount: '0', period: 'monthly' },
  ];
  auditLog = [];
}
beforeEach(() => {
  seed(); effCalls.length = 0; auditCalls.length = 0; sent.length = 0; limitPages = 0; stored = null; secretFails = 0;
  process.env.CONSOLE_ONBOARDING = 'on';
  installHarness({ fetch: { admin }, awsOverrides: overrides, settings: { consoleAdminEmail: ADMIN } });
});
afterEach(() => { delete process.env.CONSOLE_ONBOARDING; });

describe('GET /quotas/effective: pages, totals and counts from a cached full walk', () => {
  it('walks every gateway page (the opaque next_page passed back as page), then serves page 1 of 25', async () => {
    const r = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    expect(r.status).toBe(200);
    expect(effCalls).toEqual(['?period%5B%5D=monthly&limit=200', '?period%5B%5D=monthly&limit=200&page=200', '?period%5B%5D=monthly&limit=200&page=400']);
    expect(r.body).toMatchObject({ available: true, period: 'monthly', page: 1, limit: 25, pageCount: 18, total: 450, sort: 'spend_desc', filter: 'all', hasMore: true, truncated: false });
    expect(r.body.rows).toHaveLength(25);
    expect(r.body.rows[0]).toMatchObject({ userId: sub(0), spendUsd: 45, capUsd: 50, capSource: { type: 'rbac_group', rbac_group_id: 'eng' } });
    // KPIs from everyone, not from the page: sum of (450..1) × 10 cents; 0-9 are at 90%+ of $50, 10-19 are at 100%+ of $20.
    expect(r.body.totals).toMatchObject({ people: 450, spentUsd: (450 * 451 / 2) / 10, near: 20, highest: { userId: sub(10) } });
    expect(r.body.counts).toEqual({ all: 450, capped: 21, near: 20, none: 429, suspended: 0 });
  });
  it('pages, filters, searches and sorts on the server, and reuses the walk for a minute', async () => {
    await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    const p3 = await call('GET', '/quotas/effective', { query: { period: 'monthly', page: '3' } });
    expect(p3.body.rows[0].userId).toBe(sub(50));
    const near = await call('GET', '/quotas/effective', { query: { period: 'monthly', filter: 'near', sort: 'used_desc' } });
    expect(near.body).toMatchObject({ total: 20, pageCount: 1, hasMore: false });
    expect(near.body.rows.slice(0, 10).map((x: B) => x.userId)).toEqual(Array.from({ length: 10 }, (_, k) => sub(10 + k)));
    const q = await call('GET', '/quotas/effective', { query: { period: 'monthly', q: 'person-44' } });
    expect(q.body.rows.map((x: B) => x.email)).toEqual(['person-44@example.com', ...Array.from({ length: 10 }, (_, k) => `person-${440 + k}@example.com`)]);
    expect(q.body.counts.all).toBe(450); // pill counts cover everyone, like People
    const group = await call('GET', '/quotas/effective', { query: { period: 'monthly', q: 'eng', sort: 'name_asc', limit: '5' } });
    expect(group.body.total).toBe(10);
    expect(group.body.rows.map((x: B) => x.email)).toEqual(['person-0@example.com', 'person-1@example.com', 'person-2@example.com', 'person-3@example.com', 'person-4@example.com']);
    expect(effCalls).toHaveLength(3); // one walk
    const past = await call('GET', '/quotas/effective', { query: { period: 'monthly', page: '99' } });
    expect(past.body.page).toBe(18);
  });
  it('a $0 cap is blocked with no share; the old ?user= shape still works', async () => {
    const r = await call('GET', '/quotas/effective', { query: { period: 'monthly', q: 'person-20@' } });
    expect(r.body.rows[0]).toMatchObject({ blocked: true, utilization: null, capUsd: 0 });
    const one = await call('GET', '/quotas/effective', { query: { user: sub(3) } });
    expect(one.body.available).toBe(true);
    expect(one.body.total).toBeUndefined();
    expect(effCalls.at(-1)).toBe(`?user_ids%5B%5D=${sub(3)}&limit=200`);
  });
  it('a failed walk says why and is not cached', async () => {
    installHarness({ fetch: { admin: () => 'network' }, awsOverrides: overrides, settings: { consoleAdminEmail: ADMIN } });
    expect((await call('GET', '/quotas/effective', { query: { period: 'monthly' } })).body).toMatchObject({ available: false, reason: 'network', rows: [] });
    installHarness({ fetch: { admin }, awsOverrides: overrides, settings: { consoleAdminEmail: ADMIN } });
    expect((await call('GET', '/quotas/effective', { query: { period: 'monthly' } })).body).toMatchObject({ available: true, total: 450 });
  });
  it('a failed admin-key read is not cached (after credentials are refreshed the next request reads it again)', async () => {
    secretFails = 1;
    expect((await call('GET', '/quotas/effective', { query: { period: 'weekly' } })).body).toMatchObject({ available: false, reason: 'no_key' });
    expect((await call('GET', '/quotas/effective', { query: { period: 'weekly' } })).body).toMatchObject({ available: true });
  });
});

describe('a fresh period: everyone in the directory is listed, not only people who have spent (2026-11-04 finding)', () => {
  /** 1 November: the 450 spent last month (the meter remembers them at $0); one was invited and never signed in;
   *  two have left: one with an old cap and nothing spent, one who spent this month before leaving. */
  function freshMonth() {
    for (const p of people) { p.seen = true; p.spendCents = 0; }
    people.push(
      { sub: sub(900), email: 'harr@example.com', groups: [], spendCents: 0, seen: false },
      { sub: sub(950), email: 'gone@example.com', groups: [], spendCents: 0, seen: true, left: true },
      { sub: sub(951), email: 'spent-then-left@example.com', groups: [], spendCents: 300, seen: true, left: true },
    );
    limits.push(
      { id: 'spl_harr', type: 'spend_limit', scope: { type: 'user', user_id: sub(900) }, amount: '1500', period: 'monthly' },
      { id: 'spl_gone', type: 'spend_limit', scope: { type: 'user', user_id: sub(950) }, amount: '1500', period: 'monthly' },
    );
  }
  it('lists the directory (with the cap the gateway applies) plus anyone else with spend; never sends sort', async () => {
    freshMonth();
    const r = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    expect(r.body).toMatchObject({ available: true, total: 452, truncated: false });
    expect(r.body.totals).toMatchObject({ people: 452, spentUsd: 3 });
    // 21 seeded caps + harr's own; gone's cap isn't counted (they left and spent nothing; it's on All caps)
    expect(r.body.counts).toMatchObject({ all: 452, capped: 22, none: 430 });
    expect(effCalls.every((x) => !x.includes('sort'))).toBe(true);
    // the one person with spend first, then everyone at $0 by name (stable across refreshes)
    expect(r.body.rows[0]).toMatchObject({ userId: sub(951), spendUsd: 3, email: 'spent-then-left@example.com' });
    expect(r.body.rows[1].email).toBe('harr@example.com');
    expect(r.body.rows.slice(2, 5).map((x: B) => x.email)).toEqual(['person-0@example.com', 'person-1@example.com', 'person-10@example.com']);
    expect(r.body.rows.some((x: B) => x.userId === sub(950))).toBe(false);
  });
  it('search, the capped filter and export find someone who has never signed in, by their directory email', async () => {
    freshMonth();
    const q = await call('GET', '/quotas/effective', { query: { period: 'monthly', q: 'harr' } });
    expect(q.body.rows).toHaveLength(1);
    expect(q.body.rows[0]).toMatchObject({ userId: sub(900), email: 'harr@example.com', spendUsd: 0, capUsd: 15, capSource: { type: 'user', user_id: sub(900) } });
    const capped = await call('GET', '/quotas/effective', { query: { period: 'monthly', filter: 'capped', limit: '100' } });
    expect(capped.body.total).toBe(22);
    const ex = await call('GET', '/quotas/export', { query: { period: 'monthly' } });
    expect(ex.body.rows).toBe(452);
    expect(ex.body.csv).toContain(`harr@example.com,,${sub(900)},,monthly,0,15,person,0,`);
  });
  it('one person asked for by id gets a row at $0 (offboarding snapshots it), not nothing', async () => {
    freshMonth();
    const one = await call('GET', '/quotas/effective', { query: { user: sub(900), period: 'monthly' } });
    expect(one.body.rows).toEqual([expect.objectContaining({ userId: sub(900), spendUsd: 0, capUsd: 15 })]);
    expect(effCalls.at(-1)).not.toContain('sort');
  });
  it('Overview, People, Cost and Spend limits agree: totals, and Cost lists only people who cost something', async () => {
    freshMonth();
    const q = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    const u = await call('GET', '/users', { query: { range: '24h' } });
    const c = await call('GET', '/cost/by-user', { query: { range: '24h' } });
    const o = await call('GET', '/overview', { query: { range: '24h' } });
    expect(u.body.users.find((x: B) => x.sub === sub(900)).spend).toMatchObject({ monthToDate: 0, cap: 15, source: 'user' });
    expect(c.body.totals.meterMonthToDateUsd).toBe(3);
    expect(c.body.rows.find((x: B) => x.sub === sub(951))).toMatchObject({ telemetryUsd: 0, meterMonthToDateUsd: 3 });
    expect(c.body.rows.filter((x: B) => !x.telemetryUsd && !x.meterMonthToDateUsd)).toEqual([]);
    expect(o.body.spend).toMatchObject({ enabled: true, monthToDateUsd: q.body.totals.spentUsd, truncated: false });
    expect(o.body.spend.suspended).toBe(q.body.counts.suspended);
  });
  it('if the directory can\'t be read, every row the gateway returned is listed rather than hiding anyone', async () => {
    freshMonth();
    installHarness({ fetch: { admin }, awsOverrides: { ...overrides, 'cognito.ListUsersCommand': () => { throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); } }, settings: { consoleAdminEmail: ADMIN } });
    const r = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    expect(r.body).toMatchObject({ available: true, total: 452 }); // 450 + gone + spent-then-left (harr isn't on the meter)
    expect(r.body.rows.some((x: B) => x.userId === sub(950))).toBe(true);
  });
});

describe('every page shows the same month-to-date figures (full walk, not one page of 200)', () => {
  it('/users, /cost/by-user and /quotas/effective agree on spend for all 450 people; zero-spend people get the gateway cap', async () => {
    people.push({ sub: sub(900), email: 'new@example.com', groups: ['eng'], spendCents: 0 }, { sub: sub(901), email: 'fresh@example.com', groups: [], spendCents: 0 });
    limits.push({ id: 'spl_fresh', type: 'spend_limit', scope: { type: 'user', user_id: sub(901) }, amount: '700', period: 'monthly' });
    const q = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    const u = await call('GET', '/users', { query: { range: '24h' } });
    const c = await call('GET', '/cost/by-user', { query: { range: '24h' } });
    expect(q.body.totals.people).toBe(452); // the two with no spend yet are listed too (they're in the directory)
    const usersSum = u.body.users.reduce((a: number, x: B) => a + (x.spend?.monthToDate ?? 0), 0);
    expect(Math.round(usersSum * 100) / 100).toBe(Math.round(q.body.totals.spentUsd * 100) / 100);
    expect(Math.round(c.body.totals.meterMonthToDateUsd * 100) / 100).toBe(Math.round(q.body.totals.spentUsd * 100) / 100);
    // past the first 200 spenders: their real spend, not $0 or "—"
    const p300 = u.body.users.find((x: B) => x.sub === sub(300));
    expect(p300.spend).toMatchObject({ monthToDate: 15, cap: null }); // (450-300) × 10 cents
    // no spend yet: the cap the gateway applies (group eng $50 / their own $7), not a console guess
    expect(u.body.users.find((x: B) => x.sub === sub(900)).spend).toMatchObject({ monthToDate: 0, cap: 50, source: 'rbac_group' });
    expect(u.body.users.find((x: B) => x.sub === sub(901)).spend).toMatchObject({ monthToDate: 0, cap: 7, source: 'user' });
    expect(effCalls.some((x) => x.includes('user_ids'))).toBe(true);
  });
  it('over + near on Overview\'s definition (capCounts) equals Spend limits\' "At 75%+"', async () => {
    const { capCounts, monthlySpend } = await import('../../src/routes/quotas.js');
    const m = await monthlySpend();
    const c = capCounts(m.rows);
    const q = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    expect(c.overCap + c.nearCap).toBe(q.body.totals.near);
    expect(c.overCap + c.nearCap).toBeGreaterThan(0);
  });
});

describe('a cap changed elsewhere shows on the next read (another Lambda instance, another tab, the gateway itself)', () => {
  it('cached caps, spend and history follow the gateway\'s newest audit entry, not only this instance\'s own writes', async () => {
    const before = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    const row = (b: B) => b.rows.find((r: B) => r.userId === sub(10)) ?? null;
    expect(row(before.body).capUsd).toBe(20);
    // out of band: not through this API, so nothing here invalidated its cache
    limits.find((l) => l.id === 'spl_u10')!.amount = '7700';
    auditLog.unshift({ id: 'aud_oob', created_at: '2026-10-11T04:00:00Z', actor: 'admin-key:operator', action: 'spend_limit.upsert', target_id: 'spl_u10', before: { scope: { type: 'user', user_id: sub(10) }, amount: '2000', period: 'monthly' }, after: { scope: { type: 'user', user_id: sub(10) }, amount: '7700', period: 'monthly' } });
    vi.setSystemTime(new Date(Date.now() + 2100)); // the newest-change check itself is shared for 2 s (the harness clock is fixed)
    expect(row((await call('GET', '/quotas/effective', { query: { period: 'monthly' } })).body).capUsd).toBe(77);
    expect((await call('GET', '/quotas')).body.limits.find((l: B) => l.id === 'spl_u10').amountUsd).toBe(77);
    expect((await call('GET', '/quotas/audit', {})).body.rows[0].id).toBe('aud_oob');
  });
});

describe('GET /quotas: the caps list says when it hit the read limit', () => {
  it('truncated: false normally; true past the read limit (10,000 caps) instead of stopping silently', async () => {
    expect((await call('GET', '/quotas')).body).toMatchObject({ available: true, truncated: false, settingsVersion: 'deploy' });
    limitPages = 1; __clearCacheForTests();
    const r = await call('GET', '/quotas');
    expect(r.body.truncated).toBe(true);
    expect(r.body.limits).toHaveLength(CAP_READ_LIMIT);
    expect(CAP_READ_LIMIT).toBe(10_000); // 1,000 was below the 3,500+ own caps of 5,000 console-invited people
  });
});

describe('GET /quotas/export', () => {
  it('builds the CSV for every matching row (not just a page), formula-safe, with a filename without colons', async () => {
    const r = await call('GET', '/quotas/export', { query: { period: 'monthly' } });
    expect(r.status).toBe(200);
    expect(r.body.rows).toBe(450);
    expect(r.body.filename).toMatch(/^gateway-spend-monthly-all-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.csv$/);
    expect(r.body.filename).not.toContain(':');
    const lines = r.body.csv.trim().split('\r\n');
    expect(lines).toHaveLength(451);
    expect(lines[0]).toBe('email,name,user_id,groups,period,spend_usd,cap_usd,cap_from,used_pct,state');
    expect(lines[1]).toBe(`person-0@example.com,,${sub(0)},eng,monthly,45,50,group eng,90,`);
    expect(lines.find((l: string) => l.startsWith('person-30@'))).toContain(",'=cmd,");
    const near = await call('GET', '/quotas/export', { query: { period: 'monthly', filter: 'near' } });
    expect(near.body.rows).toBe(20);
    expect(near.body.filename).toContain('-near-');
  });
  it('csvCell neutralises formulas and quotes separators', () => {
    expect(['=1+1', '+1', '-1', '@SUM(A1)', 'a,b', 'say "hi"', 'plain'].map(csvCell)).toEqual(["'=1+1", "'+1", "'-1", "'@SUM(A1)", '"a,b"', '"say ""hi"""', 'plain']);
    expect(csvCell(-1)).toBe('-1');
    // A formula behind spaces, a leading tab, booleans and empty values (the browser exports share this rule).
    expect([' =HYPERLINK("http://x")', '\t=1', true, null, undefined, Number.NaN].map(csvCell)).toEqual(['"\' =HYPERLINK(""http://x"")"', "'\t=1", 'true', '', '', '']);
    expect(exportFilename('daily', 'none', new Date('2026-10-10T14:02:03.456Z'))).toBe('gateway-spend-daily-none-2026-10-10T14-02-03Z.csv');
  });
  it('viewers may export; a failed read is an error with the gateway message', async () => {
    expect((await call('GET', '/quotas/export', { query: { period: 'monthly' }, claims: claimsOf('v@example.com', ['console-viewers']) })).status).toBe(200);
    __clearCacheForTests();
    installHarness({ fetch: { admin: () => 'network' }, awsOverrides: overrides, settings: { consoleAdminEmail: ADMIN } });
    const r = await call('GET', '/quotas/export', { query: { period: 'monthly' } });
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ error: 'network', message: expect.stringContaining('Gateway unreachable') });
  });
});

describe('PUT /settings/console: version check', () => {
  it('GET returns a version; a save with an old version is refused with the current value', async () => {
    process.env.CONSOLE_DEFAULT_MONTHLY_CAP_USD = '10';
    try {
      const g = await call('GET', '/settings/console');
      expect(g.body).toMatchObject({ defaultMonthlyCapUsd: 10, version: 'deploy' });
      const a = await call('PUT', '/settings/console', { body: { defaultMonthlyCapUsd: 20, version: 'deploy' } });
      expect(a.status).toBe(200);
      expect(a.body.version).toBe(a.body.updatedAt);
      // Someone else's tab still holds "deploy".
      const stale = await call('PUT', '/settings/console', { body: { defaultMonthlyCapUsd: 12, version: 'deploy' } });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ error: 'changed', current: { defaultMonthlyCapUsd: 20, updatedBy: ADMIN, version: a.body.version } });
      expect(JSON.parse(stored!).defaultMonthlyCapUsd).toBe(20);
      // If-Match works too; "Save $12.00 instead" re-sends with the version it was shown.
      expect((await call('PUT', '/settings/console', { body: { defaultMonthlyCapUsd: 12 }, headers: { 'if-match': 'deploy' } })).status).toBe(409);
      const again = await call('PUT', '/settings/console', { body: { defaultMonthlyCapUsd: 12, version: stale.body.current.version } });
      expect(again.status).toBe(200);
      expect(JSON.parse(stored!).defaultMonthlyCapUsd).toBe(12);
    } finally { delete process.env.CONSOLE_DEFAULT_MONTHLY_CAP_USD; }
  });
});

describe('PUT /quotas/caps: what the panel showed is re-checked just before writing', () => {
  it('refuses with 409 and the current cap when it changed; nothing is sent', async () => {
    limits.find((l) => l.id === 'spl_u10')!.amount = '2500';
    limits.find((l) => l.id === 'spl_u10')!.updated_at = '2026-10-03T14:02:00Z';
    const r = await call('PUT', '/quotas/caps', { body: { scope: 'user', users: [sub(10), sub(11)], period: 'monthly', amountUsd: 30, expected: { [sub(10)]: { id: 'spl_u10', amountUsd: 20 }, [sub(11)]: { id: 'spl_u11', amountUsd: 20 } } } });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'changed', conflicts: [{ target: sub(10), expected: { id: 'spl_u10', amountUsd: 20 }, current: { id: 'spl_u10', amountUsd: 25, updatedAt: '2026-10-03T14:02:00Z' } }] });
    expect(sent).toEqual([]);
  });
  it('a cap that appeared since (expected none) is a conflict too; matching expectations write and link the audit entry', async () => {
    const appeared = await call('PUT', '/quotas/caps', { body: { scope: 'rbac_group', group: 'eng', period: 'weekly', amountUsd: 5, expected: { 'group:eng': { id: null, amountUsd: null } } } });
    expect(appeared.status).toBe(200);
    const late = await call('PUT', '/quotas/caps', { body: { scope: 'rbac_group', group: 'eng', period: 'weekly', amountUsd: 6, expected: { 'group:eng': { id: null, amountUsd: null } } } });
    expect(late.status).toBe(409);
    expect(late.body.conflicts[0].current.amountUsd).toBe(5);
    const r = await call('PUT', '/quotas/caps', { body: { scope: 'user', users: [sub(10)], period: 'monthly', amountUsd: null, expected: { [sub(10)]: { id: 'spl_u10', amountUsd: 20 } } } });
    expect(r.status).toBe(200);
    expect(r.body.results).toEqual([{ target: sub(10), ok: true, message: 'Cap removed.', auditId: auditLog[0].id }]);
    expect(sent.at(-1)).toEqual({ method: 'DELETE', path: '/v1/organizations/spend_limits/spl_u10', body: undefined });
  });
  it('the 409 says who changed it: the newest audit entry for that scope and period (07·6 "changed by console")', async () => {
    limits.find((l) => l.id === 'spl_u10')!.amount = '2500';
    auditLog = [{ id: 'aud_9', created_at: '2026-10-03T14:02:00Z', actor: 'admin-key:operator', action: 'spend_limit.update', target_id: 'spl_u10', before: { scope: { type: 'user', user_id: sub(10) }, amount: '2000', period: 'monthly' }, after: { scope: { type: 'user', user_id: sub(10) }, amount: '2500', period: 'monthly' } }];
    const r = await call('PUT', '/quotas/caps', { body: { scope: 'user', users: [sub(10)], period: 'monthly', amountUsd: 30, expected: { [sub(10)]: { id: 'spl_u10', amountUsd: 20 } } } });
    expect(r.status).toBe(409);
    expect(r.body.conflicts[0].current).toMatchObject({ amountUsd: 25, updatedBy: 'admin-key:operator' });
    auditLog = [];
    const unknown = await call('PUT', '/quotas/caps', { body: { scope: 'user', users: [sub(10)], period: 'monthly', amountUsd: 30, expected: { [sub(10)]: { id: 'spl_u10', amountUsd: 20 } } } });
    expect(unknown.body.conflicts[0].current.updatedBy).toBeNull();
  });
  it('checks every listed target, even ones a later batch writes', async () => {
    limits.find((l) => l.id === 'spl_u12')!.amount = '9900';
    const r = await call('PUT', '/quotas/caps', { body: { scope: 'user', users: [sub(11)], period: 'monthly', amountUsd: 30, expected: { [sub(11)]: { id: 'spl_u11', amountUsd: 20 }, [sub(12)]: { id: 'spl_u12', amountUsd: 20 } } } });
    expect(r.status).toBe(409);
    expect(r.body.conflicts.map((c: B) => c.target)).toEqual([sub(12)]);
  });
  it('validates expected', async () => {
    expect((await call('PUT', '/quotas/caps', { body: { scope: 'user', users: [sub(1)], period: 'monthly', amountUsd: 1, expected: { '../x': { id: null } } } })).status).toBe(400);
    expect((await call('PUT', '/quotas/caps', { body: { scope: 'user', users: [sub(1)], period: 'monthly', amountUsd: 1, expected: [] } })).status).toBe(400);
  });
});

describe('GET /quotas/preview: at most `limit` listed, with a summary of everyone', () => {
  it('lists the people who would be stopped first and counts the rest', async () => {
    const r = await call('GET', '/quotas/preview', { query: { scope: 'organization', period: 'monthly', amount: '1', limit: '50' } });
    expect(r.status).toBe(200);
    expect(r.body.rows).toHaveLength(50);
    expect(r.body.rows.every((x: B) => x.over && x.changes)).toBe(true);
    // 21 keep their own or group cap; of the other 429, everyone who spent $1+ (index ≤ 440) is over a $1 cap.
    expect(r.body.summary).toEqual({ people: 450, changes: 429, over: 420, keep: 21, suspended: 0 });
  });
  it('each row carries the cap they would fall back to without their own (07·2 "No group caps apply to them")', async () => {
    const r = await call('GET', '/quotas/preview', { query: { scope: 'user', users: sub(10), period: 'monthly', amount: '30' } });
    expect(r.status).toBe(200);
    const row = r.body.rows[0];
    expect(row.before.source).toEqual({ type: 'user' });
    expect(row).toHaveProperty('fallback');
    expect(row.fallback.source?.type ?? null).not.toBe('user');
  });
});

describe('GET /quotas/audit: walked once, filtered and paged with a total', () => {
  const entry = (i: number, over: Partial<B> = {}) => ({ id: `aud_${String(i).padStart(4, '0')}`, created_at: new Date(Date.UTC(2026, 9, 3) - i * 60e3).toISOString(), actor: 'admin-key:operator', action: 'spend_limit.create', target_id: `spl_${i}`, before: null, after: { scope: { type: 'user', user_id: sub(i % 40) }, amount: '1000', period: 'monthly' }, ...over });
  beforeEach(() => {
    auditLog = Array.from({ length: 230 }, (_, i) => entry(i, i % 3 === 1 ? { action: 'spend_limit.update', before: { scope: { type: 'user', user_id: sub(i % 40) }, amount: '500', period: 'monthly' } } : i % 3 === 2 ? { action: 'spend_limit.delete', before: { scope: { type: 'user', user_id: sub(i % 40) }, amount: '500', period: 'daily' }, after: null } : {}));
    auditLog[5] = entry(5, { after: { scope: { type: 'rbac_group', rbac_group_id: 'eng' }, amount: '100', period: 'monthly' } });
  });
  it('walks with the string cursor as given (no NaN) and serves a total and page count', async () => {
    const r = await call('GET', '/quotas/audit', {});
    // ?limit=1 is the newest-change check every cached cap read keys on (see capsVersion)
    expect(auditCalls.filter((x) => x !== '?limit=1')).toEqual(['?limit=100', '?limit=100&after_id=aud_0099', '?limit=100&after_id=aud_0199']);
    expect(r.body).toMatchObject({ available: true, total: 230, all: 230, page: 1, pageCount: 10, limit: 25, hasMore: true, truncated: false });
    expect(r.body.counts).toEqual({ all: 230, set: 78, changed: 77, removed: 75 }); // entry 5 became a group cap set
    expect(r.body.rows[0]).toMatchObject({ id: 'aud_0000', kind: 'set' });
    const p10 = await call('GET', '/quotas/audit', { query: { page: '10' } });
    expect(p10.body.rows).toHaveLength(5);
    expect(auditCalls.filter((x) => x !== '?limit=1')).toHaveLength(3);
  });
  it('filters by action and period', async () => {
    const removed = await call('GET', '/quotas/audit', { query: { action: 'removed' } });
    expect(removed.body.total).toBe(75);
    expect(removed.body.rows.every((x: B) => x.kind === 'removed')).toBe(true);
    const daily = await call('GET', '/quotas/audit', { query: { period: 'daily' } });
    expect(daily.body.total).toBe(75);
  });
  it('who = a person (sub, email or name before @), a group (its cap and its members\' own caps), or text', async () => {
    const byEmail = await call('GET', '/quotas/audit', { query: { who: 'person-3@example.com' } });
    expect(byEmail.body.who).toEqual({ type: 'user', id: sub(3), label: 'person-3@example.com' });
    expect(byEmail.body.total).toBe(6); // i % 40 === 3 for i < 230
    expect((await call('GET', '/quotas/audit', { query: { who: 'person-3' } })).body.total).toBe(6);
    const g = await call('GET', '/quotas/audit', { query: { who: 'eng' } });
    expect(g.body.who).toMatchObject({ type: 'group', id: 'eng' });
    expect(g.body.who.members).toHaveLength(10);
    // members 0-9: i % 40 < 10 → 60 entries, minus entry 5 rewritten to the group, plus that group entry
    expect(g.body.total).toBe(60);
    const none = await call('GET', '/quotas/audit', { query: { who: 'xyz' } });
    expect(none.body).toMatchObject({ who: { type: 'text', id: 'xyz' }, total: 0, rows: [], pageCount: 1 });
  });
  it('entry=<id> returns the page that holds it (a notification\'s "View change")', async () => {
    const r = await call('GET', '/quotas/audit', { query: { entry: 'aud_0060' } });
    expect(r.body).toMatchObject({ page: 3, entryPage: 3 });
    expect(r.body.rows.some((x: B) => x.id === 'aud_0060')).toBe(true);
  });
});
