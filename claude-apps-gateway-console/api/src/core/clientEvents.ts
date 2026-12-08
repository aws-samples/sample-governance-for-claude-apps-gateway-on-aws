// Client events: Claude Code's per-request OpenTelemetry events (and Claude Desktop's own)
// that the gateway relays to its collector when telemetry.forward_to sets logs: true. The collector writes them to
// one CloudWatch log group, as JSON:
//   { resource: { attributes: { service.name, service.version, user.email, user.id, … } }, scope: { name },
//     body: "claude_code.api_request", attributes: { event.name, session.id, app.entrypoint, request_id, … } }
// (shape checked 2026-12-01 with a real Claude Code 2.1.277 run through CloudWatch's OTLP logs endpoint).
//
// Every read here is a Logs Insights `stats` over one person's events or over everyone's, never a raw scan into the
// API: answers stay a few dozen rows whether a range has hundreds of events or millions. The group has field indexes
// on the identity and event fields, so a person's filter skips everyone else's events.
import type { Aws } from './aws.js';
import { insights, qstr, type Row } from './logs.js';
import { TTL } from './cache.js';

export const CLAUDE_CODE_SCOPE = 'com.anthropic.claude_code.events';
/** The gateway's request IDs (and Claude Code's request_id values) are UUIDs or req_… IDs: anything else never reaches a query. */
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const n = (v: string | undefined): number | null => (v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const iso = (v: string | undefined): string | null => (v ? new Date(`${v.replace(' ', 'T')}Z`).toISOString() : null);

/** A missing group: the gateway stack predates the client-events pipeline. */
export const isMissingGroup = (e: unknown) => /ResourceNotFound|does not exist/i.test(`${(e as Error)?.name} ${(e as Error)?.message}`);

/** The person filter: Claude Code stamps the gateway sign-in's email and subject; Desktop and Cowork stamp the email
 *  and enduser.sub (their user.id is anonymous). */
export function personFilter(p: { email: string | null; sub: string }): string {
  const parts = [`attributes.user.id = ${qstr(p.sub)}`, `resource.attributes.user.id = ${qstr(p.sub)}`, `resource.attributes.enduser.sub = ${qstr(p.sub)}`];
  if (p.email) parts.push(`resource.attributes.user.email = ${qstr(p.email)}`, `attributes.user.email = ${qstr(p.email)}`);
  return `(${parts.join(' or ')})`;
}
const isCode = `scope.name = "${CLAUDE_CODE_SCOPE}"`;

/* ---------- the last 24 hours, for Platform › Insights ---------- */
/** withClient: model requests (api_request) that name their client. */
export interface Arriving { total: number; byEvent: Record<string, number>; people: number; last: string | null; withClient: number; withRepo: number; desktop: number }
export async function arriving(aws: Aws, group: string, now = Date.now()): Promise<Arriving> {
  const to = new Date(Math.ceil(now / 60_000) * 60_000), from = new Date(to.getTime() - 24 * 3600e3 + 60_000);
  const q = 'stats count() as total, count_distinct(coalesce(resource.attributes.user.email, attributes.user.email)) as people, max(@timestamp) as last,'
    + ' sum(attributes.event.name = "api_request") as api_request, sum(attributes.event.name = "api_error") as api_error, sum(attributes.event.name = "tool_result") as tool_result,'
    + ' sum(attributes.event.name = "tool_decision") as tool_decision, sum(attributes.event.name = "user_prompt") as user_prompt,'
    + ` sum(attributes.event.name = "api_request" and ispresent(attributes.app.entrypoint)) as withClient, sum(ispresent(attributes.vcs.repository.name)) as withRepo, sum(scope.name != "${CLAUDE_CODE_SCOPE}") as desktop`;
  const [r] = await insights(aws, group, q, from, to, { ttl: TTL.medium });
  const byEvent: Record<string, number> = {};
  for (const k of ['api_request', 'api_error', 'tool_result', 'tool_decision', 'user_prompt']) byEvent[k] = n(r?.[k]) ?? 0;
  return { total: n(r?.total) ?? 0, byEvent, people: n(r?.people) ?? 0, last: iso(r?.last), withClient: n(r?.withClient) ?? 0, withRepo: n(r?.withRepo) ?? 0, desktop: n(r?.desktop) ?? 0 };
}

/* ---------- each of a page of requests: client, version, session, time to first token ---------- */
export interface RequestClient { entrypoint: string | null; version: string | null; sessionId: string | null; source: string | null; ttftMs: number | null; promptId: string | null }
/** The api_request events of these gateway request IDs (Claude Code reads the ID from the gateway's request-id header). */
export async function clientsOfRequests(aws: Aws, group: string, ids: string[], from: Date, to: Date): Promise<Map<string, RequestClient>> {
  const ok = [...new Set(ids.filter((x) => ID_RE.test(x)))];
  if (!ok.length) return new Map();
  const q = 'fields attributes.request_id, attributes.app.entrypoint, attributes.app.version, attributes.session.id, attributes.query_source, attributes.ttft_ms, attributes.prompt.id'
    + ` | filter attributes.event.name = "api_request" and attributes.request_id in [${ok.map((x) => `"${x}"`).join(',')}] | limit ${ok.length}`;
  const rows = await insights(aws, group, q, from, to, { limit: ok.length, ttl: TTL.medium });
  return new Map(rows.map((r) => [r['attributes.request_id'], {
    entrypoint: r['attributes.app.entrypoint'] || null, version: r['attributes.app.version'] || null, sessionId: r['attributes.session.id'] || null,
    source: r['attributes.query_source'] || null, ttftMs: n(r['attributes.ttft_ms']), promptId: r['attributes.prompt.id'] || null,
  }]));
}

/* ---------- one person's sessions, newest first, a page at a time ---------- */
export interface SessionRow {
  sessionId: string; start: string | null; end: string | null; entrypoint: string | null; version: string | null;
  prompts: number; requests: number; errors: number; tools: number; toolFailures: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number;
  /** Claude Code's own list-price estimate. */
  costUsd: number; models: string[]; ttftP50: number | null;
}
export const SESSIONS_PAGE = 25;
export function sessionsQuery(person: string, limit: number, beforeMs: number | null): string {
  return `filter ${person} and ${isCode} and ispresent(attributes.session.id)`
    + ' | stats min(@timestamp) as start, max(@timestamp) as end, latest(attributes.app.entrypoint) as entrypoint, latest(attributes.app.version) as version,'
    + ' sum(attributes.event.name = "user_prompt") as prompts, sum(attributes.event.name = "api_request") as requests, sum(attributes.event.name = "api_error") as errors,'
    + ' sum(attributes.event.name = "tool_result") as tools, sum(attributes.event.name = "tool_result" and attributes.success = "false") as toolFailures,'
    + ' sum(attributes.input_tokens) as inputTokens, sum(attributes.output_tokens) as outputTokens, sum(attributes.cache_read_tokens) as cacheReadTokens,'
    + ' sum(attributes.cache_creation_tokens) as cacheCreationTokens, sum(attributes.cost_usd) as costUsd, pct(attributes.ttft_ms, 50) as ttftP50 by attributes.session.id'
    + (beforeMs != null ? ` | filter toMillis(end) < ${Math.floor(beforeMs)}` : '')
    + ` | sort end desc | limit ${limit + 1}`;
}
/** The models each of these sessions used (a second, small query: stats can't collect a list). */
const modelsQuery = (person: string, ids: string[]) => `filter ${person} and attributes.event.name = "api_request" and attributes.session.id in [${ids.map((x) => `"${x}"`).join(',')}]`
  + ' | stats count() as n by attributes.session.id, attributes.model | limit 500';
export async function personSessions(aws: Aws, group: string, p: { email: string | null; sub: string }, from: Date, to: Date, before: number | null, limit = SESSIONS_PAGE): Promise<{ sessions: SessionRow[]; next: string | null }> {
  const person = personFilter(p);
  const rows = await insights(aws, group, sessionsQuery(person, limit, before), from, to, { limit: limit + 1 });
  const page = rows.slice(0, limit);
  const ids = page.map((r) => r['attributes.session.id']).filter((x) => ID_RE.test(x ?? ''));
  const models = new Map<string, string[]>();
  if (ids.length) for (const r of await insights(aws, group, modelsQuery(person, ids), from, to, { limit: 500 })) {
    const k = r['attributes.session.id']; (models.get(k) ?? models.set(k, []).get(k)!).push(r['attributes.model']);
  }
  const sessions = page.map((r): SessionRow => ({
    sessionId: r['attributes.session.id'], start: iso(r.start), end: iso(r.end), entrypoint: r.entrypoint || null, version: r.version || null,
    prompts: n(r.prompts) ?? 0, requests: n(r.requests) ?? 0, errors: n(r.errors) ?? 0, tools: n(r.tools) ?? 0, toolFailures: n(r.toolFailures) ?? 0,
    inputTokens: n(r.inputTokens) ?? 0, outputTokens: n(r.outputTokens) ?? 0, cacheReadTokens: n(r.cacheReadTokens) ?? 0, cacheCreationTokens: n(r.cacheCreationTokens) ?? 0,
    costUsd: n(r.costUsd) ?? 0, models: (models.get(r['attributes.session.id']) ?? []).filter(Boolean).sort(), ttftP50: n(r.ttftP50),
  }));
  const last = page.at(-1);
  return { sessions, next: rows.length > limit && last?.end ? String(Date.parse(iso(last.end)!)) : null };
}

/* ---------- what a person (or everyone) did: tools, clients, speed, errors ---------- */
export interface ToolRow { tool: string; uses: number; failures: number; p50Ms: number | null; p95Ms: number | null; rejected: number }
export interface ClientRow { entrypoint: string | null; version: string | null; requests: number; people: number; ttftP50: number | null; ttftP95: number | null; durationP50: number | null }
export interface ErrorRow { error: string; status: string | null; count: number; people: number }
export interface ActivitySummary { tools: ToolRow[]; clients: ClientRow[]; errors: ErrorRow[]; requests: number; withClient: number }
export const TOP = 50;
export async function activitySummary(aws: Aws, group: string, from: Date, to: Date, p?: { email: string | null; sub: string }): Promise<ActivitySummary> {
  const who = p ? `${personFilter(p)} and ` : '';
  const people = 'count_distinct(coalesce(resource.attributes.user.email, attributes.user.email)) as people';
  const [tools, decisions, clients, errors] = await Promise.all([
    insights(aws, group, `filter ${who}attributes.event.name = "tool_result" | stats count() as uses, sum(attributes.success = "false") as failures, pct(attributes.duration_ms, 50) as p50, pct(attributes.duration_ms, 95) as p95 by attributes.tool_name | sort uses desc | limit ${TOP}`, from, to),
    insights(aws, group, `filter ${who}attributes.event.name = "tool_decision" and attributes.decision = "reject" | stats count() as rejected by attributes.tool_name | limit ${TOP}`, from, to),
    insights(aws, group, `filter ${who}attributes.event.name = "api_request" | stats count() as requests, ${people}, pct(attributes.ttft_ms, 50) as t50, pct(attributes.ttft_ms, 95) as t95, pct(attributes.duration_ms, 50) as d50 by attributes.app.entrypoint, attributes.app.version | sort requests desc | limit ${TOP}`, from, to),
    insights(aws, group, `filter ${who}attributes.event.name = "api_error" | stats count() as n, ${people} by attributes.error, attributes.status_code | sort n desc | limit 20`, from, to),
  ]);
  const rejected = new Map(decisions.map((r) => [r['attributes.tool_name'], n(r.rejected) ?? 0]));
  const clientRows = clients.map((r: Row): ClientRow => ({ entrypoint: r['attributes.app.entrypoint'] || null, version: r['attributes.app.version'] || null, requests: n(r.requests) ?? 0, people: n(r.people) ?? 0, ttftP50: n(r.t50), ttftP95: n(r.t95), durationP50: n(r.d50) }));
  return {
    tools: tools.map((r) => ({ tool: r['attributes.tool_name'] || '(unnamed)', uses: n(r.uses) ?? 0, failures: n(r.failures) ?? 0, p50Ms: n(r.p50), p95Ms: n(r.p95), rejected: rejected.get(r['attributes.tool_name']) ?? 0 })),
    clients: clientRows,
    errors: errors.map((r) => ({ error: r['attributes.error'] || '(no message)', status: r['attributes.status_code'] || null, count: n(r.n) ?? 0, people: n(r.people) ?? 0 })),
    requests: clientRows.reduce((a, c) => a + c.requests, 0),
    withClient: clientRows.filter((c) => c.entrypoint).reduce((a, c) => a + c.requests, 0),
  };
}
