// L2 accuracy over the synthetic audit log: route output must equal the generator's ground truth for the settled
// definitions (count_tokens excluded, nearest-rank percentiles, one p50 shared by Overview and Latency, binned series
// summing to totals, UTC day boundaries, zero-filled rpm).
import { describe, it, expect, beforeEach } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { FIXED_NOW } from '../harness/settings.js';
import { genLog, isRequest, midnightOf, hourKey, insightsTs, REJECTED, type AuditLine, type Truth } from '../harness/logGen.js';
import { evaluate } from '../harness/insightsEval.js';
import { cognitoFixtures } from '../harness/directory.js';
import { nearestRank } from '../harness/percentile.js';
import { makePromResponder } from '../harness/promFake.js';

const RANGE = { range: '7d' };
const FROM = FIXED_NOW - 7 * 86400e3;
let events: AuditLine[], truth: Truth;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const sorted = <T>(xs: T[], key: (x: T) => string) => [...xs].sort((a, b) => key(a).localeCompare(key(b)));
const nonIncreasing = (xs: number[]) => xs.every((v, i) => i === 0 || xs[i - 1] >= v);
const HOUR_LABEL = /^\d{4}-\d{2}-\d{2} \d{2}:00:00\.000$/;

beforeEach(() => {
  ({ events, truth } = genLog({ now: FIXED_NOW }));
  installHarness({ insights: (q, from, to) => evaluate(q, events, from, to), awsOverrides: cognitoFixtures(truth.users), fetch: { admin: () => 'network', prom: makePromResponder([]) } });
});

describe('synthetic log sanity', () => {
  it('has the shape the tests rely on', () => {
    expect(events.length).toBeGreaterThan(300);
    expect(truth.requests).toBeGreaterThan(200);
    expect(truth.countTokens).toBeGreaterThan(0);
    expect(truth.c429).toBeGreaterThan(0); expect(truth.c5xx).toBeGreaterThan(0); expect(truth.byStatus['400']).toBeGreaterThan(0);
    expect(truth.byModel[REJECTED].errors).toBe(truth.byStatus['400']);
    expect(truth.users).toHaveLength(3); expect(truth.activeUsers).toBe(2);
    // zero-ms successes exist so `ms > 0` matters
    expect(events.filter((e) => isRequest(e) && e.status === 200 && e.ms === 0).length).toBeGreaterThan(0);
    // boundary events
    const mid = midnightOf(FIXED_NOW - 2 * 86400e3);
    expect(events.some((e) => isRequest(e) && e.ts === new Date(mid - 1000).toISOString())).toBe(true);
    expect(events.some((e) => isRequest(e) && e.ts === new Date(mid).toISOString())).toBe(true);
    expect(events.every((e) => { const t = Date.parse(e.ts); return t > FROM && t < FIXED_NOW; })).toBe(true);
  });
});

describe('/overview', () => {
  it('KPIs equal truth with count_tokens excluded from requests', async () => {
    const res = await get('/overview', RANGE);
    expect(res.status).toBe(200);
    const b = res.body as { requests: { total: number; errors: number; blocked429: number; upstream5xx: number; p50: number | null; countTokens: { total: number; errors: number }; authDenied: number }; users: { active: number; sessions: number; bootstraps: number }; byModel: Array<{ model: string; ok: number; errors: number }>; funnel: Array<{ step: string; n: number }>; prior: { requests: { total: number } } };
    expect(b.requests.total).toBe(truth.requests);
    expect(b.requests.errors).toBe(truth.errors);
    expect(b.requests.blocked429).toBe(truth.c429);
    expect(b.requests.upstream5xx).toBe(truth.c5xx);
    expect(b.requests.countTokens).toMatchObject({ total: truth.countTokens, errors: truth.countTokens });
    expect(b.requests.authDenied).toBe(sum(Object.values(truth.deniedByReason)));
    expect(b.users.active).toBe(truth.activeUsers);
    expect(b.users.sessions).toBe(truth.sessions);
    expect(b.users.bootstraps).toBe(truth.bootstraps);
    expect(b.requests.p50).toBe(nearestRank(truth.latencies, 50));
    expect(b.funnel.find((f) => f.step === 'session.mint')?.n).toBe(truth.sessions);
    expect(b.funnel.find((f) => f.step === 'desktop_bootstrap.serve')?.n).toBe(truth.bootstraps);
    // prior window has no synthetic traffic
    expect(b.prior.requests.total).toBe(0);
  });
  it('byModel equals truth including the (rejected) row, sorted ok desc', async () => {
    const b = (await get('/overview', RANGE)).body as { byModel: Array<{ model: string; ok: number; errors: number }> };
    const expected = Object.entries(truth.byModel).map(([model, m]) => ({ model, ok: m.ok, errors: m.errors }));
    expect(sorted(b.byModel, (x) => x.model)).toEqual(sorted(expected, (x) => x.model));
    expect(nonIncreasing(b.byModel.map((x) => x.ok))).toBe(true);
    expect(b.byModel.find((x) => x.model === REJECTED)).toEqual({ model: REJECTED, ok: 0, errors: truth.byStatus['400'] });
  });
});

describe('/monitoring/traffic', () => {
  it('series sum to truth per class, hourly bins on the grid, byModel n/errors/p50 equal truth', async () => {
    const res = await get('/monitoring/traffic', RANGE);
    expect(res.status).toBe(200);
    const b = res.body as { bin: string; series: Array<{ t: string; ok: number; c4xx: number; c429: number; c5xx: number }>; byModel: Array<{ model: string; n: number; errors: number; p50: number | null }> };
    expect(b.bin).toBe('1h');
    expect(sum(b.series.map((s) => s.ok))).toBe(truth.requests - truth.errors);
    expect(sum(b.series.map((s) => s.c4xx))).toBe(truth.c4xxOther);
    expect(sum(b.series.map((s) => s.c429))).toBe(truth.c429);
    expect(sum(b.series.map((s) => s.c5xx))).toBe(truth.c5xx);
    for (const s of b.series) expect(s.t).toMatch(HOUR_LABEL);
    expect(new Set(b.series.map((s) => s.t))).toEqual(new Set(Object.keys(truth.perHourRequests)));
    for (const s of b.series) expect(s.ok + s.c4xx + s.c429 + s.c5xx).toBe(truth.perHourRequests[s.t]);
    expect(b.series.map((s) => s.t)).toEqual([...b.series.map((s) => s.t)].sort());
    const expected = Object.entries(truth.byModel).map(([model, m]) => ({ model: model === REJECTED ? '(rejected before routing)' : model, n: m.n, errors: m.errors, p50: nearestRank(m.ms, 50) || null }));
    expect(sorted(b.byModel, (x) => x.model)).toEqual(sorted(expected, (x) => x.model));
    expect(nonIncreasing(b.byModel.map((x) => x.n))).toBe(true);
  });
});

describe('/monitoring/latency', () => {
  it('overall percentiles are nearest-rank over status<400 & ms>0 and agree with /overview p50', async () => {
    const [lat, ov] = await Promise.all([get('/monitoring/latency', RANGE), get('/overview', RANGE)]);
    const b = lat.body as { bin: string; series: Array<{ t: string; n: number }>; overall: { p50: number; p95: number; p99: number; n: number } };
    expect(b.overall).toEqual({ p50: nearestRank(truth.latencies, 50), p95: nearestRank(truth.latencies, 95), p99: nearestRank(truth.latencies, 99), n: truth.latencies.length });
    expect(b.overall.p50).toBe((ov.body as { requests: { p50: number } }).requests.p50);
    expect(sum(b.series.map((s) => s.n))).toBe(truth.latencies.length);
    for (const s of b.series) expect(s.t).toMatch(HOUR_LABEL);
  });
});

describe('/monitoring/errors-by-status', () => {
  it('per-status sums equal truth.byStatus buckets', async () => {
    const b = (await get('/monitoring/errors-by-status', RANGE)).body as { series: Array<Record<string, number | string>> };
    const col = (k: string) => sum(b.series.map((s) => Number(s[k])));
    const st = (c: string) => truth.byStatus[c] ?? 0;
    expect(col('s2xx')).toBe(st('200'));
    expect(col('s400')).toBe(st('400'));
    expect(col('s401')).toBe(st('401'));
    expect(col('s403')).toBe(st('403'));
    expect(col('s429')).toBe(st('429'));
    expect(col('s4xxOther')).toBe(sum(Object.entries(truth.byStatus).filter(([c]) => +c >= 400 && +c < 500 && !['400', '401', '403', '429'].includes(c)).map(([, n]) => n)));
    expect(col('s5xx')).toBe(truth.c5xx);
    expect(col('s2xx') + col('s400') + col('s401') + col('s403') + col('s429') + col('s4xxOther') + col('s5xx')).toBe(truth.requests);
  });
});

describe('/security/signins', () => {
  it('issued / refreshes / denied and the reason + path breakdowns equal truth', async () => {
    const b = (await get('/security/signins', RANGE)).body as { issued: number; refreshes: number; denied: number; byReason: Array<{ evt: string; reason: string | null; n: number }>; byPath: Array<{ path: string; n: number }> };
    expect(b.issued).toBe(truth.sessions);
    expect(b.refreshes).toBe(truth.refreshes);
    expect(b.denied).toBe(sum(Object.values(truth.deniedByReason)));
    const expReason = Object.entries(truth.deniedByReason).map(([reason, n]) => ({ evt: 'auth.denied', reason, n }));
    expect(sorted(b.byReason, (x) => x.reason ?? '')).toEqual(sorted(expReason, (x) => x.reason ?? ''));
    expect(nonIncreasing(b.byReason.map((x) => x.n))).toBe(true);
    expect(sorted(b.byPath, (x) => x.path)).toEqual(sorted(Object.entries(truth.deniedByPath).map(([path, n]) => ({ path, n })), (x) => x.path));
    expect(nonIncreasing(b.byPath.map((x) => x.n))).toBe(true);
  });
});

describe('/users and /users/:sub', () => {
  it('activity per user equals truth; the user with no session.mint and no activity is neverSignedIn', async () => {
    const res = await get('/users', RANGE);
    expect(res.status).toBe(200);
    const b = res.body as { users: Array<{ sub: string; email: string; activity: { requests: number; errors: number; sessions: number; bootstraps: number; lastSeen: string } | null; neverSignedIn: boolean; usage: unknown; spend: unknown }>; orphans: unknown[] };
    expect(b.users.map((u) => u.sub).sort()).toEqual(truth.users.map((u) => u.sub).sort());
    for (const u of b.users) {
      const t = truth.byUser[u.sub];
      if (t) {
        expect(u.activity).toEqual({ requests: t.requests, errors: t.errors, sessions: t.sessions, bootstraps: t.bootstraps, managed: 0, lastSeen: t.lastSeenIso });
        expect(u.neverSignedIn).toBe(false);
      } else {
        expect(u.activity).toBeNull();
        expect(u.neverSignedIn).toBe(true);
      }
      expect(u.usage).toBeNull(); expect(u.spend).toBeNull();
    }
    expect(b.users.filter((u) => u.neverSignedIn)).toHaveLength(1);
    expect(b.orphans).toEqual([]);
  });
  it('/users/:sub byModel equals the user’s truth (requests, errors, nearest-rank p50/p95)', async () => {
    for (const [sub, t] of Object.entries(truth.byUser)) {
      const res = await get(`/users/${sub}`, RANGE);
      expect(res.status).toBe(200);
      const b = res.body as { user: { sub: string; neverSignedIn: boolean }; byModel: Array<{ model: string; requests: number; errors: number; p50: number; p95: number }>; timeline: unknown[] };
      expect(b.user.sub).toBe(sub);
      expect(b.user.neverSignedIn).toBe(false);
      const expected = Object.entries(t.byModel).map(([model, m]) => ({ model, requests: m.requests, errors: m.errors, p50: nearestRank(m.ms, 50), p95: nearestRank(m.ms, 95) }));
      expect(sorted(b.byModel, (x) => x.model)).toEqual(sorted(expected, (x) => x.model));
      expect(sum(b.byModel.map((x) => x.requests))).toBe(t.requests);
      expect(b.timeline.length).toBe(Math.min(200, events.filter((e) => e.sub === sub).length));
    }
  });
});

describe('/logs/*', () => {
  it('/logs/counts equals per-event totals sorted n desc', async () => {
    const b = (await get('/logs/counts', RANGE)).body as Array<{ evt: string; n: number }>;
    expect(Object.fromEntries(b.map((r) => [r.evt, r.n]))).toEqual(truth.eventCounts);
    expect(nonIncreasing(b.map((r) => r.n))).toBe(true);
  });
  it('/logs/facets evt/status/model facets equal direct counts over all events', async () => {
    const b = (await get('/logs/facets', RANGE)).body as Record<'evt' | 'status' | 'model' | 'upstream', Array<{ v: string; n: number }>>;
    const count = (key: (e: AuditLine) => string | number | undefined) => { const m: Record<string, number> = {}; for (const e of events) { const v = key(e); if (v !== undefined) m[String(v)] = (m[String(v)] ?? 0) + 1; } return m; };
    expect(Object.fromEntries(b.evt.map((x) => [x.v, x.n]))).toEqual(truth.eventCounts);
    expect(Object.fromEntries(b.status.map((x) => [x.v, x.n]))).toEqual(count((e) => e.status));
    expect(b.status.find((x) => x.v === '501')?.n).toBe(truth.countTokens);
    expect(Object.fromEntries(b.model.map((x) => [x.v, x.n]))).toEqual(count((e) => e.model));
    expect(Object.fromEntries(b.upstream.map((x) => [x.v, x.n]))).toEqual(count((e) => e.upstream));
  });
  it('/logs/histogram sums to the event total on hourly bins; evt+status filters narrow it to successful requests', async () => {
    const all = (await get('/logs/histogram', RANGE)).body as { bin: string; series: Array<{ t: string; n: number }> };
    expect(all.bin).toBe('1h');
    expect(sum(all.series.map((s) => s.n))).toBe(events.length);
    for (const s of all.series) expect(s.t).toMatch(HOUR_LABEL);
    const ok = (await get('/logs/histogram', { ...RANGE, evt: 'inference', status: 'ok' })).body as { series: Array<{ n: number }> };
    expect(sum(ok.series.map((s) => s.n))).toBe(truth.byStatus['200']);
    const err = (await get('/logs/histogram', { ...RANGE, evt: 'inference', status: 'error' })).body as { series: Array<{ n: number }> };
    expect(sum(err.series.map((s) => s.n))).toBe(truth.errors + truth.countTokens);
  });
  it('derived level: facet, histogram warn and level filter all agree with the rule applied event by event', async () => {
    const WARN = ['auth.denied', 'access.denied', 'desktop_bootstrap.denied', 'spend.blocked', 'admin.denied'];
    const isWarn = (e: AuditLine) => WARN.includes(e.evt) || ((e.status ?? 0) >= 400 && e.path !== undefined && e.path !== '/v1/messages/count_tokens');
    const warn = events.filter(isWarn).length;
    expect(warn).toBeGreaterThan(0);
    const f = (await get('/logs/facets', RANGE)).body as { level: Array<{ v: string; n: number }> };
    expect(Object.fromEntries(f.level.map((x) => [x.v, x.n]))).toEqual({ info: events.length - warn, warn });
    const h = (await get('/logs/histogram', RANGE)).body as { series: Array<{ n: number; warn: number }> };
    expect(sum(h.series.map((s) => s.warn))).toBe(warn);
    const qw = (await get('/logs/query', { ...RANGE, level: 'warn', limit: '10000' })).body as { events: AuditLine[] };
    expect(qw.events.length).toBe(warn);
    expect(qw.events.every(isWarn)).toBe(true);
    const qi = (await get('/logs/query', { ...RANGE, level: 'info', limit: '10000' })).body as { events: AuditLine[] };
    expect(qi.events.length).toBe(events.length - warn);
  });
  it('UTC day boundary: 23:59:59.000Z lands in the 23:00 bucket of D−1, 00:00:00.000Z in the 00:00 bucket of D', async () => {
    const mid = midnightOf(FIXED_NOW - 2 * 86400e3);
    const from = new Date(mid - 86400e3), to = new Date(mid + 86400e3);
    const b = (await get('/logs/histogram', { from: from.toISOString(), to: to.toISOString(), evt: 'inference' })).body as { bin: string; series: Array<{ t: string; n: number }> };
    expect(b.bin).toBe('1h');
    const byT = Object.fromEntries(b.series.map((s) => [s.t, s.n]));
    const before = hourKey(mid - 1000), after = hourKey(mid);
    expect(before).toBe(insightsTs(mid - 3600e3)); expect(after).toBe(insightsTs(mid));
    expect(byT[before]).toBeGreaterThanOrEqual(1);
    expect(byT[after]).toBeGreaterThanOrEqual(1);
    const inWindow = events.filter((e) => e.evt === 'inference' && Date.parse(e.ts) >= from.getTime() && Date.parse(e.ts) <= to.getTime());
    expect(sum(b.series.map((s) => s.n))).toBe(inWindow.length); // each event counted exactly once
    expect(byT[before]).toBe(inWindow.filter((e) => hourKey(Date.parse(e.ts)) === before).length);
    expect(byT[after]).toBe(inWindow.filter((e) => hourKey(Date.parse(e.ts)) === after).length);
  });
});

describe('/monitoring/rpm', () => {
  it('exactly 40 consecutive zero-filled minutes ending at the current minute, summing to the last-40-minute traffic', async () => {
    const b = (await get('/monitoring/rpm')).body as { minutes: Array<{ t: string; requests: number; errors: number }> };
    expect(b.minutes).toHaveLength(40);
    const last = Math.floor(FIXED_NOW / 60_000) * 60_000;
    expect(b.minutes[39].t).toBe(new Date(last).toISOString());
    for (let i = 1; i < 40; i++) expect(Date.parse(b.minutes[i].t) - Date.parse(b.minutes[i - 1].t)).toBe(60_000);
    for (const m of b.minutes) { expect(typeof m.requests).toBe('number'); expect(typeof m.errors).toBe('number'); expect(Number.isFinite(m.requests)).toBe(true); }
    const windowStart = last - 39 * 60_000;
    const recent = events.filter((e) => isRequest(e) && Date.parse(e.ts) >= windowStart && Date.parse(e.ts) <= FIXED_NOW);
    expect(recent.length).toBeGreaterThanOrEqual(2);
    expect(sum(b.minutes.map((m) => m.requests))).toBe(recent.length);
    expect(sum(b.minutes.map((m) => m.errors))).toBe(recent.filter((e) => (e.status ?? 0) >= 400).length);
  });
});
