// One person's model requests, newest first, a page at a time, with the tokens of each.
//
// Every request a client sends through the gateway (Claude Code, Claude Desktop, Cowork, the Agent SDK, any API client)
// leaves an audit line `evt: "inference"` with who sent it, the model, status and duration (`ms`). For a Bedrock
// upstream the line also carries `upstream_request_id`: Bedrock's own request ID, which is the `requestId` of that
// call's model invocation log record (checked live 2026-12-01, packaging/verify/activity_check.py). The record has the
// token counts, input, output, cache read and cache write, and no prompt or response text: the stack turns every data
// delivery off. So the page is two Logs Insights queries: this person's lines, then the records of those IDs.
import type { Aws } from './aws.js';
import { insights, qstr, type Row } from './logs.js';
import { GetModelInvocationLoggingConfigurationCommand } from '@aws-sdk/client-bedrock';
import { cached, TTL } from './cache.js';
import { describeConfig, isOurs } from '../invocation-logging.js';
import { awsPrice, inferenceProfiles } from './catalog.js';
import { clientsOfRequests, isMissingGroup, type RequestClient } from './clientEvents.js';
import type { NormalizedConfig } from '../shared/types.js';

/** What the gateway accepts as an upstream request ID (2.1.319): anything else was never sent to a query. */
export const UPSTREAM_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const PAGE_DEFAULT = 50, PAGE_MAX = 100;
/** Bedrock delivers a record about 5 minutes after the call (5 min in the 2026-12-01 check); until 15 minutes the
 *  record is "on its way", after that there is none. */
export const PENDING_MS = 15 * 60_000;
/** The gateway lets a response run 10 minutes; the record is stamped when the call started. */
const RECORD_BEFORE_MS = 11 * 60_000, RECORD_AFTER_MS = 2 * 60_000;

export interface RequestTokens { input: number; output: number; cacheRead: number; cacheWrite: number }
/** ok: from the record. pending: the record isn't delivered yet. none: no record (refused before it reached Bedrock,
 *  another upstream, or invocation logging was off then). off: this Admin Center doesn't read invocation logs. */
export type TokensState = 'ok' | 'pending' | 'none' | 'off';
export interface PersonRequest {
  ts: string; requestId: string | null; upstreamRequestId: string | null;
  model: string | null; upstream: string | null; path: string | null; status: number | null; ms: number | null;
  tokens: RequestTokens | null; tokensState: TokensState;
  /** The Bedrock inference profile (or model) that served it, and the Region it ran in. */
  profile: string | null; inferenceRegion: string | null; stream: boolean | null;
  /** Output tokens a second over the whole request (its duration includes the wait for the first token). */
  outputPerSecond: number | null;
  /** List-price estimate in USD; null without tokens or rates. */
  costUsd: number | null;
  /** From the client's own api_request event (client events on): app, version, session,
   *  time to first token. Null: no event (events off, a client that sends none, or not arrived yet). */
  client: RequestClient | null;
}
/** $ per million tokens. cacheRead is null when no source gives it: it isn't one multiple of input for every model
 *  (0.1 × for most, 0.05 × for Opus 5.5 and Sonnet 5.5, 0.025 × for some others; Anthropic's prompt caching pricing). */
export interface RateSource { input: number; output: number; cacheRead: number | null; cacheWrite: number; source: 'override' | 'aws_price_list' }
export interface PersonRequestsPage {
  requests: PersonRequest[];
  /** Pass as `before` for the next (older) page; null on the last one. */
  next: string | null;
  tokens: { on: boolean; note?: string };
  /** Client events: on (read), off (the group doesn't exist yet), or failed. */
  clientEvents: 'on' | 'off' | 'failed';
}

const num = (v: string | undefined): number | null => (v === undefined || v === '' || v === 'null' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const tsOf = (r: Row) => r.ts || new Date(`${(r['@timestamp'] ?? '').replace(' ', 'T')}Z`).toISOString();
/** `arn:aws:bedrock:us-east-1:1234:inference-profile/us.anthropic.claude-…` → `us.anthropic.claude-…`. */
export const profileOf = (modelId: string | undefined): string | null => {
  if (!modelId) return null;
  const m = /:(?:inference-profile|foundation-model|application-inference-profile)\/(.+)$/.exec(modelId);
  return m ? m[1] : modelId;
};

/** This person's inference lines, newest first: `limit + 1` so the page knows whether there is an older one. */
export function linesQuery(sub: string, limit: number, beforeMs: number | null): string {
  return 'fields @timestamp, ts, request_id, upstream_request_id, model, upstream, path, status, ms'
    + ` | filter sub = ${qstr(sub)} and evt = "inference"`
    + (beforeMs != null ? ` and toMillis(@timestamp) < ${Math.floor(beforeMs)}` : '')
    + ` | sort @timestamp desc | limit ${limit + 1}`;
}
/** The invocation records of these Bedrock request IDs (already checked against UPSTREAM_ID_RE). */
export function recordsQuery(ids: string[]): string {
  return 'fields requestId, operation, modelId, inferenceRegion, input.inputTokenCount, input.cacheReadInputTokenCount,'
    + ' input.cacheWriteInputTokenCount, output.outputTokenCount'
    + ` | filter requestId in [${ids.map((x) => `"${x}"`).join(',')}] | limit ${ids.length}`;
}

/**
 * Rates for one (upstream, served model), $ per million tokens: the gateway.yaml `pricing.overrides` row when there is
 * one (what the gateway's spend meter uses), else the AWS Price List for that profile in the upstream's Region.
 * Cache writes without an override are priced at the 5-minute rate, 1.25 × input for every model, which is what Claude
 * Code writes by default (the Price List row the console reads is the 1-hour rate, 2 × input, and the record doesn't say
 * which). A cache read rate is never guessed (see RateSource).
 */
export async function ratesFor(cfg: NormalizedConfig, defaultRegion: string, upstream: string | null, profile: string | null, model: string | null): Promise<RateSource | null> {
  if (!profile && !model) return null;
  const same = (a: unknown, b: string | null) => !!b && String(a ?? '').toLowerCase() === b.toLowerCase();
  const rows = Array.isArray(cfg.pricing?.overrides) ? (cfg.pricing!.overrides as Array<Record<string, unknown>>) : [];
  const row = rows.find((r) => (!upstream || r.upstream === upstream) && (same(r.model, profile) || same(r.model, model)));
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (row && n(row.input) != null && n(row.output) != null) {
    const input = n(row.input)!;
    return { input, output: n(row.output)!, cacheRead: n(row.cache_read), cacheWrite: n(row.cache_write) ?? input * 1.25, source: 'override' };
  }
  const u = cfg.upstreams.find((x) => String(x.name ?? x.provider ?? '') === upstream) ?? (upstream ? null : cfg.upstreams[0]);
  if (!u || String(u.provider ?? '') !== 'bedrock' || !profile) return null;
  const region = u.region == null ? defaultRegion : String(u.region);
  // The same lookup as the Models page (routes/models.ts priceFor): the profile's name picks the Price List service.
  const name = (await inferenceProfiles().catch(() => [])).find((x) => x.id === profile)?.name ?? null;
  const p = await awsPrice(profile, region, name);
  if (p.status === 'unreachable' || p.rates.input == null || p.rates.output == null) return null;
  return { input: p.rates.input, output: p.rates.output, cacheRead: p.rates.cache_read ?? null, cacheWrite: p.rates.input * 1.25, source: 'aws_price_list' };
}
/** USD, or null when the request read the cache and no cache read rate is known. */
export const costOf = (t: RequestTokens, r: RateSource): number | null => {
  if (t.cacheRead > 0 && r.cacheRead == null) return null;
  return Math.round(((t.input * r.input + t.output * r.output + t.cacheRead * (r.cacheRead ?? 0) + t.cacheWrite * r.cacheWrite) / 1e6) * 1e6) / 1e6;
};

/** Where Bedrock model invocation logging goes in this account and Region now: ours (the
 *  Admin Center's log group), someone else's configuration (kept by the deploy, never replaced), off, or unknown (the
 *  read failed: tokens are looked up as usual). */
export type LoggingNow = { state: 'ours' } | { state: 'other'; to: string } | { state: 'off' } | { state: 'unknown' };
export async function loggingNow(aws: Aws, group: string): Promise<LoggingNow> {
  try {
    const c = (await cached('bedrock:invocation-logging', TTL.long, () => aws.bedrock.send(new GetModelInvocationLoggingConfigurationCommand({})))).loggingConfig;
    if (!c) return { state: 'off' };
    return isOurs(c, [group]) ? { state: 'ours' } : { state: 'other', to: describeConfig(c) };
  } catch { return { state: 'unknown' }; }
}
export interface PageInput { aws: Aws; logGroup: string; invocationLogGroup?: string; clientEventsLogGroup?: string; region: string; cfg: NormalizedConfig; sub: string; from: Date; to: Date; before: number | null; limit: number; now?: number; logging?: LoggingNow }
export async function personRequests(i: PageInput): Promise<PersonRequestsPage> {
  const now = i.now ?? Date.now();
  // Read alongside the lines (cached 10 minutes): records stay readable whatever it says, it only explains missing ones.
  const loggingP = i.invocationLogGroup ? (i.logging ? Promise.resolve(i.logging) : loggingNow(i.aws, i.invocationLogGroup)) : Promise.resolve(undefined);
  const to = i.before != null ? new Date(Math.min(i.to.getTime(), i.before + 1000)) : i.to;
  if (to.getTime() <= i.from.getTime()) return { requests: [], next: null, tokens: tokensNote(i, null, await loggingP), clientEvents: i.clientEventsLogGroup ? 'on' : 'off' };
  const lines = await insights(i.aws, i.logGroup, linesQuery(i.sub, i.limit, i.before), i.from, to, { limit: i.limit + 1 });
  const more = lines.length > i.limit;
  const page = lines.slice(0, i.limit);
  const ids = [...new Set(page.map((r) => r.upstream_request_id).filter((x): x is string => !!x && UPSTREAM_ID_RE.test(x)))];
  let records = new Map<string, Row>();
  let recordsFailed: string | null = null;
  if (i.invocationLogGroup && ids.length) {
    const times = page.map((r) => Date.parse(tsOf(r))).filter(Number.isFinite);
    const rFrom = new Date(Math.min(...times) - RECORD_BEFORE_MS), rTo = new Date(Math.min(now, Math.max(...times) + RECORD_AFTER_MS));
    // A page whose newest line is still waiting for its record is read again soon; an older page can be kept longer.
    const fresh = Math.max(...times) > now - PENDING_MS;
    try {
      const rows = await insights(i.aws, i.invocationLogGroup, recordsQuery(ids), rFrom, rTo, { limit: ids.length, ttl: fresh ? TTL.short : TTL.long });
      records = new Map(rows.map((r) => [r.requestId, r]));
    } catch (e) { recordsFailed = (e as Error).message; }
  }
  // Each request's client, from its api_request event (exported within seconds of the response).
  let clients = new Map<string, RequestClient>();
  let clientEvents: PersonRequestsPage['clientEvents'] = i.clientEventsLogGroup ? 'on' : 'off';
  const rids = page.map((r) => r.request_id).filter(Boolean);
  if (i.clientEventsLogGroup && rids.length) {
    const times = page.map((r) => Date.parse(tsOf(r))).filter(Number.isFinite);
    try { clients = await clientsOfRequests(i.aws, i.clientEventsLogGroup, rids, new Date(Math.min(...times) - 60_000), new Date(Math.min(now, Math.max(...times) + 15 * 60_000))); }
    catch (e) { clientEvents = isMissingGroup(e) ? 'off' : 'failed'; }
  }
  const logging = await loggingP;
  const notLogging = logging?.state === 'other' || logging?.state === 'off';
  const rates = new Map<string, Promise<RateSource | null>>();
  const rateOf = (upstream: string | null, profile: string | null, model: string | null) => {
    const k = `${upstream}|${profile}|${model}`;
    if (!rates.has(k)) rates.set(k, ratesFor(i.cfg, i.region, upstream, profile, model).catch(() => null));
    return rates.get(k)!;
  };
  const requests = await Promise.all(page.map(async (r): Promise<PersonRequest> => {
    const ts = tsOf(r);
    const upstreamRequestId = r.upstream_request_id || null;
    const rec = upstreamRequestId ? records.get(upstreamRequestId) : undefined;
    const ms = num(r.ms);
    const base = { ts, requestId: r.request_id || null, upstreamRequestId, model: r.model && r.model !== 'null' ? r.model : null,
      upstream: r.upstream && r.upstream !== 'null' ? r.upstream : null, path: r.path || null, status: num(r.status), ms };
    if (!rec) {
      const state: TokensState = !i.invocationLogGroup || recordsFailed || notLogging ? 'off'
        : upstreamRequestId && Date.parse(ts) > now - PENDING_MS ? 'pending' : 'none';
      return { ...base, tokens: null, tokensState: state, profile: null, inferenceRegion: null, stream: null, outputPerSecond: null, costUsd: null, client: (base.requestId && clients.get(base.requestId)) || null };
    }
    const tokens: RequestTokens = { input: num(rec['input.inputTokenCount']) ?? 0, output: num(rec['output.outputTokenCount']) ?? 0,
      cacheRead: num(rec['input.cacheReadInputTokenCount']) ?? 0, cacheWrite: num(rec['input.cacheWriteInputTokenCount']) ?? 0 };
    const profile = profileOf(rec.modelId);
    const rate = await rateOf(base.upstream, profile, base.model);
    return {
      ...base, tokens, tokensState: 'ok', profile, inferenceRegion: rec.inferenceRegion || null,
      stream: rec.operation ? /Stream/i.test(rec.operation) : null,
      outputPerSecond: ms && ms > 0 && tokens.output > 0 ? Math.round((tokens.output / (ms / 1000)) * 10) / 10 : null,
      costUsd: rate ? costOf(tokens, rate) : null,
      client: (base.requestId && clients.get(base.requestId)) || null,
    };
  }));
  const last = page.at(-1);
  return { requests, next: more && last ? String(Date.parse(tsOf(last))) : null, tokens: tokensNote(i, recordsFailed, logging), clientEvents };
}

/** Why tokens may be missing, in words for the page. */
function tokensNote(i: Pick<PageInput, 'invocationLogGroup' | 'cfg' | 'region'>, failed: string | null = null, logging?: LoggingNow): PersonRequestsPage['tokens'] {
  if (!i.invocationLogGroup) return { on: false, note: 'Tokens for each request need Bedrock model invocation logs. This Admin Center was deployed with CONSOLE_INVOCATION_LOGS=false; deploy it without that setting to turn them on.' };
  if (failed) return { on: true, note: `Couldn't read the Bedrock invocation logs: ${failed}` };
  if (logging?.state === 'other') return { on: false, note: `Bedrock model invocation logging in ${i.region} already went to ${logging.to} when the Admin Center was deployed, so it was left as it is and the Admin Center doesn't read it. Tokens show here once that configuration is turned off and the Admin Center is deployed again.` };
  if (logging?.state === 'off') return { on: false, note: `Bedrock model invocation logging is off in ${i.region}: requests made while it is off have no tokens. Deploy the Admin Center again to turn it back on.` };
  const elsewhere = [...new Set(i.cfg.upstreams.filter((u) => String(u.provider ?? '') === 'bedrock' && u.region != null && String(u.region) !== i.region).map((u) => String(u.region)))];
  if (elsewhere.length) return { on: true, note: `Invocation logging is on in ${i.region} only; calls the gateway sends to Bedrock in ${elsewhere.join(', ')} have no tokens here.` };
  return { on: true };
}
