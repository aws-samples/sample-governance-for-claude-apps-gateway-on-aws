// Stand-in for globalThis.fetch. Routes by URL:
//   monitoring.<region>.amazonaws.com  → PromQL responder (default: recorded fixtures)
//   <gatewayPublicUrl>/...             → admin API responder (default: recorded fixtures; 'network' → TypeError like undici)
//   */.well-known/openid-configuration → { issuer }
//   anything else                      → throw (fail loud)
import { FixtureMiss, loadMeta, normaliseUrl, type RecordedFetch } from './fixtures.js';
import { FIXED_NOW, TEST_SETTINGS } from './settings.js';
import { makePromResponder, type Sample } from './promFake.js';

/** Samples behind the recorded PromQL answers (see fetchFromFixtures). */
function samplesFromRecorded(fixtures: RecordedFetch): Sample[] {
  let shift = 0;
  try { shift = Math.round((FIXED_NOW - loadMeta().now) / 1000); } catch { /* no meta: keep the recorded clock */ }
  const out: Sample[] = [];
  for (const [k, v] of Object.entries(fixtures)) {
    let u: URL; try { u = new URL(k); } catch { continue; }
    if (!/^monitoring\./.test(u.hostname) || !u.pathname.endsWith('/api/v1/query')) continue;
    const q = u.searchParams.get('query') ?? '';
    const name = /__name__="([^"]+)"/.exec(q)?.[1]; const w = /\[(\d+)([mh])\]/.exec(q);
    if (!name || !w) continue;
    const win = Number(w[1]) * (w[2] === 'h' ? 3600 : 60);
    const at = Number(u.searchParams.get('time')) * 30 + shift; // recorded `time=` is a 30 s slot
    let body: { data?: { result?: Array<{ metric: Record<string, string>; value: [number, string] }> } };
    try { body = JSON.parse(v.body); } catch { continue; }
    const t = Math.floor((at - win / 2) / 60) * 60;
    for (const r of body.data?.result ?? []) out.push({ metric: { __name__: name, ...r.metric }, t, v: Number(r.value[1]) || 0 });
  }
  return out;
}

export type PromResponder = (url: URL) => unknown;
export type AdminResponder = (url: URL, init: RequestInit | undefined) => Response | 'network';

export interface FakeFetchOptions {
  /** Defaults to TEST_SETTINGS.gatewayPublicUrl. */
  gatewayPublicUrl?: string;
  prom?: PromResponder;
  admin?: AdminResponder;
  fixtures?: RecordedFetch;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Strip the evaluation instant / range from a PromQL URL so only the expression remains. */
function promExprKey(u: URL, loose: boolean): string {
  const q = u.searchParams.get('query') ?? '';
  return `${u.pathname}?${loose ? q.replace(/\[\d+[smhd]\]/g, '[*]') : q}`;
}

type Hit = { status: number; body: string };
type Candidates = Map<string, Array<{ at: number; hit: Hit }>>;

/** Evaluation instant of a PromQL URL (`time=` for /query, `end=` for /query_range), in seconds. */
const instantOf = (u: URL) => Number(u.searchParams.get('time') ?? u.searchParams.get('end') ?? 0);
const nearest = (c: Candidates, key: string, at: number): Hit | undefined => {
  const list = c.get(key); if (!list?.length) return undefined;
  return list.reduce((best, x) => (Math.abs(x.at - at) < Math.abs(best.at - at) ? x : best)).hit;
};

/**
 * Recorded-fixture lookup for PromQL: exact normalised URL → same expression evaluated at the nearest recorded
 * instant → same expression with the range window masked, nearest instant. Tests run at FIXED_NOW while the
 * recording ran at another time, so the per-day slices of usage.ts totals()/dailyMatrix() map 1:1 by proximity.
 */
export function fetchFromFixtures(fixtures: RecordedFetch): { prom: PromResponder; admin: AdminResponder } {
  const byExpr: Candidates = new Map();
  const byLooseExpr: Candidates = new Map();
  for (const [k, v] of Object.entries(fixtures)) {
    let u: URL; try { u = new URL(k); } catch { continue; }
    if (!/^monitoring\./.test(u.hostname)) continue;
    // recorded `time=` is a 30 s slot, not seconds; scale back for comparison
    const at = u.searchParams.has('time') ? Number(u.searchParams.get('time')) * 30 : instantOf(u);
    const e = promExprKey(u, false); (byExpr.get(e) ?? byExpr.set(e, []).get(e)!).push({ at, hit: v });
    const l = promExprKey(u, true); (byLooseExpr.get(l) ?? byLooseExpr.set(l, []).get(l)!).push({ at, hit: v });
  }
  // Queries the recording never made (per-part, per-person and 7-day range queries, core/telemetry.ts) are evaluated
  // over samples rebuilt from the recorded answers: each recorded row becomes one sample in the middle of its window,
  // moved from the recording's clock to the tests'. Good for shapes (these tests compare key-sets), not for values.
  let rebuilt: PromResponder | null = null;
  const fromRecorded = () => (rebuilt ??= makePromResponder(samplesFromRecorded(fixtures)));
  return {
    prom: (url) => {
      const at = instantOf(url);
      const exact = fixtures[normaliseUrl(url.toString())];
      // one source for every query of a request, so lists built from several queries agree with each other
      if (!exact && byExpr.size) return fromRecorded()(url);
      const hit = exact ?? nearest(byExpr, promExprKey(url, false), at) ?? nearest(byLooseExpr, promExprKey(url, true), at);
      if (!hit) throw new FixtureMiss(`prom ${url.pathname}?query=${url.searchParams.get('query')}`);
      return new Response(hit.body, { status: hit.status, headers: { 'content-type': 'application/json' } });
    },
    admin: (url) => {
      // Recorded 2026-10-05, when the console still sent sort=spend_desc on the spend walk (it no longer does: that
      // hides everyone with no spend this period). The recorded-fixture tests check response shapes, and the gateway's
      // row shape is the same with or without sort, so an unsorted walk is answered from the sorted recording.
      const sortedForm = url.pathname.endsWith('/spend_limits/effective') && url.searchParams.has('period[]') && !url.searchParams.has('sort') && !url.searchParams.has('user_ids[]')
        ? (() => { const u = new URL(url.toString()); u.searchParams.append('sort', 'spend_desc'); return normaliseUrl(u.toString()); })() : null;
      const hit = fixtures[normaliseUrl(url.toString())] ?? (sortedForm ? fixtures[sortedForm] : undefined);
      if (!hit) throw new FixtureMiss(`admin ${url.toString()}`);
      return new Response(hit.body, { status: hit.status, headers: { 'content-type': 'application/json' } });
    },
  };
}

export function makeFakeFetch(opts: FakeFetchOptions): typeof fetch {
  const fx = fetchFromFixtures(opts.fixtures ?? {});
  const prom = opts.prom ?? fx.prom;
  const admin = opts.admin ?? fx.admin;
  const gw = (opts.gatewayPublicUrl ?? TEST_SETTINGS.gatewayPublicUrl).replace(/\/$/, '');
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    if (/^monitoring\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) {
      const r = await prom(url); // a responder may answer later (concurrency tests)
      return r instanceof Response ? r : json(r);
    }
    if (raw.startsWith(gw + '/') || raw === gw) {
      const r = admin(url, init);
      if (r === 'network') throw new TypeError('fetch failed');
      return r;
    }
    if (url.pathname.endsWith('/.well-known/openid-configuration')) return json({ issuer: url.origin });
    throw new Error('Unexpected fetch ' + raw);
  }) as typeof fetch;
}
