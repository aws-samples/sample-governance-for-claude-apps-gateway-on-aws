// Everyone's telemetry, exactly, at any fleet size (core/telemetry.ts). CloudWatch answers at most 500 series a query
// (cut, with a warning, still 200) and refuses a query that scans too many series (422). Lists of thousands of people
// used to stop at the first 500, and every total summed from them was short (scale test 2026-11-05).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { FIXED_NOW } from '../harness/settings.js';
import { lcg } from '../harness/logGen.js';
import { makeFakeS3 } from '../harness/fakeS3.js';
import { makePromResponder, EMAIL, SUB, SVC, SVC_VER, CC_VER, OS, OS_VER, ARCH, TERM, TOKEN_TYPES, type PromLimits, type Sample } from '../harness/promFake.js';
import { matcherOf, split, RANDOM_POSITIONS, type Part } from '../../src/core/telemetry.js';

const HEX = '0123456789abcdef';
/** Shaped like a Cognito sub: random hex at 0, 2, 4, 6 with 4 and 8 between (every live sub, 2026-11-05). */
function cognitoSub(r: ReturnType<typeof lcg>): string {
  const h = () => HEX[Math.floor(r.next() * 16)];
  const tail = Array.from({ length: 27 }, h).join('');
  return `${h()}4${h()}8${h()}4${h()}8-${tail.slice(0, 4)}-${tail.slice(4, 8)}-${tail.slice(8, 12)}-${tail.slice(12, 24)}`;
}
const MODELS = ['claude-opus-5-5', 'claude-opus-5', 'claude-haiku-4-5'];
interface Person { sub: string; email: string }
/** `n` people, each with a few cost/token samples and a session spread over the last `days` days. */
function fleet(n: number, days = 7, seed = 11): { people: Person[]; samples: Sample[]; cost: Map<string, number>; tokens: Map<string, number>; sessions: Map<string, number> } {
  const r = lcg(seed);
  const now = Math.floor(FIXED_NOW / 1000), from = now - days * 86400;
  const people: Person[] = Array.from({ length: n }, (_, i) => ({ sub: cognitoSub(r), email: `p${i}@example.test` }));
  const samples: Sample[] = [], cost = new Map<string, number>(), tokens = new Map<string, number>(), sessions = new Map<string, number>();
  const at = () => from + 3600 + 60 * Math.floor(r.next() * ((now - from - 7200) / 60));
  for (const p of people) {
    const base = { [EMAIL]: p.email, [SUB]: p.sub };
    for (let k = 0; k < 2; k++) {
      const t = at(), model = MODELS[Math.floor(r.next() * MODELS.length)], usd = Math.round(r.next() * 1e6) / 1e6;
      samples.push({ metric: { __name__: 'claude_code.cost.usage', ...base, model, 'session.id': `${p.sub}-${k}` }, t, v: usd });
      cost.set(p.sub, (cost.get(p.sub) ?? 0) + usd);
      for (const type of TOKEN_TYPES) { const v = 1 + Math.floor(r.next() * 900); samples.push({ metric: { __name__: 'claude_code.token.usage', ...base, model, type, 'session.id': `${p.sub}-${k}` }, t, v }); tokens.set(p.sub, (tokens.get(p.sub) ?? 0) + v); }
    }
    samples.push({ metric: { __name__: 'claude_code.session.count', ...base, [SVC]: 'cowork', [SVC_VER]: '3.1623.0', [CC_VER]: '2.1.304', [OS]: 'darwin', [OS_VER]: '26.7.1', [ARCH]: 'arm64', [TERM]: 'non-interactive' }, t: at(), v: 1 });
    sessions.set(p.sub, (sessions.get(p.sub) ?? 0) + 1);
  }
  return { people, samples: samples.sort((a, b) => a.t - b.t), cost, tokens, sessions };
}
const sum = (xs: Iterable<number>) => [...xs].reduce((a, b) => a + b, 0);
interface ByUser { users: Array<{ sub: string; cost: number; tokens: { total: number }; sessions: number }>; totals: { cost: number; tokens: number; sessions: number; people: number }; telemetryCapped?: unknown; error?: string }

/** The responder, counting what was asked. */
function counting(samples: Sample[], limits: PromLimits) {
  const inner = makePromResponder(samples, limits);
  const asked = { instant: 0, range: 0, parts: 0 };
  return { asked, prom: (url: URL) => { const q = url.searchParams.get('query') ?? ''; if (url.pathname.endsWith('query_range')) asked.range++; else asked.instant++; if (q.includes(`"${SUB}"=~`) || q.includes(`"${SUB}"!~`)) asked.parts++; return inner(url); } };
}

describe('parts', () => {
  const leaves = (depth: number): Part[] => {
    let ps: Part[] = [{ kind: 'all' }];
    for (let d = 0; d < depth; d++) ps = ps.flatMap((p) => split(p) ?? [p]);
    return ps;
  };
  const matches = (p: Part, sub: string | undefined) => {
    const m = /^,"[^"]+"(=~|!~)"(.*)"$/.exec(matcherOf(p));
    if (!m) return true;
    const re = new RegExp(`^(?:${m[2]})$`).test(sub ?? '');
    return m[1] === '=~' ? re : !re;
  };
  it('cover every sub exactly once, whatever its shape, at every depth', () => {
    const r = lcg(3);
    const subs: Array<string | undefined> = [...Array.from({ length: 400 }, () => cognitoSub(r)), crypto.randomUUID(), crypto.randomUUID(), 'auth0|abc', 'ABCDEF12-0000', 'a', 'a4b', '', undefined, 'zz', '0g0g0g0g'];
    for (const depth of [1, 2, 3, 5]) {
      const ps = leaves(depth);
      for (const s of subs) expect(ps.filter((p) => matches(p, s)).length, `${s} at depth ${depth}`).toBe(1);
    }
  });
  it('split Cognito subs evenly: the characters that are always 4 and 8 are never used', () => {
    expect(RANDOM_POSITIONS).toEqual([0, 2, 4, 6]);
    const r = lcg(5);
    const subs = Array.from({ length: 4000 }, () => cognitoSub(r));
    const ps = leaves(2).filter((p) => p.kind === 'hex'); // 16 hex parts
    expect(ps).toHaveLength(16);
    const sizes = ps.map((p) => subs.filter((s) => matches(p, s)).length);
    expect(Math.min(...sizes)).toBeGreaterThan(150); // ~250 each
    expect(sum(sizes)).toBe(4000);
  });
});

describe('everyone in the lists', () => {
  let world: ReturnType<typeof fleet>;
  beforeEach(() => { world = fleet(2000); });

  it('2,000 people with answers cut at 500 series: every person, and totals equal to the samples', async () => {
    const c = counting(world.samples, { seriesCap: 500 });
    installHarness({ insights: () => [], fetch: { prom: c.prom, admin: () => 'network' } });
    const b = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    expect(b.error).toBeUndefined();
    expect(b.telemetryCapped).toBeUndefined();
    expect(b.users).toHaveLength(2000);
    expect(b.totals.people).toBe(2000);
    expect(b.totals.cost).toBeCloseTo(sum(world.cost.values()), 6);
    expect(b.totals.tokens).toBe(sum(world.tokens.values()));
    expect(b.totals.sessions).toBe(sum(world.sessions.values()));
    for (const u of b.users) { expect(u.cost).toBeCloseTo(world.cost.get(u.sub)!, 9); expect(u.tokens.total).toBe(world.tokens.get(u.sub)); }
    expect(c.asked.parts).toBeGreaterThan(0);
  });

  it('the parts a query needed are remembered: asking again needs no cut answer first', async () => {
    const day = fleet(2000, 1); // everyone active today, so today's answers are cut and split
    const c = counting(day.samples, { seriesCap: 500 });
    installHarness({ insights: () => [], fetch: { prom: c.prom, admin: () => 'network' } });
    await get('/usage/by-user', { range: '24h' });
    const first = { ...c.asked };
    const { __clearCacheForTests } = await import('../../src/core/cache.js');
    __clearCacheForTests();
    await get('/usage/by-user', { range: '24h' });
    const second = c.asked.instant - first.instant;
    expect(second).toBeLessThan(first.instant); // no root query, no parts that came back cut
  });

  it('a query too big to scan (422) is asked in parts, and the answer is still exact', async () => {
    // ~2,000 people × 2 sessions × 4 types of input token series; refuse anything scanning more than 3,000
    const c = counting(world.samples, { seriesCap: 500, scanCap: 3000 });
    installHarness({ insights: () => [], fetch: { prom: c.prom, admin: () => 'network' } });
    const b = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    expect(b.error).toBeUndefined();
    expect(b.totals.tokens).toBe(sum(world.tokens.values()));
    expect(b.totals.cost).toBeCloseTo(sum(world.cost.values()), 6);
  });

  it('a part that can\'t be split further and is still cut: the answer says some people may be missing', async () => {
    // everyone with a sub of another shape lands in the one "rest" part
    const r = lcg(9);
    const odd: Sample[] = Array.from({ length: 700 }, (_, i) => ({ metric: { __name__: 'claude_code.cost.usage', [EMAIL]: `o${i}@example.test`, [SUB]: `auth0|${i}-${Math.floor(r.next() * 1e6)}`, model: MODELS[0] }, t: Math.floor(FIXED_NOW / 1000) - 3600, v: 0.01 }));
    installHarness({ insights: () => [], fetch: { prom: makePromResponder(odd, { seriesCap: 500 }), admin: () => 'network' } });
    const b = (await get('/usage/by-user', { range: '24h' })).body as ByUser;
    expect(b.telemetryCapped).toMatchObject({ seriesLimit: 500 });
  });

  it('People, Usage and Cost agree person by person and in total', async () => {
    installHarness({ insights: () => [], fetch: { prom: makePromResponder(world.samples, { seriesCap: 500 }), admin: () => 'network' } });
    const usage = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    const cost = (await get('/cost/by-user', { range: '7d' })).body as { rows: Array<{ sub: string; telemetryUsd: number; tokens: { total: number } }>; totals: { telemetryUsd: number; tokens: number } };
    expect(cost.totals.telemetryUsd).toBeCloseTo(usage.totals.cost, 9);
    expect(cost.totals.tokens).toBe(usage.totals.tokens);
    const byCost = new Map(cost.rows.map((x) => [x.sub, x]));
    for (const u of usage.users) expect(byCost.get(u.sub)!.telemetryUsd).toBeCloseTo(u.cost, 9);
  });

  it('/usage/top ranks everyone on the server: the top n by USD, tokens or sessions, with shares of the exact total', async () => {
    installHarness({ insights: () => [], fetch: { prom: makePromResponder(world.samples, { seriesCap: 500 }), admin: () => 'network' } });
    const all = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    for (const [by, value] of [['cost', (u: ByUser['users'][number]) => u.cost], ['tokens', (u: ByUser['users'][number]) => u.tokens.total], ['sessions', (u: ByUser['users'][number]) => u.sessions]] as const) {
      const r = await get('/usage/top', { range: '7d', by, n: '5' });
      expect(r.status).toBe(200);
      const b = r.body as { rows: Array<{ rank: number; sub: string; value: number; share: number }>; total: number; people: number };
      const exp = [...all.users].filter((u) => value(u) > 0).sort((x, y) => value(y) - value(x));
      expect(b.people).toBe(exp.length);
      expect(b.rows.map((x) => x.rank)).toEqual([1, 2, 3, 4, 5]);
      expect(b.rows.map((x) => x.value)).toEqual(exp.slice(0, 5).map(value));
      const total = by === 'cost' ? all.totals.cost : by === 'tokens' ? all.totals.tokens : all.totals.sessions;
      expect(b.total).toBeCloseTo(total, 9);
      for (const x of b.rows) expect(x.share).toBeCloseTo(x.value / total, 12);
    }
    expect((await get('/usage/top', { by: 'requests' })).status).toBe(400);
    expect((await get('/usage/top', { n: '0' })).status).toBe(400);
    expect((await get('/usage/top', { n: '51' })).status).toBe(400);
    const small = (await get('/usage/top', { range: '7d', n: '50' })).body as { rows: unknown[] };
    expect(JSON.stringify(small).length).toBeLessThan(10_000); // 50 rows, not the 2,000-person list
  });

  it('a person\'s own page reads only them, never the whole list', async () => {
    const c = counting(world.samples, { seriesCap: 500 });
    installHarness({ insights: () => [], fetch: { prom: c.prom, admin: () => 'network' } });
    const p = world.people[1234];
    const b = (await get(`/usage/user/${p.sub}`, { range: '30d' })).body as { usage: { cost: number; tokens: { total: number }; sessions: number } };
    expect(b.usage.cost).toBeCloseTo(world.cost.get(p.sub)!, 9);
    expect(b.usage.tokens.total).toBe(world.tokens.get(p.sub));
    expect(b.usage.sessions).toBe(1);
    expect(c.asked.parts).toBe(0);
    expect(c.asked.instant + c.asked.range).toBeLessThan(60); // 30 days of one person: a handful of 7-day reads, not 31 slices × parts
  });

  it('Apps & versions lists every person with their client', async () => {
    installHarness({ insights: () => [], fetch: { prom: makePromResponder(world.samples, { seriesCap: 500 }), admin: () => 'network' } });
    const b = (await get('/usage/clients', { range: '7d' })).body as { users: Array<{ sub: string; clients: Array<{ sessions: number; terminalTypes: string[]; lastSeen: string | null }> }>; error?: string };
    expect(b.error).toBeUndefined();
    expect(b.users).toHaveLength(2000);
    expect(sum(b.users.map((u) => sum(u.clients.map((x) => x.sessions))))).toBe(2000);
    for (const u of b.users) expect(u.clients[0].terminalTypes).toEqual(['non-interactive']);
  });
});

describe('finished days are kept', () => {
  const BUCKET = 'dir-bucket';
  it('kept in S3: a later read (any instance) reads them instead of asking CloudWatch again', async () => {
    const world = fleet(300, 10);
    const s3 = makeFakeS3(BUCKET);
    const c = counting(world.samples, { seriesCap: 500 });
    const opts = { insights: () => [], awsOverrides: s3.overrides, settings: { directoryS3Uri: `s3://${BUCKET}/`, directoryStore: undefined }, fetch: { prom: c.prom, admin: () => 'network' as const } };
    installHarness(opts);
    const first = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    expect(c.asked.range).toBeGreaterThan(0);
    const kept = [...s3.keys.keys()].filter((k) => k.startsWith('telemetry/v1/'));
    expect(kept.length).toBeGreaterThanOrEqual(4 * 2 * 6); // 4 lists × (day + hours) × the finished days in range
    // a fresh instance: nothing in memory
    const { __resetTelemetryForTests } = await import('../../src/core/telemetry.js');
    const { __clearCacheForTests } = await import('../../src/core/cache.js');
    __resetTelemetryForTests(); __clearCacheForTests();
    const before = c.asked.range;
    installHarness(opts);
    const second = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    expect(c.asked.range).toBe(before); // no day read again
    expect(second.totals).toEqual(first.totals);
    const from = Math.floor((FIXED_NOW - 7 * 86400e3) / 3600e3) * 3600;
    expect(second.totals.cost).toBeCloseTo(sum(world.samples.filter((s) => s.metric.__name__ === 'claude_code.cost.usage' && s.t > from).map((s) => s.v)), 6);
  });

  it('the refresher keeps the last 61 finished days ready, and a second run has nothing to read', async () => {
    const world = fleet(120, 20);
    const s3 = makeFakeS3(BUCKET);
    const c = counting(world.samples, { seriesCap: 500 });
    installHarness({ insights: () => [], awsOverrides: s3.overrides, settings: { directoryS3Uri: `s3://${BUCKET}/`, directoryStore: undefined }, fetch: { prom: c.prom, admin: () => 'network' } });
    const { warmDays, KEEP_DAYS } = await import('../../src/core/telemetry.js');
    const { TELEMETRY_FAMILIES } = await import('../../src/routes/usage.js');
    const first = await warmDays(TELEMETRY_FAMILIES, 60_000);
    expect(first.done).toBe(true);
    expect(first.read).toBe(KEEP_DAYS * TELEMETRY_FAMILIES.length);
    expect(c.asked.range).toBe(Math.ceil(KEEP_DAYS / 7) * TELEMETRY_FAMILIES.length); // one 7-day read per list per week (no list passes 500 here)
    const { __clearCacheForTests } = await import('../../src/core/cache.js');
    __clearCacheForTests();
    const again = await warmDays(TELEMETRY_FAMILIES, 60_000);
    expect(again).toMatchObject({ read: 0, done: true });
    // and a page then reads them without asking CloudWatch for those days
    const before = c.asked.range;
    const b = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    expect(c.asked.range).toBe(before);
    expect(b.totals.people).toBeGreaterThan(0);
  });

  it('a range that starts part-way through a kept day counts only its hours', async () => {
    const world = fleet(50, 10);
    installHarness({ insights: () => [], fetch: { prom: makePromResponder(world.samples), admin: () => 'network' } });
    const all = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    const from = FIXED_NOW - 7 * 86400e3;
    const hourStart = Math.floor(from / 3600e3) * 3600;
    const exp = sum(world.samples.filter((s) => s.metric.__name__ === 'claude_code.cost.usage' && s.t > hourStart && s.t <= FIXED_NOW / 1000).map((s) => s.v));
    expect(all.totals.cost).toBeCloseTo(exp, 6);
  });

  it('days not kept yet that take longer than the budget: "still reading" (202), then the answer', async () => {
    const world = fleet(200, 30);
    const inner = makePromResponder(world.samples, { seriesCap: 500 });
    let t = FIXED_NOW;
    // every 7-day read takes 5 s of the clock, so 30 days of four lists run past the 12 s budget
    installHarness({ insights: () => [], fetch: { prom: (url) => { if (url.pathname.endsWith('query_range')) { t += 5000; vi.setSystemTime(t); } return inner(url); }, admin: () => 'network' } });
    const r1 = await get('/usage/by-user', { range: '30d' });
    vi.setSystemTime(FIXED_NOW);
    expect(r1.status).toBe(202);
    expect(r1.body).toMatchObject({ pending: true });
    let r = r1;
    for (let i = 0; i < 10 && r.status === 202; i++) { t = FIXED_NOW; r = await get('/usage/by-user', { range: '30d' }); vi.setSystemTime(FIXED_NOW); }
    expect(r.status).toBe(200);
    const b = r.body as ByUser;
    const from = Math.floor((FIXED_NOW - 30 * 86400e3) / 3600e3) * 3600;
    expect(b.totals.cost).toBeCloseTo(sum(world.samples.filter((s) => s.metric.__name__ === 'claude_code.cost.usage' && s.t > from).map((s) => s.v)), 6);
  });
});
