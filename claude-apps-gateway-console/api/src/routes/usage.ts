// Per-user tokens and USD from Desktop/Cowork telemetry (CloudWatch OTLP metrics, PromQL). Everyone is counted:
// core/telemetry.ts asks in parts when one answer would pass CloudWatch's 500 series, and keeps finished days.
import { createHash } from 'node:crypto';
import { getCtx, markCapped, recordQuery } from '../core/ctx.js';
import { bad, ok, parseRange, route, q1, type Route, adminOnly, isAdmin } from '../core/http.js';
import { cached, TTL } from '../core/cache.js';
import { instantRaw, rangeRaw, EMAIL, SUB, type Matrix, type Vector } from '../core/promql.js';
import { family, inParts, rangeTotals, type Family, type Piece } from '../core/telemetry.js';

const COST_M = 'claude_code.cost.usage', TOKEN_M = 'claude_code.token.usage', SESS_M = 'claude_code.session.count';
const PERSON = `"${EMAIL}","${SUB}"`;
/** A PromQL string literal's contents (a sub or email from the URL never ends the string early). */
export const promStr = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const sel = (metric: string, m: string) => `{__name__="${metric}"${m}}`;
const SVC = '@resource.service.name', SVC_VER = '@resource.service.version', CC_VER = '@instrumentation.@version', OS = '@resource.os.type', OS_VER = '@resource.os.version', ARCH = '@resource.host.arch', TERM = 'terminal.type';

/** The per-person lists every page reads (kept by day; the refresher keeps the last 61 days ready). */
export const FAM = {
  cost: family('cost-person-model', (m, w) => `sum by (${PERSON},model) (sum_over_time(${sel(COST_M, m)}[${w}]))`),
  tokens: family('tokens-person', (m, w) => `sum by (${PERSON}) (sum_over_time(${sel(TOKEN_M, m)}[${w}]))`),
  tokenTypes: family('tokens-type', (m, w) => `sum by (type) (sum_over_time(${sel(TOKEN_M, m)}[${w}]))`),
  sessions: family('sessions-person', (m, w) => `sum by (${PERSON}) (sum_over_time(${sel(SESS_M, m)}[${w}]))`),
  clients: family('sessions-clients', (m, w) => `sum by (${PERSON},"${SVC}","${SVC_VER}","${CC_VER}","${OS}","${OS_VER}","${ARCH}") (sum_over_time(${sel(SESS_M, m)}[${w}]))`),
  terms: family('sessions-terms', (m, w) => `sum by (${PERSON},"${SVC}","${TERM}") (sum_over_time(${sel(SESS_M, m)}[${w}]))`),
  // fleet by model, for the multi-day charts (Usage, Models): a few series, kept by day like the lists
  costModel: family('cost-model', (m, w) => `sum by (model) (sum_over_time(${sel(COST_M, m)}[${w}]))`),
  tokensModel: family('tokens-model', (m, w) => `sum by (model) (sum_over_time(${sel(TOKEN_M, m)}[${w}]))`),
};
export const TELEMETRY_FAMILIES: Family[] = Object.values(FAM);

const rangeWords = (from: Date, to: Date) => { const h = Math.round((to.getTime() - from.getTime()) / 3600e3); return h >= 48 ? `${Math.round(h / 24)} days` : `${h} hours`; };
/** Totals over the range for a family (the caller's `what` names it on the "still reading" note). */
const totals = async (f: Family, from: Date, to: Date) => (await rangeTotals(f, from, to, { what: `${rangeWords(from, to)} of telemetry` })).rows;

/** Numeric per-segment version compare (non-numeric segments count as 0). */
export function cmpVersion(a: string, b: string): number {
  const pa = a.split('.'), pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = parseInt(pa[i] ?? '0', 10) || 0, y = parseInt(pb[i] ?? '0', 10) || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

export interface ClientRow { service: string | null; version: string | null; claudeCodeVersion: string | null; os: string | null; osVersion: string | null; arch: string | null; sessions: number; lastSeen: string | null; terminalTypes: string[] }
export interface ClientUser { sub: string | null; email: string | null; clients: ClientRow[]; newestVersions: Record<string, string> }

/**
 * Daily buckets as a Matrix. CloudWatch's PromQL query_range returns no points once the step reaches
 * 24h (verified: 1h/6h steps work, 86400 returns []), so multi-day timelines are built from one instant
 * sum_over_time() per UTC day, evaluated at the bucket end. ≤ 31 instant queries, each cached.
 */
/** One instant query summed across parts (split only when an answer is cut or too big), cached like promQuery. */
async function instantInParts(expr: (m: string) => string, at: Date): Promise<Vector[]> {
  const { s } = getCtx();
  const root = expr('');
  recordQuery({ kind: 'promql', text: root, source: 'CloudWatch PromQL (/api/v1/query)' });
  const t = Math.floor(at.getTime() / 1000);
  const a = await cached(`promqp:${root}:${Math.floor(t / 30)}`, TTL.short, () => inParts<Vector>(`timeline|${root}`, (m) => instantRaw(s, expr(m), at)));
  if (a.capped) markCapped(root);
  const out = new Map<string, Vector>();
  for (const part of a.rows) for (const r of part) {
    const k = JSON.stringify(r.metric);
    const cur = out.get(k);
    if (cur) cur.value = [cur.value[0], String(Number(cur.value[1]) + Number(r.value[1]))]; else out.set(k, { metric: r.metric, value: [r.value[0], r.value[1]] });
  }
  return [...out.values()];
}
/** One range query summed across parts, point by point. */
async function rangeInParts(expr: (m: string) => string, from: Date, to: Date, stepSec: number): Promise<Matrix[]> {
  const { s } = getCtx();
  const root = expr('');
  recordQuery({ kind: 'promql', text: root, source: 'CloudWatch PromQL (/api/v1/query_range)' });
  const a = await cached(`promrp:${root}:${Math.floor(from.getTime() / 1000)}:${Math.floor(to.getTime() / 1000)}:${stepSec}`, TTL.medium, () => inParts<Matrix>(`timeline-range|${root}`, (m) => rangeRaw(s, expr(m), from, to, stepSec)));
  if (a.capped) markCapped(root);
  const out = new Map<string, { metric: Record<string, string>; at: Map<number, number> }>();
  for (const part of a.rows) for (const sr of part) {
    const k = JSON.stringify(sr.metric);
    const cur = out.get(k) ?? out.set(k, { metric: sr.metric, at: new Map() }).get(k)!;
    for (const [t, v] of sr.values ?? []) cur.at.set(t, (cur.at.get(t) ?? 0) + (Number(v) || 0));
  }
  return [...out.values()].map((x) => ({ metric: x.metric, values: [...x.at.entries()].sort((p, q) => p[0] - q[0]).map(([t, v]) => [t, String(v)] as [number, string]) }));
}

async function dailyMatrix(expr: (m: string, win: string) => string, from: Date, to: Date): Promise<Matrix[]> {
  const bounds: Array<{ start: Date; end: Date }> = [];
  let start = from;
  while (start < to) {
    const midnight = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 1));
    const end = midnight < to ? midnight : to;
    bounds.push({ start, end }); start = end;
  }
  const series = new Map<string, Matrix>();
  await Promise.all(bounds.map(async ({ start, end }) => {
    const h = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / 3600e3));
    const t = Math.floor(start.getTime() / 1000); // bucket is labelled by its start, like query_range points
    for (const r of await instantInParts((m) => expr(m, `${h}h`), end)) {
      const key = JSON.stringify(r.metric);
      const m = series.get(key) ?? { metric: r.metric, values: [] };
      m.values.push([t, r.value[1]]); series.set(key, m);
    }
  }));
  for (const m of series.values()) m.values.sort((a, b) => a[0] - b[0]);
  return [...series.values()];
}

export interface TokenBreakdown { input: number; output: number; cacheRead: number; cacheCreation: number; total: number }
/** A person's row in the lists (People, Usage, Cost): totals, and USD per model for "Top models". Tokens by type and
 *  by model are on the person's own page (usageForPerson), so the lists ask CloudWatch for 1 series a person, not 8. */
export interface UserUsage { email: string | null; sub: string | null; cost: number; tokens: { total: number }; byModel: Record<string, { cost: number }>; sessions: number }
export interface UsageTotals { cost: number; tokens: number; sessions: number; people: number; byType: Omit<TokenBreakdown, 'total'> }

export async function usageByUser(from: Date, to: Date): Promise<{ users: UserUsage[]; totals: UsageTotals }> {
  const [cost, tok, types, sess] = await Promise.all([totals(FAM.cost, from, to), totals(FAM.tokens, from, to), totals(FAM.tokenTypes, from, to), totals(FAM.sessions, from, to)]);
  const users = new Map<string, UserUsage>();
  const get = (m: Record<string, string>) => {
    const k = m[SUB] || m[EMAIL] || 'unknown';
    let u = users.get(k);
    if (!u) { u = { email: m[EMAIL] || null, sub: m[SUB] || null, cost: 0, tokens: { total: 0 }, byModel: {}, sessions: 0 }; users.set(k, u); }
    return u;
  };
  for (const r of cost) { const u = get(r.metric); u.cost += r.v; (u.byModel[r.metric.model ?? 'unknown'] ??= { cost: 0 }).cost += r.v; }
  for (const r of tok) get(r.metric).tokens.total += r.v;
  for (const r of sess) get(r.metric).sessions += r.v;
  const byType = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  for (const r of types) { const t = r.metric.type as keyof typeof byType; if (t in byType) byType[t] += r.v; }
  const list = [...users.values()].sort((a, b) => b.cost - a.cost);
  return { users: list, totals: { cost: list.reduce((a, u) => a + u.cost, 0), tokens: list.reduce((a, u) => a + u.tokens.total, 0), sessions: list.reduce((a, u) => a + u.sessions, 0), people: list.length, byType } };
}

/** One person's usage, with tokens by type and by model: three small queries filtered to them (never the whole list). */
export interface PersonUsage { email: string | null; sub: string | null; cost: number; tokens: TokenBreakdown; byModel: Record<string, { cost: number; input: number; output: number; cacheRead: number; cacheCreation: number }>; sessions: number }
export const personFilter = (who: { sub?: string | null; email?: string | null }) => (who.sub ? `,"${SUB}"="${promStr(who.sub)}"` : who.email ? `,"${EMAIL}"="${promStr(who.email)}"` : null);
export async function usageForPerson(who: { sub?: string | null; email?: string | null }, from: Date, to: Date): Promise<PersonUsage | null> {
  return (await personUsage(who, from, to)).usage;
}
/** The person's usage, and their USD by model for each UTC day of the range (their page's chart: no extra queries). */
export async function personUsage(who: { sub?: string | null; email?: string | null }, from: Date, to: Date): Promise<{ usage: PersonUsage | null; costByDay: Piece[] }> {
  const bySub = await usageFiltered(who.sub ? { sub: who.sub } : who, from, to);
  // telemetry from clients that sent no sub carries only the email (as the lists key it)
  if (bySub.usage || !(who.sub && who.email)) return bySub;
  return usageFiltered({ email: who.email }, from, to);
}
async function usageFiltered(who: { sub?: string | null; email?: string | null }, from: Date, to: Date): Promise<{ usage: PersonUsage | null; costByDay: Piece[] }> {
  const f = personFilter(who);
  if (!f) return { usage: null, costByDay: [] };
  const id = createHashHex(f);
  const what = { what: `${rangeWords(from, to)} of telemetry` };
  const [costR, tok, sess] = await Promise.all([
    rangeTotals(family(`person-cost-${id}`, (m, w) => `sum by (${PERSON},model) (sum_over_time({__name__="${COST_M}"${f}${m}}[${w}]))`, false), from, to, what),
    totals(family(`person-tokens-${id}`, (m, w) => `sum by (${PERSON},model,type) (sum_over_time({__name__="${TOKEN_M}"${f}${m}}[${w}]))`, false), from, to),
    totals(family(`person-sessions-${id}`, (m, w) => `sum by (${PERSON}) (sum_over_time({__name__="${SESS_M}"${f}${m}}[${w}]))`, false), from, to),
  ]);
  const cost = costR.rows;
  if (!cost.length && !tok.length && !sess.length) return { usage: null, costByDay: costR.pieces };
  const any = cost[0]?.metric ?? tok[0]?.metric ?? sess[0]!.metric;
  const u: PersonUsage = { email: any[EMAIL] || who.email || null, sub: any[SUB] || who.sub || null, cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 }, byModel: {}, sessions: 0 };
  const model = (m: string) => (u.byModel[m] ??= { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
  for (const r of tok) { const t = r.metric.type as keyof Omit<TokenBreakdown, 'total'>; if (t in u.tokens && (t as string) !== 'total') { u.tokens[t] += r.v; u.tokens.total += r.v; model(r.metric.model ?? 'unknown')[t] += r.v; } }
  for (const r of cost) { u.cost += r.v; model(r.metric.model ?? 'unknown').cost += r.v; }
  for (const r of sess) u.sessions += r.v;
  return { usage: u, costByDay: costR.pieces };
}
const createHashHex = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** Which apps / versions / OSes each user runs, from session.count resource attributes. */
export async function clientsByUser(from: Date, to: Date): Promise<{ users: ClientUser[]; newestVersions: Record<string, string>; note: string; error?: string }> {
    try {
      const [clients, terms] = await Promise.all([totals(FAM.clients, from, to), totals(FAM.terms, from, to)]);
      const lbl = (m: Record<string, string>, k: string) => (m[k] === undefined || m[k] === '' ? null : m[k]);
      const userKey = (m: Record<string, string>) => m[SUB] || m[EMAIL] || 'unknown';
      const termsBy = new Map<string, Set<string>>(); // `${user}|${service}` → terminal types
      for (const r of terms) { const t = lbl(r.metric, TERM); if (!t) continue; const k = `${userKey(r.metric)}|${lbl(r.metric, SVC) ?? ''}`; (termsBy.get(k) ?? termsBy.set(k, new Set()).get(k)!).add(t); }
      const users = new Map<string, ClientUser>();
      const newest: Record<string, string> = {};
      for (const r of clients) {
        const k = userKey(r.metric);
        let u = users.get(k);
        if (!u) { u = { sub: lbl(r.metric, SUB), email: lbl(r.metric, EMAIL), clients: [], newestVersions: {} }; users.set(k, u); }
        const service = lbl(r.metric, SVC), version = lbl(r.metric, SVC_VER);
        u.clients.push({ service, version, claudeCodeVersion: lbl(r.metric, CC_VER), os: lbl(r.metric, OS), osVersion: lbl(r.metric, OS_VER), arch: lbl(r.metric, ARCH), sessions: r.v, lastSeen: r.lastSeen?.toISOString() ?? null, terminalTypes: [...(termsBy.get(`${k}|${service ?? ''}`) ?? [])].sort() });
        if (service && version) {
          if (!u.newestVersions[service] || cmpVersion(version, u.newestVersions[service]) > 0) u.newestVersions[service] = version;
          if (!newest[service] || cmpVersion(version, newest[service]) > 0) newest[service] = version;
        }
      }
      for (const u of users.values()) u.clients.sort((a, b) => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? '') || b.sessions - a.sessions);
      return ({ users: [...users.values()].sort((a, b) => (a.email ?? a.sub ?? '').localeCompare(b.email ?? b.sub ?? '')), newestVersions: newest, note: 'From Desktop/Cowork/Claude Code telemetry resource attributes; only clients that export telemetry appear. "Newest" is the newest version seen across users, not the latest release. lastSeen is the end of the latest hour with a session; within the last few hours, the time of this answer.' });
    } catch (e) { return { users: [], newestVersions: {}, note: '', error: (e as Error).message }; }
}

export const TOP_BY = ['cost', 'tokens', 'sessions'] as const;
type TopBy = (typeof TOP_BY)[number];
export const TOP_MAX = 50;
const topValue = (by: TopBy) => (u: UserUsage) => (by === 'cost' ? u.cost : by === 'tokens' ? u.tokens.total : u.sessions);

const EMPTY_TOTALS: UsageTotals = { cost: 0, tokens: 0, sessions: 0, people: 0, byType: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };
export const emptyUsage = () => ({ users: [] as UserUsage[], totals: { ...EMPTY_TOTALS, byType: { ...EMPTY_TOTALS.byType } } });

export const usageRoutes: Route[] = [
  route('GET', '/usage/by-user', async (req) => {
    const { from, to } = parseRange(req.query);
    try {
      const r = await usageByUser(from, to);
      return ok({ ...r, source: 'CloudWatch OTLP metrics (Desktop/Cowork telemetry relayed by the gateway)', note: 'USD is Claude Code\'s own estimate at list price (same figure users see in /usage). Tokens include prompt-cache reads and writes. Terminal Claude Code sessions would appear here too if they signed in through the gateway.' });
    } catch (e) { return ok({ ...emptyUsage(), error: (e as Error).message }); }
  }),
  // The top people by one figure, ranked here over everyone (Overview's card): a few rows instead of the whole list.
  // Same answers and caches as /usage/by-user. Ties by email.
  route('GET', '/usage/top', async (req) => {
    const by = q1(req.query, 'by') ?? 'cost';
    if (!TOP_BY.includes(by as TopBy)) return bad(`by must be one of ${TOP_BY.join(', ')}`);
    const n = Math.floor(Number(q1(req.query, 'n') ?? 5));
    if (!Number.isFinite(n) || n < 1 || n > TOP_MAX) return bad(`n must be 1 to ${TOP_MAX}`);
    const { from, to } = parseRange(req.query);
    const base = { by, n, source: 'CloudWatch OTLP metrics (Desktop/Cowork telemetry relayed by the gateway)' };
    try {
      const { users, totals } = await usageByUser(from, to);
      const value = topValue(by as TopBy);
      const ranked = users.filter((u) => value(u) > 0).sort((a, b) => value(b) - value(a) || (a.email ?? a.sub ?? '').localeCompare(b.email ?? b.sub ?? ''));
      const total = by === 'cost' ? totals.cost : by === 'tokens' ? totals.tokens : totals.sessions;
      return ok({ ...base, total, people: ranked.length, rows: ranked.slice(0, n).map((u, i) => ({ rank: i + 1, sub: u.sub, email: u.email, value: value(u), share: total ? value(u) / total : 0 })) });
    } catch (e) { return ok({ ...base, total: 0, people: 0, rows: [], error: (e as Error).message }); }
  }),
  // Which apps / versions / OSes each user runs, from session.count resource attributes.
  route('GET', '/usage/clients', async (req) => { const { from, to } = parseRange(req.query); return ok(await clientsByUser(from, to)); }),
  route('GET', '/usage/timeline', async (req) => {
    const { from, to } = parseRange(req.query);
    const by = q1(req.query, 'by') === 'user' ? `"${EMAIL}"` : 'model';
    const h = (to.getTime() - from.getTime()) / 3600e3;
    const step = h <= 6 ? 900 : h <= 24 ? 3600 : 86400; const win = step === 900 ? '15m' : '1h';
    // By model over days: one point per UTC day from the kept days (no query per day). By person: a query per day.
    const byDay = async (f: Family): Promise<Matrix[]> => {
      const { pieces } = await rangeTotals(f, from, to, { what: `${rangeWords(from, to)} of telemetry` });
      const out = new Map<string, Matrix>();
      for (const piece of pieces) for (const r of piece.rows) {
        const k = r.metric.model ?? 'unknown';
        (out.get(k) ?? out.set(k, { metric: { model: k }, values: [] }).get(k)!).values.push([Math.floor(piece.start.getTime() / 1000), String(r.v)]);
      }
      return [...out.values()];
    };
    const series = (metric: string) => step === 86400
      ? (by === 'model' ? byDay(metric === COST_M ? FAM.costModel : FAM.tokensModel) : dailyMatrix((m, w) => `sum by (${by}) (sum_over_time(${sel(metric, m)}[${w}]))`, from, to))
      : rangeInParts((m) => `sum by (${by}) (sum_over_time(${sel(metric, m)}[${win}]))`, from, to, step);
    try {
      const [cost, tok] = await Promise.all([series(COST_M), series(TOKEN_M)]);
      const key = by === 'model' ? 'model' : EMAIL;
      const names = [...new Set([...cost, ...tok].map((r) => r.metric[key] ?? 'unknown'))];
      // Every bucket in range, zero-filled, so charts span the selected range instead of only the buckets with data.
      const buckets: number[] = [];
      if (step === 86400) { let d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate())); for (; d < to; d = new Date(d.getTime() + 86400e3)) buckets.push(Math.floor(Math.max(d.getTime(), from.getTime()) / 1000)); }
      else { for (let t = Math.floor(from.getTime() / 1000); t < to.getTime() / 1000; t += step) buckets.push(t); }
      const pivot = (m: typeof cost) => {
        const rows = new Map<number, Record<string, number | string>>();
        for (const b of buckets) rows.set(b, { t: new Date(b * 1000).toISOString(), ...Object.fromEntries(names.map((n) => [n, 0])) });
        for (const sr of m) for (const [t, v] of sr.values) {
          // snap query_range timestamps onto our bucket grid
          const b = buckets.length ? buckets.reduce((best, x) => (x <= t && x > best ? x : best), buckets[0]) : t;
          const row = rows.get(b) ?? { t: new Date(b * 1000).toISOString() };
          const n = sr.metric[key] ?? 'unknown'; row[n] = ((row[n] as number) ?? 0) + (Number(v) || 0); rows.set(b, row);
        }
        return [...rows.values()].sort((a, b) => String(a.t).localeCompare(String(b.t)));
      };
      return ok({ step, cost: pivot(cost), tokens: pivot(tok), series: names });
    } catch (e) { return ok({ step, cost: [], tokens: [], series: [], error: (e as Error).message }); }
  }),
  route('GET', '/usage/user/:sub', async (req, p) => {
    if (!isAdmin(req)) return adminOnly();                        // one person's usage: admin only
    const { from, to } = parseRange(req.query);
    // the person's own queries (a sub, or an email for telemetry that carried no sub), never the whole list
    const who = p.sub.includes('@') ? { email: p.sub } : { sub: p.sub };
    const { usage: u, costByDay } = await personUsage(who, from, to);
    const h = (to.getTime() - from.getTime()) / 3600e3; const step = h <= 24 ? 3600 : 86400;
    if (step === 86400) {
      // one point per UTC day per model, from the same answers as the totals (no query per day)
      const models = new Map<string, Array<{ t: string; v: number }>>();
      for (const piece of costByDay) for (const r of piece.rows) (models.get(r.metric.model ?? 'unknown') ?? models.set(r.metric.model ?? 'unknown', []).get(r.metric.model ?? 'unknown')!).push({ t: piece.start.toISOString(), v: r.v });
      return ok({ usage: u, step, timeline: [...models.entries()].map(([model, points]) => ({ model, points })) });
    }
    const f = personFilter(u?.sub ? { sub: u.sub } : who)!;
    const tl = await rangeInParts((m) => `sum by (model) (sum_over_time({__name__="${COST_M}"${f}${m}}[1h]))`, from, to, step).catch(() => [] as Matrix[]);
    return ok({ usage: u, step, timeline: tl.map((sr) => ({ model: sr.metric.model, points: sr.values.map(([t, v]) => ({ t: new Date(t * 1000).toISOString(), v: Number(v) || 0 })) })) });
  }),
];
