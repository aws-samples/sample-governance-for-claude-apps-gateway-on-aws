// PromQL responder for the L2 layer (plan D6): per-minute DELTA samples + an evaluator for exactly the expressions
// usage.ts / users.ts build:
//   sum by (<labels>) (sum_over_time({__name__="X"[,"label"="v"]*}[<N>(h|m)]))      and      sum(sum_over_time({…}[W]))
// Instant query at time=t sums samples with t−W < ts ≤ t (Prometheus range vectors are left-open, right-closed);
// query_range evaluates that at every start + k·step ≤ end. Anything else throws `Unsupported PromQL: …`.
import type { PromResponder } from './fakeFetch.js';
import { lcg, dayKey } from './logGen.js';

export interface Sample { metric: Record<string, string>; /** seconds, minute-aligned */ t: number; v: number }

const EXPR = /^sum(?:\s+by\s*\(([^)]*)\))?\s*\(\s*sum_over_time\s*\(\s*\{([^}]*)\}\s*\[(\d+)([smhd])\]\s*\)\s*\)$/;
const UNIT: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const unquote = (s: string) => s.trim().replace(/^"(.*)"$/, '$1');

type Matcher = (v: string | undefined) => boolean;
function parse(expr: string) {
  const m = EXPR.exec(expr.trim());
  if (!m) throw new Error('Unsupported PromQL: ' + expr);
  const by = m[1] === undefined ? null : m[1].split(',').map(unquote).filter(Boolean);
  const selector: Record<string, string> = {};
  const matchers: Array<[string, Matcher]> = [];
  for (const part of m[2].split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
    // ="v", !="v", =~"re", !~"re" (regexes fully anchored, as in Prometheus; a missing label is the empty string)
    const kv = /^\s*("?)([^"=!~]+)\1\s*(=~|!~|!=|=)\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(part);
    if (!kv) throw new Error('Unsupported PromQL: ' + expr);
    const [, , label, op, raw] = kv;
    const val = raw.replace(/\\(.)/g, '$1');
    if (op === '=') selector[label] = val;
    const re = op === '=~' || op === '!~' ? new RegExp(`^(?:${val})$`) : null;
    matchers.push([label, op === '=' ? (v) => (v ?? '') === val : op === '!=' ? (v) => (v ?? '') !== val : op === '=~' ? (v) => re!.test(v ?? '') : (v) => !re!.test(v ?? '')]);
  }
  if (!selector.__name__) throw new Error('Unsupported PromQL: ' + expr);
  return { by, selector, matchers, windowSec: Number(m[3]) * UNIT[m[4]] };
}

/** Evaluate the instant expression at `t` (seconds): grouped sums over (t−W, t]. */
export function evalInstant(samples: Sample[], expr: string, t: number): Array<{ metric: Record<string, string>; value: number }> {
  const { by, matchers, windowSec } = parse(expr);
  if (windowSec > 86400) throw new Error(`Range selector ${windowSec * 1000}ms exceeds 86400000ms limit`);
  const groups = new Map<string, { metric: Record<string, string>; value: number }>();
  for (const s of samples) {
    if (!(s.t > t - windowSec && s.t <= t)) continue;
    if (matchers.some(([k, ok]) => !ok(s.metric[k]))) continue;
    const metric: Record<string, string> = {};
    if (by) for (const l of by) if (s.metric[l] !== undefined) metric[l] = s.metric[l];
    const key = JSON.stringify(Object.entries(metric).sort());
    const g = groups.get(key) ?? groups.set(key, { metric, value: 0 }).get(key)!;
    g.value += s.v;
  }
  return [...groups.values()];
}

export interface PromLimits {
  /** Most series one answer returns (CloudWatch: 500); past it the answer is cut with a warning, still 200. */
  seriesCap?: number;
  /** Most distinct input series a query may scan (CloudWatch: 100,000 per 24 h window); past it, 422. */
  scanCap?: number;
}
/** Input series a query would scan: distinct label sets among the samples its selector matches in its window. */
function scanned(samples: Sample[], expr: string, from: number, to: number): number {
  const { matchers } = parse(expr);
  const seen = new Set<string>();
  for (const s of samples) if (s.t > from && s.t <= to && !matchers.some(([k, ok]) => !ok(s.metric[k]))) seen.add(JSON.stringify(Object.entries(s.metric).sort()));
  return seen.size;
}

export function makePromResponder(samples: Sample[], limits: PromLimits = {}): PromResponder {
  const cut = <T,>(result: T[]) => (limits.seriesCap !== undefined && result.length > limits.seriesCap
    ? { result: result.slice(0, limits.seriesCap), warnings: [`results truncated due to series limit (${limits.seriesCap}).`] } : { result });
  const tooBig = (expr: string, from: number, to: number) => limits.scanCap !== undefined && scanned(samples, expr, from, to) > limits.scanCap;
  const TOO_BIG = { status: 'error', errorType: 'execution', error: 'query exceeded the maximum number of series scanned per 24h window' };
  return (url) => {
    const expr = url.searchParams.get('query') ?? '';
    if (url.pathname.endsWith('/api/v1/query')) {
      const t = Number(url.searchParams.get('time'));
      if (tooBig(expr, t - parse(expr).windowSec, t)) return new Response(JSON.stringify(TOO_BIG), { status: 422 });
      const c = cut(evalInstant(samples, expr, t).map((g) => ({ metric: g.metric, value: [t, String(g.value)] as [number, string] })));
      return { status: 'success', data: { resultType: 'vector', result: c.result }, ...(c.warnings ? { warnings: c.warnings } : {}) };
    }
    if (url.pathname.endsWith('/api/v1/query_range')) {
      const start = Number(url.searchParams.get('start')), end = Number(url.searchParams.get('end')), step = Number(url.searchParams.get('step'));
      if (end - start > 7 * 86400) return new Response(JSON.stringify({ status: 'error', error: 'query range exceeds 7 days' }), { status: 422 });
      // scanned per 24 h window, as CloudWatch counts it
      for (let w = start - parse(expr).windowSec; w < end; w += 86400) if (tooBig(expr, w, Math.min(end, w + 86400))) return new Response(JSON.stringify(TOO_BIG), { status: 422 });
      const series = new Map<string, { metric: Record<string, string>; values: Array<[number, string]> }>();
      for (let t = start; t <= end; t += step) {
        for (const g of evalInstant(samples, expr, t)) {
          const key = JSON.stringify(Object.entries(g.metric).sort());
          (series.get(key) ?? series.set(key, { metric: g.metric, values: [] }).get(key)!).values.push([t, String(g.value)]);
        }
      }
      const c = cut([...series.values()].filter((s) => s.values.some(([, v]) => Number(v) !== 0)));
      return { status: 'success', data: { resultType: 'matrix', result: c.result }, ...(c.warnings ? { warnings: c.warnings } : {}) };
    }
    throw new Error('Unsupported PromQL endpoint: ' + url.pathname);
  };
}

/* ---------- synthetic telemetry ---------- */
export const EMAIL = '@resource.user.email', SUB = '@resource.enduser.sub';
export const SVC = '@resource.service.name', SVC_VER = '@resource.service.version', CC_VER = '@instrumentation.@version', OS = '@resource.os.type', OS_VER = '@resource.os.version', ARCH = '@resource.host.arch', TERM = 'terminal.type';
export const TOKEN_TYPES = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;
export const TELEMETRY_MODELS = ['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5'] as const;

export interface TelemetryUser { sub: string; email: string; service: 'cowork' | 'claude-code'; version: string }
export interface TelemetryTruth {
  costByUser: Record<string, number>;
  tokensByUser: Record<string, Record<(typeof TOKEN_TYPES)[number] | 'total', number>>;
  byModelByUser: Record<string, Record<string, { cost: number; input: number; output: number; cacheRead: number; cacheCreation: number }>>;
  costPerUtcDay: Record<string, number>;
  tokensPerUtcDay: Record<string, number>;
  costPerUtcDayByModel: Record<string, Record<string, number>>;
  sessionsByUser: Record<string, number>;
  versions: Record<string, string[]>;
  users: TelemetryUser[];
  /** inclusive-exclusive window the truth was computed over: from < t ≤ to */
  from: number; to: number;
}

export interface GenTelemetryOptions { users?: TelemetryUser[]; days?: number; now: number; seed?: number; /** per-user total cost, in order of `users` (optional) */ costs?: number[] }

/**
 * Per-minute DELTA samples for `days` days ending at `now`. Samples sit strictly inside (now − days·24h, now], never
 * in the hour before a UTC midnight (the route's partial-day windows round up to whole hours, so a sample there would
 * be legitimately counted twice by the API — that is the API's documented approximation, not a slicing error).
 * Two edge samples exercise the left-open/right-closed window: one at exactly a UTC midnight, one at exactly now − 24h.
 */
export function genTelemetry({ users, days = 7, now, seed = 7, costs }: GenTelemetryOptions): { samples: Sample[]; truth: TelemetryTruth } {
  const rnd = lcg(seed);
  const us: TelemetryUser[] = users ?? [
    { sub: '9478b418-0000-7000-8000-fb96981cad0a', email: 'user1@example.test', service: 'cowork', version: '2.9939.4' },
    { sub: '9478b419-0000-7000-8000-fb96981cad0b', email: 'user2@example.test', service: 'cowork', version: '2.10000.0' },
  ];
  const nowSec = Math.floor(now / 1000), fromSec = nowSec - days * 86400;
  const samples: Sample[] = [];
  const minuteIn = () => {
    for (;;) {
      const t = fromSec + 60 + 60 * Math.floor(rnd.next() * ((nowSec - fromSec - 120) / 60));
      const secOfDay = t % 86400;
      if (secOfDay < 23 * 3600) return t; // stay clear of the hour before midnight (see doc comment)
    }
  };
  const pickModel = () => TELEMETRY_MODELS[Math.floor(rnd.next() * TELEMETRY_MODELS.length)];
  us.forEach((u, ui) => {
    const base = { [EMAIL]: u.email, [SUB]: u.sub };
    const n = 10 + ui * 4;
    const total = costs?.[ui];
    let spent = 0;
    for (let i = 0; i < n; i++) {
      const t = minuteIn(), model = pickModel();
      // with `costs`, the per-user total is exact: the last sample absorbs the rounding of the others
      const cost = total !== undefined ? (i === n - 1 ? Math.round((total - spent) * 1e6) / 1e6 : Math.round((total / n) * 1e6) / 1e6) : Math.round(rnd.next() * 5e6) / 1e6;
      spent += cost;
      samples.push({ metric: { __name__: 'claude_code.cost.usage', ...base, model }, t, v: cost });
      for (const type of TOKEN_TYPES) samples.push({ metric: { __name__: 'claude_code.token.usage', ...base, model, type }, t, v: 100 + Math.floor(rnd.next() * 5000) });
    }
    for (let i = 0, k = 2 + ui; i < k; i++) {
      samples.push({ metric: { __name__: 'claude_code.session.count', ...base, [SVC]: u.service, [SVC_VER]: u.version, [CC_VER]: '2.1.' + (280 + ui), [OS]: 'darwin', [OS_VER]: '15.1', [ARCH]: 'arm64', [TERM]: 'Apple_Terminal' }, t: minuteIn(), v: 1 });
    }
  });
  // Edge samples (user 0): a UTC midnight strictly inside the range, and exactly now − 24h (a 24h-slice edge).
  const u0 = us[0]; const base0 = { [EMAIL]: u0.email, [SUB]: u0.sub };
  const midnight = Math.floor((nowSec - 2 * 86400) / 86400) * 86400;
  samples.push({ metric: { __name__: 'claude_code.cost.usage', ...base0, model: TELEMETRY_MODELS[0] }, t: midnight, v: 0.25 });
  samples.push({ metric: { __name__: 'claude_code.cost.usage', ...base0, model: TELEMETRY_MODELS[1] }, t: nowSec - 86400, v: 0.5 });
  samples.sort((a, b) => a.t - b.t);
  return { samples, truth: telemetryTruth(samples, us, fromSec, nowSec) };
}

/** Direct reductions over the samples in (from, to]. */
export function telemetryTruth(samples: Sample[], users: TelemetryUser[], fromSec: number, toSec: number): TelemetryTruth {
  const t: TelemetryTruth = { costByUser: {}, tokensByUser: {}, byModelByUser: {}, costPerUtcDay: {}, tokensPerUtcDay: {}, costPerUtcDayByModel: {}, sessionsByUser: {}, versions: {}, users, from: fromSec, to: toSec };
  const inc = (m: Record<string, number>, k: string, by: number) => { m[k] = (m[k] ?? 0) + by; };
  for (const s of samples) {
    if (!(s.t > fromSec && s.t <= toSec)) continue;
    // UTC day of the slice (start, end] that contains the sample: a sample at exactly midnight belongs to the previous day.
    const sub = s.metric[SUB], model = s.metric.model, day = dayKey(s.t * 1000 - 1);
    if (s.metric.__name__ === 'claude_code.cost.usage') {
      inc(t.costByUser, sub, s.v); inc(t.costPerUtcDay, day, s.v);
      inc((t.costPerUtcDayByModel[day] ??= {}), model, s.v);
      const bm = (t.byModelByUser[sub] ??= {}); (bm[model] ??= { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }).cost += s.v;
    } else if (s.metric.__name__ === 'claude_code.token.usage') {
      const type = s.metric.type as (typeof TOKEN_TYPES)[number];
      const tk = (t.tokensByUser[sub] ??= { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 });
      tk[type] += s.v; tk.total += s.v; inc(t.tokensPerUtcDay, day, s.v);
      const bm = (t.byModelByUser[sub] ??= {}); (bm[model] ??= { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 })[type] += s.v;
    } else if (s.metric.__name__ === 'claude_code.session.count') {
      inc(t.sessionsByUser, sub, s.v);
      const svc = s.metric[SVC], ver = s.metric[SVC_VER];
      if (svc && ver && !(t.versions[svc] ??= []).includes(ver)) t.versions[svc].push(ver);
    }
  }
  return t;
}
