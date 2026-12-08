// L2 accuracy for the PromQL-backed usage routes: DELTA samples summed with sum_over_time over ≤24h slices and UTC-day
// buckets must reproduce the direct sums over the samples — no double counting at slice edges, right-closed windows.
import { describe, it, expect, beforeEach } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { FIXED_NOW } from '../harness/settings.js';
import { makePromResponder, genTelemetry, SUB, TELEMETRY_MODELS, type Sample, type TelemetryTruth } from '../harness/promFake.js';
import { cmpVersion } from '../../src/routes/usage.js';

const FROM7 = FIXED_NOW - 7 * 86400e3;
let samples: Sample[], truth: TelemetryTruth;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const costOf = (xs: Sample[], fromMs: number, toMs: number) => sum(xs.filter((s) => s.metric.__name__ === 'claude_code.cost.usage' && s.t * 1000 > fromMs && s.t * 1000 <= toMs).map((s) => s.v));

interface UserRow { email: string | null; sub: string | null; cost: number; tokens: { total: number }; byModel: Record<string, { cost: number }>; sessions: number }
interface PersonRow { email: string | null; sub: string | null; cost: number; tokens: { input: number; output: number; cacheRead: number; cacheCreation: number; total: number }; byModel: Record<string, { cost: number; input: number; output: number; cacheRead: number; cacheCreation: number }>; sessions: number }
interface ByUser { users: UserRow[]; totals: { cost: number; tokens: number; sessions: number; people: number; byType: Record<'input' | 'output' | 'cacheRead' | 'cacheCreation', number> }; error?: string }
interface Timeline { step: number; cost: Array<Record<string, number | string>>; tokens: Array<Record<string, number | string>>; series: string[]; error?: string }

const install = (xs: Sample[] = samples) => installHarness({ insights: () => [], fetch: { prom: makePromResponder(xs), admin: () => 'network' } });

beforeEach(() => { ({ samples, truth } = genTelemetry({ now: FIXED_NOW })); install(); });

describe('synthetic telemetry sanity', () => {
  it('covers both edge cases and stays inside (from, to]', () => {
    expect(samples.every((s) => s.t * 1000 > FROM7 && s.t * 1000 <= FIXED_NOW)).toBe(true);
    expect(samples.some((s) => (s.t % 86400) === 0)).toBe(true);            // exactly a UTC midnight
    expect(samples.some((s) => s.t * 1000 === FIXED_NOW - 86400e3)).toBe(true); // exactly now − 24h
    expect(samples.every((s) => s.t % 60 === 0)).toBe(true);
    expect(Object.keys(truth.costByUser)).toHaveLength(2);
  });
});

describe('/usage/by-user', () => {
  it('7d totals and per-user cost / tokens / byModel / sessions equal direct sums over the samples', async () => {
    const res = await get('/usage/by-user', { range: '7d' });
    expect(res.status).toBe(200);
    const b = res.body as ByUser;
    expect(b.error).toBeUndefined();
    expect(b.totals.cost).toBeCloseTo(sum(Object.values(truth.costByUser)), 6);
    expect(b.totals.tokens).toBe(sum(Object.values(truth.tokensByUser).map((t) => t.total)));
    expect(b.users.map((u) => u.sub).sort()).toEqual(Object.keys(truth.costByUser).sort());
    for (const u of b.users) {
      const sub = u.sub!;
      expect(u.email).toBe(truth.users.find((x) => x.sub === sub)!.email);
      expect(u.cost).toBeCloseTo(truth.costByUser[sub], 6);
      expect(u.tokens).toEqual({ total: truth.tokensByUser[sub].total });
      expect(u.sessions).toBe(truth.sessionsByUser[sub]);
      const exp = truth.byModelByUser[sub];
      expect(Object.keys(u.byModel).sort()).toEqual(Object.keys(exp).sort());
      for (const [m, v] of Object.entries(u.byModel)) expect(r6(v.cost)).toBe(r6(exp[m].cost));
    }
    // fleet tokens by type, sessions and people, from their own queries
    for (const t of ['input', 'output', 'cacheRead', 'cacheCreation'] as const) expect(b.totals.byType[t]).toBe(sum(Object.values(truth.tokensByUser).map((x) => x[t])));
    expect(b.totals.sessions).toBe(sum(Object.values(truth.sessionsByUser)));
    expect(b.totals.people).toBe(truth.users.length);
    // sorted by cost desc
    expect(b.users.map((u) => u.cost)).toEqual([...b.users.map((u) => u.cost)].sort((a, c) => c - a));
  });
  it('30d: 24h slices never double count — total equals the direct sum including a sample sitting exactly on a slice edge', async () => {
    const from30 = FIXED_NOW - 30 * 86400e3;
    const edge: Sample = { metric: { __name__: 'claude_code.cost.usage', '@resource.user.email': truth.users[0].email, [SUB]: truth.users[0].sub, model: TELEMETRY_MODELS[0] }, t: (from30 + 86400e3) / 1000, v: 1.25 };
    const all = [...samples, edge];
    install(all);
    const b = (await get('/usage/by-user', { range: '30d' })).body as ByUser;
    expect(b.totals.cost).toBeCloseTo(costOf(all, from30, FIXED_NOW), 6);
    expect(b.totals.cost).toBeCloseTo(sum(Object.values(truth.costByUser)) + 1.25, 6);
    expect(b.users.find((u) => u.sub === truth.users[0].sub)!.cost).toBeCloseTo(truth.costByUser[truth.users[0].sub] + 1.25, 6);
  });
});

describe('/usage/timeline', () => {
  it('7d: one UTC-day bucket per day touched, labelled from `from`, each summing to that day’s direct total (midnight sample → previous day)', async () => {
    const res = await get('/usage/timeline', { range: '7d' });
    const b = res.body as Timeline;
    expect(b.error).toBeUndefined();
    expect(b.step).toBe(86400);
    const from = new Date(FROM7);
    const days: string[] = []; for (let d = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()); d < FIXED_NOW; d += 86400e3) days.push(new Date(d).toISOString().slice(0, 10));
    expect(b.cost).toHaveLength(days.length); expect(days).toHaveLength(8);
    expect(b.cost[0].t).toBe(from.toISOString());
    expect(b.cost.map((r) => String(r.t).slice(0, 10))).toEqual(days);
    const models = [...new Set(samples.filter((s) => s.metric.__name__ !== 'claude_code.session.count').map((s) => s.metric.model))].sort();
    expect([...b.series].sort()).toEqual(models);
    for (const row of b.cost) {
      const day = String(row.t).slice(0, 10);
      for (const m of models) expect(typeof row[m]).toBe('number');
      expect(sum(models.map((m) => row[m] as number))).toBeCloseTo(truth.costPerUtcDay[day] ?? 0, 6);
      for (const m of models) expect(row[m] as number).toBeCloseTo(truth.costPerUtcDayByModel[day]?.[m] ?? 0, 6);
    }
    for (const row of b.tokens) expect(sum(models.map((m) => row[m] as number))).toBe(truth.tokensPerUtcDay[String(row.t).slice(0, 10)] ?? 0);
    expect(sum(b.cost.map((row) => sum(models.map((m) => row[m] as number))))).toBeCloseTo(sum(Object.values(truth.costByUser)), 6);
  });
  it('24h: hourly buckets on the grid starting at floor(from)', async () => {
    const b = (await get('/usage/timeline', { range: '24h' })).body as Timeline;
    expect(b.error).toBeUndefined();
    expect(b.step).toBe(3600);
    const from = Math.floor((FIXED_NOW - 86400e3) / 1000);
    expect(b.cost).toHaveLength(24);
    expect(b.cost.map((r) => r.t)).toEqual(Array.from({ length: 24 }, (_, i) => new Date((from + i * 3600) * 1000).toISOString()));
    for (const row of b.cost) for (const m of b.series) expect(typeof row[m]).toBe('number');
  });
});

describe('/usage/user/:sub', () => {
  it('usage is the person’s own (tokens by type and model) and agrees with their list row; the daily timeline sums to their cost', async () => {
    const list = (await get('/usage/by-user', { range: '7d' })).body as ByUser;
    for (const u of truth.users) {
      const b = (await get(`/usage/user/${u.sub}`, { range: '7d' })).body as { usage: PersonRow | null; step: number; timeline: Array<{ model: string; points: Array<{ t: string; v: number }> }> };
      expect(b.step).toBe(86400);
      const row = list.users.find((x) => x.sub === u.sub)!;
      expect(b.usage!.cost).toBeCloseTo(row.cost, 9);
      expect(b.usage!.tokens.total).toBe(row.tokens.total);
      expect(b.usage!.sessions).toBe(row.sessions);
      expect(b.usage!.tokens).toEqual(truth.tokensByUser[u.sub]);
      for (const [m, v] of Object.entries(b.usage!.byModel)) expect({ ...v, cost: r6(v.cost) }).toEqual({ ...truth.byModelByUser[u.sub][m], cost: r6(truth.byModelByUser[u.sub][m].cost) });
      expect(sum(b.timeline.flatMap((s) => s.points.map((p) => p.v)))).toBeCloseTo(truth.costByUser[u.sub], 6);
      for (const s of b.timeline) expect(sum(s.points.map((p) => p.v))).toBeCloseTo(truth.byModelByUser[u.sub][s.model].cost, 6);
    }
  });
});

describe('client versions', () => {
  it('cmpVersion is numeric per segment', () => {
    expect(cmpVersion('2.9939.4', '2.10000.0')).toBeLessThan(0);
    expect(cmpVersion('2.1.284', '2.1.9')).toBeGreaterThan(0);
    expect(cmpVersion('1.0', '1.0.0')).toBe(0);
    expect(cmpVersion('2.10000.0', '2.9939.4')).toBeGreaterThan(0);
  });
  it('/usage/clients newestVersions is the cmpVersion-max over the versions seen; sessions per user equal truth', async () => {
    const b = (await get('/usage/clients', { range: '7d' })).body as { users: Array<{ sub: string | null; clients: Array<{ service: string | null; version: string | null; sessions: number; terminalTypes: string[] }>; newestVersions: Record<string, string> }>; newestVersions: Record<string, string>; error?: string };
    expect(b.error).toBeUndefined();
    for (const [svc, versions] of Object.entries(truth.versions)) expect(b.newestVersions[svc]).toBe(versions.reduce((best, v) => (cmpVersion(v, best) > 0 ? v : best)));
    expect(b.newestVersions.cowork).toBe('2.10000.0');
    for (const u of b.users) {
      expect(sum(u.clients.map((c) => c.sessions))).toBe(truth.sessionsByUser[u.sub!]);
      for (const c of u.clients) expect(c.terminalTypes).toEqual(['Apple_Terminal']);
    }
  });
});
