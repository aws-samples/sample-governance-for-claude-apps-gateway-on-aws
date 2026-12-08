// CloudWatch Logs Insights helper for the gateway's audit stream (one JSON object per line).
import { StartQueryCommand, GetQueryResultsCommand, FilterLogEventsCommand, type ResultField } from '@aws-sdk/client-cloudwatch-logs';
import type { Aws } from './aws.js';
import { cached, TTL } from './cache.js';
import { markPending, recordQuery } from './ctx.js';
import { findQuery, forgetQuery, saveQuery } from './query-registry.js';
import type { AuditEvent } from '../shared/types.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Row = Record<string, string>;

function rowsOf(results: ResultField[][] | undefined): Row[] {
  return (results ?? []).map((fields) => Object.fromEntries(fields.filter((f) => f.field && f.field !== '@ptr').map((f) => [f.field!, f.value ?? ''])));
}

/** "30 days", "24 hours": how a range reads in a message. */
export const rangeWords = (from: Date, to: Date) => { const h = Math.round((to.getTime() - from.getTime()) / 3600e3); return h >= 48 ? `${Math.round(h / 24)} days` : `${h} hours`; };
/** A query still running at its deadline. The page can say so (and suggest a shorter range) instead of "unavailable". */
export class InsightsTimeout extends Error {
  constructor(public seconds: number, public range: string) { super(`The audit-log query over ${range} was still running after ${seconds} s. Try a shorter range.`); this.name = 'InsightsTimeout'; }
}
/**
 * A long query still running when the request had to answer. It keeps running in CloudWatch and is recorded
 * (core/query-registry.ts); the router answers 202 and the page asks again, which picks up the same query.
 */
export class InsightsPending extends Error {
  constructor(public startedAt: number, public range: string) {
    super(`Still reading ${range} of audit logs (started ${Math.max(0, Math.round((Date.now() - startedAt) / 1000))} s ago). This fills in when it's done.`);
    this.name = 'InsightsPending';
  }
}
/** Windows at least this long can take longer than a request may (30 days: ~28 s at 5,000 people in the scale test,
 *  7 days: ~9 s), so they're recorded and answered across requests instead of timing out. */
export const LONG_WINDOW_MS = 24 * 3600e3;
/** How long one request waits for a long query before answering "still running" (the API has 29 s in all). */
export const PENDING_WAIT_MS = 20_000;
/** A long query started this recently answers the next request for the same view (its results are as of its start). */
export const REUSE_MS = 5 * 60_000;
/** `to` this close to now is a rolling "last N days" view, keyed on its length instead of its exact bounds. */
const ROLLING_MS = 5 * 60_000;
type InsightsOpts = { limit?: number; ttl?: number; deadlineMs?: number; /** a figure the page can do without: don't hold the answer for it */ optional?: boolean };

/** Run a Logs Insights query and wait for completion. Cached per (query, range). Windows under a day wait up to 25 s
 *  (they have to fit the API's 30 s); longer ones see `longQuery`. */
export async function insights(aws: Aws, logGroup: string, query: string, from: Date, to: Date, opts: InsightsOpts = {}): Promise<Row[]> {
  recordQuery({ kind: 'insights', text: query, source: logGroup });
  if (to.getTime() - from.getTime() >= LONG_WINDOW_MS) {
    // A window placed relative to now ("last 30 days", and Overview's "the 30 days before that") is keyed on its length
    // and how far back it ends, in ROLLING_MS steps: its exact bounds move with every request (the page's next ask
    // started the same 30-day query again, never finishing, in the scale test). A fixed past window keeps its bounds.
    const span = to.getTime() - from.getTime(), back = Date.now() - to.getTime();
    const where = back < span + ROLLING_MS ? `rel:${Math.round(span / 60_000)}m@${Math.round(back / ROLLING_MS)}` : `${from.getTime()}:${to.getTime()}`;
    const key = `insights:${logGroup}:${where}:${query}:${opts.limit ?? ''}`;
    try { return await cached(key, opts.ttl ?? TTL.medium, () => longQuery(aws, logGroup, query, from, to, key, opts)); }
    catch (e) {
      // Marked on the request even when a route catches it for an optional section: the answer is then "still
      // running" rather than a page with that section missing (or worse, read as zero).
      if (e instanceof InsightsPending && !opts.optional) markPending({ startedAt: new Date(e.startedAt).toISOString(), what: `${e.range} of audit logs`, range: e.range });
      throw e;
    }
  }
  const key = `insights:${logGroup}:${from.getTime()}:${to.getTime()}:${query}:${opts.limit ?? ''}`;
  const wait = opts.deadlineMs ?? 25_000;
  return cached(key, opts.ttl ?? TTL.medium, async () => {
    const id = (await aws.logs.send(startQuery(logGroup, query, from, to, opts.limit))).queryId!;
    const deadline = Date.now() + wait;
    for (;;) {
      const r = await aws.logs.send(new GetQueryResultsCommand({ queryId: id }));
      if (r.status === 'Complete') return rowsOf(r.results);
      if (r.status === 'Failed' || r.status === 'Cancelled' || r.status === 'Timeout') throw new Error(`Logs Insights query ${r.status}`);
      if (Date.now() > deadline) throw new InsightsTimeout(Math.round(wait / 1000), rangeWords(from, to));
      await sleep(600);
    }
  });
}
const startQuery = (logGroup: string, query: string, from: Date, to: Date, limit?: number) => new StartQueryCommand({
  logGroupName: logGroup, queryString: query, startTime: Math.floor(from.getTime() / 1000), endTime: Math.ceil(to.getTime() / 1000), limit: limit ?? 10_000,
});
/**
 * A long window: reuse the query another request (on any instance) started for this view in the last REUSE_MS, or
 * start one and record it; wait up to PENDING_WAIT_MS, then answer InsightsPending. CloudWatch runs a query for up to
 * an hour, so the page's next ask (a few seconds later) gets its results.
 */
async function longQuery(aws: Aws, logGroup: string, query: string, from: Date, to: Date, key: string, opts: InsightsOpts): Promise<Row[]> {
  let deadline = Date.now() + (opts.deadlineMs ?? PENDING_WAIT_MS);
  const found = await findQuery(key).catch(() => null);
  let entry = found && Date.now() - found.startedAt < REUSE_MS ? found : null;
  // An optional figure already waited for once: just look whether it's done, so the page doesn't wait again.
  if (entry && opts.optional) deadline = Date.now();
  const start = async (replacing: boolean) => {
    const queryId = (await aws.logs.send(startQuery(logGroup, query, from, to, opts.limit))).queryId!;
    const mine = { queryId, startedAt: Date.now(), from: from.getTime(), to: to.getTime() };
    // Not recorded (no bucket permission, S3 down): still answered, just not shared with the next request.
    return saveQuery(key, mine, replacing).catch(() => mine);
  };
  let reused = !!entry;
  if (!entry) entry = await start(!!found);
  for (;;) {
    let r;
    try { r = await aws.logs.send(new GetQueryResultsCommand({ queryId: entry.queryId })); }
    catch (e) {
      // A recorded query CloudWatch no longer knows (its results expired, say): start this view's query afresh, once.
      if (!reused || /Throttl|TooManyRequests|LimitExceeded/i.test((e as Error).name ?? '')) throw e;
      reused = false; deadline = Date.now() + (opts.deadlineMs ?? PENDING_WAIT_MS);
      entry = await start(true);
      continue;
    }
    if (r.status === 'Complete') return rowsOf(r.results);
    if (r.status === 'Failed' || r.status === 'Cancelled' || r.status === 'Timeout') {
      await forgetQuery(key, entry).catch(() => undefined);
      throw new Error(`Logs Insights query ${r.status}`);
    }
    if (Date.now() > deadline) throw new InsightsPending(entry.startedAt, rangeWords(new Date(entry.from), new Date(entry.to)));
    await sleep(600);
  }
}
const failedAt = new Map<string, number>();
/**
 * For a figure a page can do without (who has signed in over 30 days, whether a group policy was served): a short
 * deadline so it can't hold the page up, and null on failure, remembered for `failTtl` so every request in that
 * time doesn't wait for the same slow query again.
 */
export async function insightsOrNull(aws: Aws, logGroup: string, query: string, from: Date, to: Date, opts: { limit?: number; ttl?: number; deadlineMs?: number; failTtl?: number } = {}): Promise<Row[] | null> {
  const key = `${logGroup}:${from.getTime()}:${to.getTime()}:${query}`;
  const at = failedAt.get(key);
  if (at && Date.now() - at < (opts.failTtl ?? 5 * 60_000)) { recordQuery({ kind: 'insights', text: query, source: logGroup }); return null; }
  try { return await insights(aws, logGroup, query, from, to, { ...opts, optional: true }); }
  catch (e) {
    // Still running: null now, and not remembered as a failure, so a later request picks up the finished query.
    if (!(e instanceof InsightsPending)) failedAt.set(key, Date.now());
    return null;
  }
}
/** Test-only. */
export function __clearInsightsFailuresForTests(): void { failedAt.clear(); }

/**
 * A request-supplied value as a Logs Insights string literal. The audit log's values (subs, emails, model ids, event
 * names, request ids, upstream names) never contain a double quote or a backslash, so both are dropped rather than
 * escaped: nothing a caller sends can end the literal and add query text.
 */
export const qstr = (v: string): string => `"${v.replace(/["\\]/g, '')}"`;
/** A Cognito user's `sub`: a UUID. */
export const SUB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Base projection of audit fields. */
export const AUDIT_FIELDS = 'fields @timestamp, ts, evt, request_id, sub, email, path, model, upstream, status, ms, client_ip, reason, result, sha256, policy_index, ttl_hours, upstream_request_id, requested_from';

/**
 * Level for an audit event. The gateway's audit lines carry no level field, so the console derives one:
 * warn = a refusal event, or a response ≥ 400 other than count_tokens (Bedrock answers that 501 for models that can't
 * count tokens: every model on gateway 2.1.274, all but Haiku 4.5 of this catalog on 2.1.309).
 * Everything else is info. The web app mirrors this in `levelOf` (components/EventList.tsx).
 */
export const WARN_EVENTS = ['auth.denied', 'access.denied', 'desktop_bootstrap.denied', 'spend.blocked', 'admin.denied', 'device.deny'];
export const COUNT_TOKENS_PATH = '/v1/messages/count_tokens';
export const WARN_EXPR = `(evt in [${WARN_EVENTS.map((e) => `"${e}"`).join(',')}] or (status >= 400 and path != "${COUNT_TOKENS_PATH}"))`;
export const INFO_EXPR = `(not (evt in [${WARN_EVENTS.map((e) => `"${e}"`).join(',')}]) and (not ispresent(status) or status < 400 or path = "${COUNT_TOKENS_PATH}"))`;

export function toEvent(r: Row): AuditEvent {
  const num = (v?: string) => (v === undefined || v === '' ? undefined : Number(v));
  return {
    ts: r.ts || new Date(r['@timestamp']?.replace(' ', 'T') + 'Z').toISOString(),
    evt: r.evt, request_id: r.request_id || undefined, sub: r.sub || undefined, email: r.email || undefined,
    path: r.path || undefined, model: r.model === '' ? undefined : r.model === 'null' ? null : r.model,
    upstream: r.upstream === '' ? undefined : r.upstream === 'null' ? null : r.upstream,
    status: num(r.status), ms: num(r.ms), client_ip: r.client_ip || undefined, reason: r.reason || undefined,
    result: r.result || undefined, sha256: r.sha256 || undefined, policy_index: num(r.policy_index),
    // gateway 2.1.295+: the upstream's own request id (Bedrock), for an AWS support case
    ...(r.upstream_request_id ? { upstream_request_id: r.upstream_request_id } : {}),
    // gateway 2.1.290+ device.deny: the IP that started the refused sign-in
    ...(r.requested_from ? { requested_from: r.requested_from } : {}),
  };
}

/**
 * Most recent audit events, newest first. Uses Logs Insights (sorted server-side) rather than
 * FilterLogEvents, which returns the OLDEST matches first and pages across streams.
 */
/** The newest audit events in the last `minutes`; with `evts`, only those event types. */
export async function recentEvents(aws: Aws, logGroup: string, minutes: number, limit = 100, evts?: readonly string[]): Promise<AuditEvent[]> {
  const to = new Date(); const from = new Date(to.getTime() - minutes * 60_000);
  // round the window so the Insights cache key is stable for a few seconds
  to.setSeconds(Math.ceil(to.getSeconds() / 10) * 10, 0); from.setSeconds(Math.floor(from.getSeconds() / 10) * 10, 0);
  const filter = evts?.length ? `evt in [${evts.map((e) => JSON.stringify(e)).join(',')}]` : 'ispresent(evt)';
  const rows = await insights(aws, logGroup, `${AUDIT_FIELDS} | filter ${filter} | sort @timestamp desc | limit ${limit}`, from, to, { ttl: TTL.short, limit });
  return rows.map(toEvent);
}

/** Operational (non-audit) lines: "[gateway] <level> ..." */
export async function opsLines(aws: Aws, logGroup: string, minutes: number, level: 'warn' | 'error' | 'all' = 'all', limit = 200) {
  return cached(`ops:${logGroup}:${minutes}:${level}`, TTL.short, async () => {
    const pattern = level === 'all' ? '"[gateway]"' : `"[gateway]" "${level}"`;
    const r = await aws.logs.send(new FilterLogEventsCommand({ logGroupName: logGroup, startTime: Date.now() - minutes * 60_000, filterPattern: pattern, limit }));
    return (r.events ?? []).map((e) => ({ ts: new Date(e.timestamp ?? 0).toISOString(), stream: e.logStreamName ?? '', message: (e.message ?? '').trim() }));
  });
}
