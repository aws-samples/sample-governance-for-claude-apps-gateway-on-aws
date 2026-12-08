import { getCtx } from '../core/ctx.js';
import { adminOnly, isAdmin, ok, parseRange, q1, route, withoutPerson, type Req, type Route } from '../core/http.js';
import { insights, AUDIT_FIELDS, WARN_EXPR, INFO_EXPR, qstr, toEvent, recentEvents } from '../core/logs.js';
import { loadConfig } from '../core/config.js';
import { binFor } from './monitoring.js';

const EVENTS = ['config.load', 'session.mint', 'session.refresh', 'device.authorize', 'device.verify', 'device.callback', 'device.deny', 'auth.denied', 'access.denied', 'access.public_client', 'inference', 'managed.serve', 'desktop_bootstrap.serve', 'desktop_bootstrap.denied', 'spend.blocked', 'admin.denied', 'admin.limit.upsert', 'admin.limit.delete'];

/** Plain-language explanation for common events (shown in the detail sheet). */
export function explain(e: { evt: string; reason?: string; status?: number; path?: string; model?: string | null; result?: string }): string | null {
  switch (e.evt) {
    case 'auth.denied': return e.reason === 'missing_token' ? `Unauthenticated request to ${e.path}. Expected before sign-in (clients probe /user/bootstrap and /api/hello first).` : `Request to ${e.path} rejected: ${e.reason}.`;
    case 'access.denied': return `Client IP outside access_control allow list (${e.reason ?? 'ip'}).`;
    case 'access.public_client': return 'First request from a public IP while allow_cidrs is empty. Expected only if the gateway is intentionally reachable from the internet.';
    case 'inference': return e.status === 400 && e.model == null ? 'Rejected at the gateway before routing: usually a model not in the policy allowlist.' : e.status === 429 ? 'Blocked by a spend cap or upstream rate limit.' : e.status && e.status >= 500 ? 'All upstreams failed or timed out.' : e.status === 200 ? `Served by ${'upstream'} successfully.` : null;
    case 'session.mint': return 'Browser sign-in completed; a 1-hour gateway session token was issued.';
    case 'session.refresh': return 'Session renewed silently with the IdP refresh token.';
    case 'device.authorize': return 'Client started the device sign-in flow (user code issued).';
    case 'device.verify': return e.result === 'redirect' ? 'User submitted the code; redirected to the identity provider.' : `Code submission result: ${e.result}.`;
    case 'device.deny': return 'Someone pressed Deny on the sign-in approval page: a device asked to sign in and they didn\'t recognise it. The waiting sign-in ended without a session (gateway 2.1.290+).';
    case 'desktop_bootstrap.serve': return 'Claude Desktop fetched its configuration for the matched policy.';
    case 'desktop_bootstrap.denied': return `Desktop config refused: ${e.reason}. (not_configured / policy_not_opted_in / no_policy_matched)`;
    case 'config.load': return 'A gateway task started and loaded gateway.yaml (sha256 shown).';
    case 'spend.blocked': return 'Request blocked by a spend cap.';
    default: return null;
  }
}

/** Insights filter clauses for /logs/query, /logs/facets and /logs/histogram (evt, user, ip, status, model, q). */
function buildFilter(query: Req['query'], primary?: string): string[] {
  const f: string[] = ['ispresent(evt)'];
  const evts = query.evt; const list = Array.isArray(evts) ? evts : evts ? [evts] : [];
  if (list.length) f.push(`evt in [${list.map(qstr).join(',')}]`);
  const user = q1(query, 'user'); if (user) f.push(`(sub = ${qstr(user)} or email like /${user.replace(/[^A-Za-z0-9@._+-]/g, '')}/)`);
  const ip = q1(query, 'ip'); if (ip) f.push(`client_ip like /${ip.replace(/[^0-9.:]/g, '')}/`);
  const status = q1(query, 'status');
  if (status === 'ok') f.push('status < 400'); else if (status === 'error') f.push('status >= 400'); else if (status && /^\d{3}$/.test(status)) f.push(`status = ${status}`);
  const model = q1(query, 'model'); if (model) f.push(`model = ${qstr(model)}`);
  const text = q1(query, 'q'); if (text) f.push(`@message like /${text.replace(/[\\/]/g, '').slice(0, 80)}/`);
  const level = q1(query, 'level'); if (level === 'warn') f.push(WARN_EXPR); else if (level === 'info') f.push(INFO_EXPR);
  // Failover, as on Health: a successful model request served by an upstream other than the primary.
  if (primary !== undefined) f.push(`evt = "inference" and status < 400 and upstream != ${qstr(primary)}`);
  return f;
}
/** Primary upstream (first in gateway.yaml) when the request asks for failovers; undefined otherwise. */
async function failoverPrimary(query: Req['query']): Promise<string | undefined> {
  if (q1(query, 'failover') !== '1') return undefined;
  const { aws, s } = getCtx();
  const u = (await loadConfig(aws, s)).upstreams[0] as Record<string, unknown> | undefined;
  // No upstream configured: nothing can fail over, so match nothing.
  return u ? String(u.name ?? u.provider ?? '') : '\u0000';
}

export const logRoutes: Route[] = [
  route('GET', '/logs/events', async () => ok(EVENTS)),
  route('GET', '/logs/recent', async (req) => {
    const { aws, s } = getCtx();
    const ev = await recentEvents(aws, s.logGroup, Number(q1(req.query, 'minutes') ?? 60), Number(q1(req.query, 'limit') ?? 100));
    return ok(withoutPerson(req, ev).map((e) => ({ ...e, explain: explain(e) })));
  }),
  route('GET', '/logs/counts', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ispresent(evt) | stats count() as n by evt | sort n desc`, from, to);
    return ok(rows.map((r) => ({ evt: r.evt, n: +r.n })));
  }),
  route('GET', '/logs/query', async (req) => {
    // Viewers see what happened, not who: no person on the lines, no search by person.
    if (q1(req.query, 'user') && !isAdmin(req)) return adminOnly();
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const f = buildFilter(req.query, await failoverPrimary(req.query));
    const limit = Math.min(Number(q1(req.query, 'limit') ?? 2000), 10_000);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${f.join(' and ')} | sort @timestamp desc | limit ${limit}`, from, to, { limit });
    return ok({ total: rows.length, truncated: rows.length >= limit, events: withoutPerson(req, rows.map(toEvent)).map((e) => ({ ...e, explain: explain(e) })) });
  }),
  // Facet counts for the same filter as /logs/query. Audit events carry no level field; `level` is derived (WARN_EXPR).
  route('GET', '/logs/facets', async (req) => {
    if (q1(req.query, 'user') && !isAdmin(req)) return adminOnly();
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const f = buildFilter(req.query, await failoverPrimary(req.query));
    // Live Insights returned 0 for sum(WARN_EXPR) while `filter WARN_EXPR` matched 12 events (sum() of plain
    // `in` / `or` expressions does work; the culprit inside WARN_EXPR wasn't isolated). So the warn count is its
    // own filtered query, which is what /logs/query?level=warn uses too.
    const [rows, lv] = await Promise.all([
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${f.join(' and ')} | stats count() as n by evt, status, model, upstream`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${[...f, WARN_EXPR].join(' and ')} | stats count() as n`, from, to),
    ]);
    const warn = +(lv[0]?.n ?? 0), all = rows.reduce((a, r) => a + (+r.n || 0), 0);
    // Top client IPs: the only identity on requests without a session (auth.denied, access.denied).
    const ips = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${[...f, 'ispresent(client_ip)'].join(' and ')} | stats count() as n by client_ip | sort n desc | limit 10`, from, to);
    const level = [{ v: 'info', n: Math.max(0, all - warn) }, { v: 'warn', n: warn }].filter((x) => x.n > 0);
    const facet = (key: string) => {
      const m = new Map<string, number>();
      for (const r of rows) { const v = r[key]; if (v === undefined || v === '' || v === 'null') continue; m.set(v, (m.get(v) ?? 0) + +r.n); }
      return [...m.entries()].map(([v, n]) => ({ v, n })).sort((a, b) => b.n - a.n).slice(0, 25);
    };
    return ok({ level, evt: facet('evt'), status: facet('status'), model: facet('model'), upstream: facet('upstream'), ip: ips.filter((r) => r.client_ip).map((r) => ({ v: r.client_ip, n: +r.n })) });
  }),
  route('GET', '/logs/histogram', async (req) => {
    if (q1(req.query, 'user') && !isAdmin(req)) return adminOnly();
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query); const bin = binFor(from, to);
    const f = buildFilter(req.query, await failoverPrimary(req.query));
    // n = all events in the bin; warn = the derived warn level (a separate filtered query, see /logs/facets).
    const [rows, warnRows] = await Promise.all([
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${f.join(' and ')} | stats count() as n by bin(${bin}) as t | sort t asc`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${[...f, WARN_EXPR].join(' and ')} | stats count() as n by bin(${bin}) as t | sort t asc`, from, to),
    ]);
    const warnBy = new Map(warnRows.map((r) => [r.t, +r.n]));
    return ok({ bin, series: rows.map((r) => ({ t: r.t, n: +r.n, warn: warnBy.get(r.t) ?? 0 })) });
  }),
  route('GET', '/logs/related/:requestId', async (req, p) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter request_id = ${qstr(p.requestId)} | sort @timestamp asc`, from, to);
    return ok(withoutPerson(req, rows.map(toEvent)));
  }),
];
