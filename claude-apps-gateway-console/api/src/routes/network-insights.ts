// Network insights. Read-only.
//
//   GET /network/timeline?range            requests and refusals per bin reaching the gateway, for the whole range
//                                          (the strip above the request path; clicking a bar focuses that bin)
//   GET /network/insights?range[&from&to]  the charts and lists under the map, for the range or the focused bin
//
// Two sources, never added to or subtracted from each other:
// - the gateway audit log (refusals, model calls, sign-ins) covers the whole window;
// - the WAF request log (what reached the load balancer, by client and path) starts when WAF logging was switched
//   on, so its coverage start is reported and the UI marks the bins before it.
// "Yours" = an IP that signed in or refreshed a session (gateway log), or sent a signed-in request (WAF log).
import { DescribeLogStreamsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { getCtx } from '../core/ctx.js';
import { cached, TTL } from '../core/cache.js';
import { ok, parseRange, route, type Route } from '../core/http.js';
import { insights, AUDIT_FIELDS } from '../core/logs.js';
import { edgeEvents, type EdgeEvent } from './edge.js';
import { awsRange, rdap } from './edge.js';

/** Bin size for a window, as an Insights bin() literal and in ms. */
export function binOf(from: Date, to: Date): { lit: string; ms: number } {
  // ~60–170 bins per range (1h → 60 × 1m, 6h → 72 × 5m, 24h → 96 × 15m, 7d → 168 × 1h, 30d → 120 × 6h): fine enough
  // to see when a scan started and stopped, and few enough for one Insights query and a readable strip.
  const h = (to.getTime() - from.getTime()) / 3600e3;
  return h <= 1.01 ? { lit: '1m', ms: 60e3 } : h <= 6.01 ? { lit: '5m', ms: 300e3 } : h <= 24.01 ? { lit: '15m', ms: 900e3 } : h <= 24 * 7 + 0.01 ? { lit: '1h', ms: 3600e3 } : { lit: '6h', ms: 21600e3 };
}
/** Every bin start in [from, to), so empty bins render as empty, not missing. */
export function binStarts(from: Date, to: Date, ms: number): string[] {
  const out: string[] = [];
  for (let t = Math.floor(from.getTime() / ms) * ms; t < to.getTime(); t += ms) out.push(new Date(t).toISOString());
  return out;
}
const iso = (v?: string) => (v ? (v.includes('T') ? new Date(v).toISOString() : new Date(v.replace(' ', 'T') + 'Z').toISOString()) : '');

/** When the WAF log group's first event was written (cached): edge figures start here. */
async function wafCoverageStart(): Promise<string | null> {
  const { aws, s } = getCtx();
  return cached('waf:coverage', TTL.long, async () => {
    let first: number | null = null; let token: string | undefined;
    do {
      const r = await aws.logs.send(new DescribeLogStreamsCommand({ logGroupName: s.wafLogGroup, nextToken: token, limit: 50 }));
      for (const st of r.logStreams ?? []) if (st.firstEventTimestamp && (first === null || st.firstEventTimestamp < first)) first = st.firstEventTimestamp;
      token = r.nextToken;
    } while (token);
    return first ? new Date(first).toISOString() : null;
  });
}

/** Which Claude product sent a request, from its user agent (and the path for Desktop chat calls). */
export type Product = 'cowork' | 'code' | 'desktop' | 'telemetry' | 'console' | 'other';
export function productOf(e: Pick<EdgeEvent, 'ua' | 'tool' | 'path'>): Product {
  const ua = e.ua ?? '';
  if (/^claude-cli\/[\d.]+ \([^)]*local-agent/i.test(ua)) return 'cowork';
  if (/^claude-cli\//i.test(ua)) return 'code';
  if (/\bClaude\/[\d.]+/.test(ua)) return 'desktop';
  if (/^OTel-OTLP-Exporter/i.test(ua)) return 'telemetry';
  if (e.tool.name === 'Admin Center (admin API)') return 'console';
  return 'other';
}

/** Known gateway routes and what they are, for "Top allowed paths" (anything else isn't a gateway route). The same
 *  routes the WAF's UnknownPath rule allows (gateway stack, knownRoutes). count_tokens: Bedrock answers it for models
 *  that can count tokens (gateway 2.1.309: Haiku 4.5 here) and 501 for the rest; 2.1.274 answered every one 501. */
const ROUTE_LABEL: Array<[RegExp, string]> = [
  [/^\/v1\/messages\/count_tokens$/, 'Token estimates'], [/^\/v1\/messages$/, 'Model calls'],
  [/^\/api\/oauth\/usage$/, 'Usage and limits (Claude Code)'], [/^\/api\/hello$/, 'Client probe'],
  [/^\/v1\/logs$/, 'Telemetry (logs)'], [/^\/v1\/metrics$/, 'Telemetry (metrics)'], [/^\/v1\/traces$/, 'Telemetry (traces)'],
  [/^\/v1\/organizations\//, 'Admin API'], [/^\/oauth\/token$/, 'Token refresh'], [/^\/oauth\//, 'Sign-in'],
  [/^\/\.well-known\//, 'Sign-in discovery'], [/^\/device/, 'Device sign-in'], [/^\/user\/bootstrap$/, 'Desktop configuration'],
  [/^\/managed\//, 'Claude Code settings'], [/^\/(healthz|readyz)$/, 'Health check'], [/^\/v1\/models$/, 'Model list'],
];
export const routeLabel = (path: string) => ROUTE_LABEL.find(([rx]) => rx.test(path))?.[1] ?? null;
// Some refusals carry no path (the gateway logs an IP-allowlist refusal before routing): group them as ''.
const pathKey = (p: string | undefined) => (!p ? '' : p.startsWith('/v1/organizations/') ? '/v1/organizations/…' : p.startsWith('/.well-known/') ? '/.well-known/…' : p);

const nonEmpty = <T>(xs: T[]) => xs.filter((x) => x);
const blocked = (e: EdgeEvent) => e.action !== 'ALLOW' && e.action !== 'COUNT';

export const networkInsightRoutes: Route[] = [
  route('GET', '/network/timeline', async (req) => {
    const { aws, s } = getCtx();
    // Always the whole range: the strip is how you pick a bin inside it.
    const { from, to } = parseRange({ range: req.query.range ?? '24h' });
    const b = binOf(from, to);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | stats sum(evt="inference" and path="/v1/messages") as model, sum(evt="auth.denied" or evt="access.denied") as refused, sum(evt="spend.blocked") as capped by bin(${b.lit}) as t`, from, to);
    const by = new Map(rows.map((r) => [iso(r.t), r]));
    return ok({
      range: { from: from.toISOString(), to: to.toISOString() }, bin: b.lit, binMs: b.ms,
      bins: binStarts(from, to, b.ms).map((t) => { const r = by.get(t); return { t, model: +(r?.model ?? 0), refused: +(r?.refused ?? 0), capped: +(r?.capped ?? 0) }; }),
    });
  }),

  route('GET', '/network/insights', async (req) => {
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const b = binOf(from, to);
    const [outcome, refusedIps, refusedPaths, ownRows, reasons, coverage, edge] = await Promise.all([
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | stats sum(evt="inference" and path="/v1/messages" and status<400) as answered, sum(evt="inference" and path="/v1/messages" and status>=400 and status<500) as rejected, sum(evt="inference" and path="/v1/messages" and status>=500) as upstream, sum(evt="auth.denied" and reason="missing_token") as missing, sum((evt="auth.denied" and reason!="missing_token") or evt="access.denied") as invalid by bin(${b.lit}) as t`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["auth.denied","access.denied"] | stats count() as n, count_distinct(path) as paths, latest(reason) as why by client_ip | sort n desc | limit 12`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["auth.denied","access.denied"] | stats count() as n by path, client_ip | sort n desc | limit 400`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["session.mint","session.refresh"] and ispresent(client_ip) | stats count() as n by client_ip`, new Date(Math.min(from.getTime(), to.getTime() - 7 * 86400e3)), to, { ttl: TTL.long }).catch(() => []),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | stats sum(evt="auth.denied" and reason="missing_token") as missing, sum((evt="auth.denied" and reason!="missing_token") or evt="access.denied") as invalid, sum(evt="inference" and path="/v1/messages" and status=400) as notAllowed, sum(evt="spend.blocked") as overCap`, from, to),
      wafCoverageStart().catch(() => null),
      edgeEvents(from, to).catch(() => null),
    ]);

    const events = edge?.events ?? [];
    // Yours: signed in from there (gateway), or sent a signed-in request (WAF).
    const own = new Set<string>([...ownRows.map((r) => r.client_ip).filter(Boolean), ...events.filter((e) => e.signedIn || e.apiKey || e.tool.kind === 'ours').map((e) => e.ip)]);

    // 1. Requests by outcome (gateway log, whole window)
    const ob = new Map(outcome.map((r) => [iso(r.t), r]));
    const outcomeSeries = binStarts(from, to, b.ms).map((t) => { const r = ob.get(t); return { t, answered: +(r?.answered ?? 0), rejected: +(r?.rejected ?? 0), upstream: +(r?.upstream ?? 0), invalid: +(r?.invalid ?? 0), missing: +(r?.missing ?? 0) }; });

    // 2. Traffic by Claude product (WAF log)
    const PRODUCTS: Product[] = ['cowork', 'code', 'desktop', 'telemetry', 'console', 'other'];
    const pb = new Map<string, Record<Product, number>>();
    for (const e of events) {
      const k = new Date(Math.floor(Date.parse(e.ts) / b.ms) * b.ms).toISOString();
      const row = pb.get(k) ?? Object.fromEntries(PRODUCTS.map((p) => [p, 0])) as Record<Product, number>;
      row[productOf(e)]++; pb.set(k, row);
    }
    const productSeries = binStarts(from, to, b.ms).map((t) => ({ t, ...(pb.get(t) ?? Object.fromEntries(PRODUCTS.map((p) => [p, 0]))) }));
    const productTotals = Object.fromEntries(PRODUCTS.map((p) => [p, events.filter((e) => productOf(e) === p).length])) as Record<Product, number>;
    const desktopChat = events.filter((e) => productOf(e) === 'desktop' && e.path === '/v1/messages').length;

    // 3a. Top allowed paths (WAF): gateway routes, allowed, not matched by a counting rule. OK share = not refused by
    // the gateway on that path over the WAF's own window (both from the same hours).
    const wafFrom = coverage && Date.parse(coverage) > from.getTime() ? new Date(coverage) : from;
    const allowed = events.filter((e) => !blocked(e) && e.action !== 'COUNT' && routeLabel(e.path));
    const byPath = new Map<string, { n: number; label: string; products: Map<Product, number> }>();
    for (const e of allowed) {
      const k = pathKey(e.path);
      const v = byPath.get(k) ?? { n: 0, label: routeLabel(e.path)!, products: new Map() };
      v.n++; v.products.set(productOf(e), (v.products.get(productOf(e)) ?? 0) + 1); byPath.set(k, v);
    }
    const refusedInWafWindow = wafFrom.getTime() > from.getTime()
      ? await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["auth.denied","access.denied"] | stats count() as n by path`, wafFrom, to).catch(() => [])
      : null;
    const refusedByPath = new Map<string, number>();
    for (const r of refusedInWafWindow ?? refusedPaths.reduce((acc, r) => { const f = acc.find((x) => x.path === r.path); if (f) f.n = String(+f.n + +r.n); else acc.push({ path: r.path, n: r.n }); return acc; }, [] as Array<Record<string, string>>)) {
      refusedByPath.set(pathKey(r.path), (refusedByPath.get(pathKey(r.path)) ?? 0) + +r.n);
    }
    const PRODUCT_LABEL: Record<Product, string> = { cowork: 'Cowork', code: 'Claude Code', desktop: 'Claude Desktop', telemetry: 'Claude clients', console: 'the Admin Center', other: 'other clients' };
    const allowedPaths = [...byPath].sort((a, b2) => b2[1].n - a[1].n).slice(0, 8).map(([path, v]) => {
      const top = [...v.products].sort((a, b2) => b2[1] - a[1])[0]?.[0];
      const refused = refusedByPath.get(path) ?? 0;
      return { path, what: v.label, from: top ? PRODUCT_LABEL[top] : null, requests: v.n, okShare: v.n ? Math.max(0, Math.min(1, 1 - refused / (v.n + refused))) : null };
    });

    // 3b. Top refused & blocked IPs: gateway refusals + WAF blocks / would-blocks, by IP.
    const wafStops = new Map<string, { blocked: number; would: number; tools: Map<string, number> }>();
    for (const e of events) {
      const v = wafStops.get(e.ip) ?? { blocked: 0, would: 0, tools: new Map() };
      if (blocked(e)) v.blocked++; else if (e.action === 'COUNT') v.would++;
      v.tools.set(e.tool.name, (v.tools.get(e.tool.name) ?? 0) + 1); wafStops.set(e.ip, v);
    }
    const ips = new Map<string, { refused: number; paths: number; why: string | null }>();
    for (const r of refusedIps) if (r.client_ip) ips.set(r.client_ip, { refused: +r.n, paths: +r.paths, why: r.why || null });
    for (const [ip, v] of wafStops) if ((v.blocked || v.would) && !ips.has(ip)) ips.set(ip, { refused: 0, paths: 0, why: null });
    const ranked = [...ips].map(([ip, g]) => { const w = wafStops.get(ip); return { ip, ...g, blocked: w?.blocked ?? 0, would: w?.would ?? 0, stopped: g.refused + (w?.blocked ?? 0) + (w?.would ?? 0), tool: w ? [...w.tools].sort((a, b2) => b2[1] - a[1])[0]?.[0] ?? null : null, yours: own.has(ip) }; })
      .sort((a, b2) => b2.stopped - a.stopped).slice(0, 6);
    // Network owner: AWS range first (service + region), else the registry (RDAP), both cached a day.
    const owners = await Promise.all(ranked.map(async (r) => {
      if (r.yours) return 'your network';
      const a = await awsRange(r.ip).catch(() => null);
      if (a && a.service !== 'AMAZON') return `Amazon ${a.service} · ${a.region}`;
      const o = await Promise.race([rdap(r.ip).catch(() => null), new Promise<null>((res) => setTimeout(() => res(null), 4000))]);
      return o?.org ?? o?.name ?? (a ? `Amazon (AWS) · ${a.region}` : null);
    }));
    const refusedSources = ranked.map((r, i) => ({ ...r, owner: owners[i] }));

    // 5. Refused at the gateway, by reason (+ how many from your own IPs)
    const rr = reasons[0] ?? {};
    const ownRefused = refusedIps.filter((r) => own.has(r.client_ip)).reduce((a, r) => a + +r.n, 0);

    // 6. Paths refused before sign-in, with how much of each came from your own IPs
    const pathAgg = new Map<string, { n: number; own: number }>();
    for (const r of refusedPaths) { if (!r.path) continue; const v = pathAgg.get(r.path) ?? { n: 0, own: 0 }; v.n += +r.n; if (own.has(r.client_ip)) v.own += +r.n; pathAgg.set(r.path, v); }
    const refusedPathList = [...pathAgg].sort((a, b2) => b2[1].n - a[1].n).slice(0, 8).map(([path, v]) => ({ path, n: v.n, own: v.own }));

    return ok({
      range: { from: from.toISOString(), to: to.toISOString() }, bin: b.lit, binMs: b.ms,
      edgeCoverage: { since: coverage, partial: !!coverage && Date.parse(coverage) > from.getTime(), truncated: !!edge?.truncated, available: !!edge },
      outcome: { series: outcomeSeries, totals: outcomeSeries.reduce((a, p) => ({ answered: a.answered + p.answered, rejected: a.rejected + p.rejected, upstream: a.upstream + p.upstream, invalid: a.invalid + p.invalid, missing: a.missing + p.missing }), { answered: 0, rejected: 0, upstream: 0, invalid: 0, missing: 0 }) },
      products: { series: productSeries, totals: productTotals, desktopChat },
      allowedPaths, refusedSources,
      reasons: { missing: +(rr.missing ?? 0), invalid: +(rr.invalid ?? 0), notAllowed: +(rr.notAllowed ?? 0), overCap: +(rr.overCap ?? 0), fromYourIps: ownRefused },
      refusedPaths: refusedPathList,
      notes: nonEmpty([edge?.truncated ? 'More than 5,000 edge requests in this window: edge figures cover the newest 5,000.' : '']),
    });
  }),
];
