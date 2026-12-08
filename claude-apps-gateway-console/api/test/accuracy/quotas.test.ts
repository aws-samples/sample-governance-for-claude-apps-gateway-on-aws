// L2 accuracy for spend caps (admin API cents → USD), the neverSignedIn decision matrix and the outdated-client input.
import { describe, it, expect, vi } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { FIXED_NOW } from '../harness/settings.js';
import { cents } from '../../src/core/admin.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { evaluate } from '../harness/insightsEval.js';
import { cognitoFixtures } from '../harness/directory.js';
import { makePromResponder, genTelemetry } from '../harness/promFake.js';
import { insightsTs, type AuditLine } from '../harness/logGen.js';
import type { AdminResponder } from '../harness/fakeFetch.js';

const SUB_A = '9478b418-0000-7000-8000-fb96981cad0a', SUB_B = 'bbbbbbbb-0000-7000-8000-000000000002';
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const effectiveRows = [
  { scope: { type: 'user', user_id: SUB_A }, groups: [], actor: { type: 'user_actor', user_id: SUB_A, name: null, email_address: 'a@x.test', deleted: false }, amount: '5000', currency: 'USD', period: 'monthly', source: { type: 'organization' }, spend_limit_id: 'sl_1', period_to_date_spend: '2228.850' },
  { scope: { type: 'user', user_id: SUB_B }, groups: ['g1'], actor: { type: 'user_actor', user_id: SUB_B, name: 'B', email_address: 'b@x.test', deleted: false }, amount: null, currency: 'USD', period: 'monthly', source: null, spend_limit_id: null, period_to_date_spend: '125.000' },
];
const limits = [
  { id: 'sl_1', type: 'spend_limit', scope: { type: 'organization' }, amount: '100000', period: 'monthly' },
  { id: 'sl_2', type: 'spend_limit', scope: { type: 'rbac_group', rbac_group_id: 'g1' }, amount: '20000', period: 'monthly' },
  { id: 'sl_3', type: 'spend_limit', scope: { type: 'user', user_id: SUB_A }, amount: '5000', period: 'monthly' },
  { id: 'sl_4', type: 'spend_limit', scope: { type: 'user', user_id: SUB_B }, amount: null, period: 'daily' },
];
export const adminResponder: AdminResponder = (url, init) => {
  expect((init?.headers as Record<string, string>)['x-api-key']).toBe('k');
  if (url.pathname === '/v1/organizations/spend_limits/effective') return json({ data: effectiveRows, has_more: false, next_page: null });
  if (url.pathname === '/v1/organizations/spend_limits') return json({ data: limits, has_more: false });
  if (url.pathname === '/v1/organizations/spend_limits/audit') return json({ data: [], has_more: false });
  throw new Error('unexpected admin path ' + url.pathname);
};
const secretK = { 'secrets.GetSecretValueCommand': () => ({ SecretString: 'k' }) };

describe('/quotas/effective and /quotas: cents → USD', () => {
  it('spend 2228.850 cents → 22.2885 USD, cap 5000 cents → 50 USD, utilization = spend/cap; no cap → null', async () => {
    installHarness({ insights: () => [], fetch: { admin: adminResponder }, awsOverrides: secretK });
    const res = await get('/quotas/effective', { period: 'monthly' });
    expect(res.status).toBe(200);
    const b = res.body as { available: boolean; rows: Array<{ userId: string; email: string | null; spendUsd: number; capUsd: number | null; utilization: number | null; period: string }> };
    expect(b.available).toBe(true);
    expect(b.rows).toHaveLength(2);
    expect(b.rows[0]).toMatchObject({ userId: SUB_A, email: 'a@x.test', spendUsd: 22.2885, capUsd: 50, period: 'monthly' });
    expect(b.rows[0].utilization).toBeCloseTo(2228.85 / 5000, 10);
    expect(b.rows[1]).toMatchObject({ userId: SUB_B, spendUsd: 1.25, capUsd: null, utilization: null });
  });
  it('/quotas lists limits with amountUsd = cents(amount) and a per-scope summary', async () => {
    installHarness({ insights: () => [], fetch: { admin: adminResponder }, awsOverrides: secretK });
    const b = (await get('/quotas')).body as { available: boolean; limits: Array<{ id: string; amount: string | null; amountUsd: number | null }>; summary: { organization: number; groups: number; users: number }; meter: { unknownRateModels: string[] } };
    expect(b.available).toBe(true);
    expect(b.limits.map((l) => l.id)).toEqual(limits.map((l) => l.id));
    for (const l of b.limits) expect(l.amountUsd).toBe(cents(l.amount));
    expect(b.limits.map((l) => l.amountUsd)).toEqual([1000, 200, 50, null]);
    expect(b.summary).toEqual({ organization: 1, groups: 1, users: 2 });
    expect(b.meter.unknownRateModels).toEqual([]);
  });
});

describe('/users neverSignedIn decision matrix', () => {
  const users = [
    { sub: 'aaaaaaaa-0000-4000-8000-000000000001', email: 'mint-and-activity@x.test' },
    { sub: 'aaaaaaaa-0000-4000-8000-000000000002', email: 'activity-no-mint@x.test' },
    { sub: 'aaaaaaaa-0000-4000-8000-000000000003', email: 'old-mint-no-activity@x.test' },
    { sub: 'aaaaaaaa-0000-4000-8000-000000000004', email: 'nothing@x.test' },
  ];
  const at = (ms: number, e: Omit<AuditLine, 'ts' | '@timestamp'>): AuditLine => ({ ts: new Date(ms).toISOString(), '@timestamp': insightsTs(ms), ...e });
  const H = 3600e3, D = 86400e3;
  const events: AuditLine[] = [
    at(FIXED_NOW - 2 * D, { evt: 'session.mint', sub: users[0].sub, email: users[0].email, result: 'success', ttl_hours: 1 }),
    at(FIXED_NOW - 2 * D + H, { evt: 'inference', sub: users[0].sub, email: users[0].email, path: '/v1/messages', model: 'claude-opus-5-5', upstream: 'bedrock', status: 200, ms: 900 }),
    at(FIXED_NOW - 3 * D, { evt: 'inference', sub: users[1].sub, email: users[1].email, path: '/v1/messages', model: 'claude-opus-5-5', upstream: 'bedrock', status: 200, ms: 1200 }),
    at(FIXED_NOW - 10 * D, { evt: 'session.mint', sub: users[2].sub, email: users[2].email, result: 'success', ttl_hours: 1 }), // inside 30d, outside the 7d range
  ];
  const MINT_QUERY = 'filter evt = "session.mint" | stats count() as n by sub';
  const run = async (extra: Record<string, (input: unknown, ctx: { queryString?: string }) => unknown> = {}) => {
    installHarness({ insights: (q, from, to) => evaluate(q, events, from, to), fetch: { admin: () => 'network', prom: makePromResponder([]) }, awsOverrides: { ...cognitoFixtures(users), ...extra } });
    const b = (await get('/users', { range: '7d' })).body as { users: Array<{ sub: string; activity: unknown; neverSignedIn: boolean }> };
    return Object.fromEntries(b.users.map((u) => [u.sub, u]));
  };
  it('(a) mint + activity → false; (b) activity without mint → false; (c) 30d mint but no activity in range → false; (d) nothing → true', async () => {
    const by = await run();
    expect(by[users[0].sub]).toMatchObject({ neverSignedIn: false }); expect(by[users[0].sub].activity).not.toBeNull();
    expect(by[users[1].sub]).toMatchObject({ neverSignedIn: false }); expect(by[users[1].sub].activity).not.toBeNull();
    expect(by[users[2].sub]).toMatchObject({ neverSignedIn: false, activity: null });
    expect(by[users[3].sub]).toMatchObject({ neverSignedIn: true, activity: null });
  });
  it('(e) when the 30-day sign-in query fails, nobody is counted as never signed in: active people are false, the rest unknown (null)', async () => {
    let failed = 0;
    const by = await run({ 'logs.GetQueryResultsCommand': (_input, ctx) => { if (ctx.queryString?.includes(MINT_QUERY)) { failed++; return { status: 'Failed' }; } return undefined; } });
    expect(failed).toBeGreaterThan(0);
    expect(by[users[0].sub].neverSignedIn).toBe(false);
    expect(by[users[1].sub].neverSignedIn).toBe(false);
    expect(by[users[2].sub].neverSignedIn).toBeNull();
    expect(by[users[3].sub].neverSignedIn).toBeNull();
    expect(by[users[3].sub].activity).toBeNull();
  });
  it('(e2) still an invite (FORCE_CHANGE_PASSWORD) is never signed in even when the 30-day query fails: no password, no sign-in', async () => {
    const invited = { ...cognitoFixtures(users), 'cognito.ListUsersCommand': () => ({ Users: users.map((u, i) => ({ Username: u.sub, Attributes: [{ Name: 'sub', Value: u.sub }, { Name: 'email', Value: u.email }], UserStatus: i === 3 ? 'FORCE_CHANGE_PASSWORD' : 'CONFIRMED', Enabled: true })) }) };
    installHarness({ insights: (q, from, to) => evaluate(q, events, from, to), fetch: { admin: () => 'network', prom: makePromResponder([]) },
      awsOverrides: { ...invited, 'logs.GetQueryResultsCommand': (_input, ctx) => (ctx.queryString?.includes(MINT_QUERY) ? { status: 'Failed' } : undefined) } });
    const b = (await get('/users', { range: '7d' })).body as { users: Array<{ sub: string; neverSignedIn: boolean | null }> };
    const by = Object.fromEntries(b.users.map((u) => [u.sub, u]));
    expect(by[users[3].sub].neverSignedIn).toBe(true);
    expect(by[users[2].sub].neverSignedIn).toBeNull();
  });
  it('(f) on the gateway\'s meter means signed in, even with the 30-day query failing (scale: it can time out)', async () => {
    const meter = (url: URL) => (url.pathname.endsWith('/effective') ? json({ data: [{ ...effectiveRows[0], scope: { type: 'user', user_id: users[3].sub }, actor: { ...effectiveRows[0].actor, user_id: users[3].sub } }], next_page: null }) : url.pathname.endsWith('/audit') ? json({ data: [], has_more: false }) : json({ data: [], has_more: false }));
    installHarness({ insights: (q, from, to) => evaluate(q, events, from, to), fetch: { admin: meter, prom: makePromResponder([]) },
      awsOverrides: { ...cognitoFixtures(users), ...secretK, 'logs.GetQueryResultsCommand': (_input, ctx) => (ctx.queryString?.includes(MINT_QUERY) ? { status: 'Failed' } : undefined) } });
    const b = (await get('/users', { range: '7d' })).body as { users: Array<{ sub: string; neverSignedIn: boolean | null }> };
    expect(b.users.find((u) => u.sub === users[3].sub)!.neverSignedIn).toBe(false);
  });
  it('(g) a slow 30-day query is given 8 s once; the next /users only checks on it, and uses it once it finishes', async () => {
    let mintStarts = 0; let mintDone = false;
    const slow = { 'logs.StartQueryCommand': (i: unknown) => { if (String((i as { queryString?: string }).queryString).includes(MINT_QUERY)) mintStarts++; return undefined; }, 'logs.GetQueryResultsCommand': (_input: unknown, ctx: { queryString?: string }) => (ctx.queryString?.includes(MINT_QUERY) && !mintDone ? { status: 'Running' } : undefined) };
    vi.useRealTimers(); vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      installHarness({ insights: (q, from, to) => evaluate(q, events, from, to), fetch: { admin: () => 'network', prom: makePromResponder([]) }, awsOverrides: { ...cognitoFixtures(users), ...slow } });
      const p = get('/users', { range: '7d' });
      await vi.advanceTimersByTimeAsync(9_000);
      const r1 = await p;
      expect(r1.status).toBe(200); // an optional figure never holds the answer ("still running")
      expect((r1.body as { users: Array<{ sub: string; neverSignedIn: boolean | null }> }).users.find((u) => u.sub === users[3].sub)!.neverSignedIn).toBeNull();
      expect(mintStarts).toBe(1);
      __clearCacheForTests(); // the page's next refresh (its reads are no longer cached)
      const p2 = get('/users', { range: '7d' });
      await vi.advanceTimersByTimeAsync(1_000);
      await p2; // didn't wait the 8 s again
      expect(mintStarts).toBe(1); // nor start the 30-day query again
      mintDone = true; __clearCacheForTests();
      const p3 = get('/users', { range: '7d' });
      await vi.advanceTimersByTimeAsync(1_000);
      const b3 = (await p3).body as { users: Array<{ sub: string; neverSignedIn: boolean | null }> };
      expect(b3.users.find((u) => u.sub === users[3].sub)!.neverSignedIn).toBe(true); // the same query's answer, now known
      expect(mintStarts).toBe(1);
    } finally { vi.useRealTimers(); vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date'] }); }
  });
  it('/users/:sub agrees with the list for the never-signed-in user and 404s for an unknown principal', async () => {
    installHarness({ insights: (q, from, to) => evaluate(q, events, from, to), fetch: { admin: () => 'network', prom: makePromResponder([]) }, awsOverrides: cognitoFixtures(users) });
    const d = (await get(`/users/${users[3].sub}`, { range: '7d' })).body as { user: { neverSignedIn: boolean } };
    expect(d.user.neverSignedIn).toBe(true);
    const c = (await get(`/users/${users[2].sub}`, { range: '7d' })).body as { user: { neverSignedIn: boolean } };
    expect(c.user.neverSignedIn).toBe(false);
    expect((await get('/users/not-a-user', { range: '7d' })).status).toBe(404);
  });
});

describe('outdated-client input', () => {
  it('/usage/clients reports the cmpVersion-newest cowork version seen (2.10000.0 over 2.9939.4)', async () => {
    const { samples, truth } = genTelemetry({ now: FIXED_NOW });
    expect(truth.versions.cowork.sort()).toEqual(['2.10000.0', '2.9939.4']);
    installHarness({ insights: () => [], fetch: { prom: makePromResponder(samples), admin: () => 'network' } });
    const b = (await get('/usage/clients', { range: '7d' })).body as { newestVersions: Record<string, string>; users: Array<{ newestVersions: Record<string, string>; clients: Array<{ version: string | null }> }> };
    expect(b.newestVersions.cowork).toBe('2.10000.0');
    expect(b.users.map((u) => u.newestVersions.cowork).sort()).toEqual(['2.10000.0', '2.9939.4']);
  });
});
