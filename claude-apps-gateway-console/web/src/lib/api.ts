import type { Access } from '@shared/access';
import { keepPreviousData, useQuery, type UseQueryOptions } from '@tanstack/react-query';
import type { ConfigIntegrity, Enforcement, NormalizedConfig, Propagation, PublishMeta, SavedState } from '@shared/types';
import type { Ev } from '@/components/EventList';
import { useRange } from './range';
import { ensureSession, isDeployed, onUnauthorized, parked } from './auth';

export class ApiError extends Error { constructor(public status: number, public body: unknown) { super(`API ${status}`); } }

/**
 * Every request goes through the session first: an idle or expired session signs out (to the sign-in page, which says
 * it timed out) and the request just waits, so the page never shows the 401 as "unavailable".
 */
export async function authedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!(await ensureSession())) return parked<Response>();
  const send = () => {
    const headers = new Headers(init.headers);
    const tok = sessionStorage.getItem('console.idToken');
    if (tok) headers.set('authorization', `Bearer ${tok}`);
    return fetch(input, { ...init, headers });
  };
  const r = await send();
  // Console access removed mid-session (suspended, or view access revoked): reload, so the "No console access" page
  // shows instead of every panel failing.
  if (r.status === 403 && isDeployed() && (await r.clone().json().catch(() => null))?.error === 'forbidden') { location.reload(); return parked<Response>(); }
  if (r.status !== 401 || !sessionStorage.getItem('console.idToken')) return r;
  // Rejected token (e.g. revoked): renew once and retry; otherwise the session is over.
  return (await onUnauthorized()) ? send() : parked<Response>();
}

export async function api<T>(path: string, params?: Record<string, string | number | string[] | undefined>): Promise<T> {
  const u = new URL('/api' + path, window.location.origin);
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === '') continue;
    if (Array.isArray(v)) v.forEach((x) => u.searchParams.append(k, x)); else u.searchParams.set(k, String(v));
  }
  const r = await authedFetch(u.toString());
  const body = await r.json().catch(() => null);
  // 202 "still running" (a 30-day audit-log query): not data. Thrown so React Query asks again (retryRead).
  if (!r.ok || (r.status === 202 && body?.pending)) throw new ApiError(r.status, body);
  return body as T;
}

/** Query helper that keys on the global time range automatically. */
export function useApi<T>(path: string, params?: Record<string, string | number | string[] | undefined>, opts?: Partial<UseQueryOptions<T>> & { ranged?: boolean }) {
  const { range } = useRange();
  const p = opts?.ranged === false ? params : { range, ...params };
  return useQuery<T>({ queryKey: [path, p], queryFn: () => api<T>(path, p), staleTime: 30_000, refetchInterval: opts?.refetchInterval ?? 60_000, ...opts });
}

/* ---------- shared ---------- */
/** Insights / PromQL query the API ran for this response (attached by the router to object bodies only). */
export interface RecordedQuery { kind: 'insights' | 'promql'; text: string; source: string }
export type Period = 'daily' | 'weekly' | 'monthly';
export interface TokenBreakdown { input: number; output: number; cacheRead: number; cacheCreation: number; total: number }
export type ModelUsage = Record<string, { cost: number; input: number; output: number; cacheRead: number; cacheCreation: number }>;
export interface MeterNotes { unknownRateModels: string[]; /** false: the check itself failed, so unknownRateModels is not an all-clear. */ checked?: boolean; defaultTier: { inputPerMtok: number; outputPerMtok: number; cacheWritePerMtok: number; cacheReadPerMtok: number }; note: string }
export interface UnavailableInfo { reason: string; message?: string; hint?: string }


/* ---------- config (F3: propagation map attached to GET /config) ---------- */
export interface ConfigPropagation { bySection: Record<string, Propagation>; legend: Record<Propagation, string> }
export type ConfigResp = NormalizedConfig & { propagation?: ConfigPropagation };

/* ---------- config history ---------- */
export interface ConfigVersionSummary { models: string[]; availableModels: string[]; allowCidrs: string[]; policies: number; admin: boolean; upstreams: string[] }
/** One image built from a saved version (rebuilds and builds on other gateway versions add more). */
export interface VersionImage { tag: string; pushedAt: string | null; gatewayVersion: string | null; pinned: boolean; running: boolean }
/** imageTag: the default image to deploy (newest on the pinned gateway version), null when not built on it. */
export interface ConfigVersion { versionId: string; uploadedAt: string; size: number; isLatest: boolean; sha256: string; hash12: string; imageTag: string | null; runningTag?: string | null; images?: VersionImage[]; builtAt: string | null; taskDefRevisions: Array<{ revision: number; registeredAt: string }>; deployedAt: string | null; running: boolean; saved?: PublishMeta | null; summary: ConfigVersionSummary }
export interface ConfigHistoryResp { source: string | null; entries: ConfigVersion[]; /** The gateway version builds use now. */ pinnedVersion?: string | null }
export interface ConfigVersionText { versionId: string; redacted: true; yaml: string }
export type DiffLine = { t: ' ' | '+' | '-'; l: string; an?: number; bn?: number };
export interface ConfigDiffResp { a: string; b: string; added: number; removed: number; lines: DiffLine[] }
/** The latest saved version against what runs (ahead / match / outside), and whether Import is possible. */
export const useConfigState = () => useApi<SavedState>('/config/state', undefined, { ranged: false, refetchInterval: 120_000 });
export const useConfigHistory = () => useApi<ConfigHistoryResp>('/config/history', undefined, { ranged: false, refetchInterval: 120_000 });
export const useConfigVersion = (versionId: string | null) => useApi<ConfigVersionText>(`/config/history/${versionId ?? ''}`, undefined, { ranged: false, enabled: !!versionId, staleTime: Infinity, refetchInterval: false });
export const useConfigDiff = (a: string | null, b: string | null) => useApi<ConfigDiffResp>('/config/diff', { a: a ?? undefined, b: b ?? undefined }, { ranged: false, enabled: !!a && !!b && a !== b, staleTime: Infinity, refetchInterval: false });

/* ---------- usage (telemetry) ---------- */
/** A person in the lists (Usage, Cost): totals and USD per model. Tokens by type and by model are per person (PersonUsage). */
export interface UsageUser { email: string | null; sub: string | null; cost: number; tokens: { total: number }; byModel: Record<string, { cost: number }>; sessions: number }
/** One person's own usage (their page): tokens by type and by model. */
export interface PersonUsage { email: string | null; sub: string | null; cost: number; tokens: TokenBreakdown; byModel: ModelUsage; sessions: number }
/** Everyone in range: each figure from its own query, never summed from a list that could be cut. */
export interface UsageTotals { cost: number; tokens: number; sessions: number; people: number; byType: Omit<TokenBreakdown, 'total'> }
/** A telemetry query CloudWatch cut at its series maximum (500), so some people are missing (api core/promql.ts). */
export interface TelemetryCapped { queries: number; seriesLimit: number }
export interface UsageByUserResp { users: UsageUser[]; totals: UsageTotals; source: string; note: string; error?: string; queries?: RecordedQuery[]; telemetryCapped?: TelemetryCapped }
export type TimelinePoint = { t: string } & Record<string, number | string>;
export interface UsageTimelineResp { step: number; cost: TimelinePoint[]; tokens: TimelinePoint[]; series: string[]; error?: string; queries?: RecordedQuery[] }
export interface UsageUserResp { usage: PersonUsage | null; step: number; timeline: Array<{ model: string; points: Array<{ t: string; v: number }> }> }
export const useUsageByUser = () => useApi<UsageByUserResp>('/usage/by-user');
/** The top people by one figure, ranked by the API over everyone (Overview's card): a few rows, not the list. */
export interface UsageTopResp { by: 'cost' | 'tokens' | 'sessions'; n: number; total: number; people: number; rows: Array<{ rank: number; sub: string | null; email: string | null; value: number; share: number }>; source: string; error?: string; queries?: RecordedQuery[]; telemetryCapped?: TelemetryCapped }
export const useUsageTimeline = (by: 'model' | 'user') => useApi<UsageTimelineResp>('/usage/timeline', { by });
export const useUsageUser = (sub: string | null) => useApi<UsageUserResp>(`/usage/user/${sub ?? ''}`, undefined, { enabled: !!sub });

/* ---------- usage: client inventory (F1, /usage/clients) ---------- */
export interface UsageClient { service: string | null; version: string | null; claudeCodeVersion: string | null; os: string | null; osVersion: string | null; arch: string | null; sessions: number; /** ISO; slice-end resolution (≈ hour for ≤24h ranges, ≈ day beyond) */ lastSeen: string | null; terminalTypes: string[] }
export interface UsageClientsUser { sub: string | null; email: string | null; clients: UsageClient[]; newestVersions: Record<string, string> }
export interface UsageClientsResp { users: UsageClientsUser[]; /** newest version seen across all users per service (not the latest release) */ newestVersions: Record<string, string>; note?: string; error?: string; queries?: RecordedQuery[]; telemetryCapped?: TelemetryCapped }
export const useUsageClients = () => useApi<UsageClientsResp>('/usage/clients');
/** Numeric per-'.'-segment version compare (non-numeric segments → 0); negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0), pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d; }
  return 0;
}

/* ---------- users (extended) ---------- */
export interface UserActivity { requests: number; errors: number; sessions: number; bootstraps: number; managed: number; lastSeen: string }
import type { OffboardRecord, OffboardSummary } from './offboarding';
export interface UserRow { username: string; sub: string; email: string | null; /** Cognito name (or given + family name); older APIs don't send it. */ name?: string | null; emailVerified: boolean; status: string; enabled: boolean; /** Can they use Claude right now (@shared/access); older APIs don't send it. */ access?: Access; created: string | null; groups: string[]; /** Admin Center role (same rule as the API's access check). */ console?: 'admin' | 'viewer' | null; policyIndex: number | null; activity: UserActivity | null; usage: { cost: number; tokens: number; sessions: number; todayUsd: number | null } | null; spend: { monthToDate: number; cap: number | null; utilization: number | null; source?: string | null; /** The cap that applies is $0. */ blocked?: boolean } | null; /** true: no sign-in on record; null: couldn't check (the 30-day sign-in query timed out), never counted as "never". */ neverSignedIn: boolean | null; /** Set once the console has suspended or removed them (see lib/offboarding). */ offboarding?: OffboardSummary | null }
export interface UsersResp { directory?: { readAt: string; failedGroups: string[] }; telemetryCapped?: TelemetryCapped; users: UserRow[]; orphans: Array<{ sub: string; email: string | null; /** null when the audit log row has no count (the API's +"" is NaN, sent as null) */ requests: number | null; lastSeen: string; former?: { state: string; removedAt: string | null } | null }>; groups: Array<{ name: string; description: string | null; usersInPolicy: number[] }>; groupsClaimConfigured: boolean; groupsClaim?: string | null; groupMatch?: GroupMatch; usageAvailable: boolean; spendAvailable: boolean; queries?: RecordedQuery[] }
/* ---------- per-policy reads ---------- */
export interface PolicyStatusPerson {
  sub: string; email: string | null; enabled: boolean; status: string;
  desktop: { fetches: number; lastFetch: string | null }; code: { fetches: number; lastFetch: string | null };
  denied: number; versions: Array<{ service: string; version: string; behindNewestSeen: boolean }>;
}
export interface PolicyStatusResp {
  policyIndex: number; groupMatch: GroupMatch; membershipKnown: boolean; people: PolicyStatusPerson[];
  totals: { people: number; desktopFetched: number; desktopFetches: number; codeFetched: number; codeFetches: number; behind: number; denied: number };
  deliveryAvailable: boolean; versionsAvailable: boolean; newestVersions: Record<string, string>; note: string;
}
export const usePolicyStatus = (i: number) => useApi<PolicyStatusResp>(`/policies/${i}/status`, undefined, { enabled: Number.isInteger(i) && i >= 0 });
export interface PolicyHistoryEntry { versionId: string; uploadedAt: string; hash12: string; imageTag: string | null; running: boolean; deployedAt: string | null; present: boolean; changed: boolean; added: number; removed: number; lines: DiffLine[]; yaml: string | null }
export interface PolicyHistoryResp { policyIndex: number; source: string | null; entries: PolicyHistoryEntry[]; note: string }
export const usePolicyHistory = (i: number, enabled = true) => useApi<PolicyHistoryResp>(`/policies/${i}/history`, undefined, { ranged: false, enabled, refetchInterval: 120_000 });
export interface PreviewDiffResp { available: boolean; reason?: 'is_base' | 'no_base'; kind?: 'desktop' | 'code'; baseIndex?: number; added?: number; removed?: number; lines: DiffLine[] }
export const usePreviewDiff = (i: number, kind: 'desktop' | 'code', enabled: boolean) => useApi<PreviewDiffResp>(`/policies/${i}/preview-diff`, { kind }, { ranged: false, enabled });

/** How group-policy membership is known: directory = Cognito + cognito:groups; none = Cognito tokens lack the claim; unknown = another IdP/claim. */
export type GroupMatch = 'directory' | 'none' | 'unknown';
export interface UserDetailResp { user: UserRow & { offboarding?: (OffboardSummary & Partial<Pick<OffboardRecord, 'history' | 'spendAtOffboard' | 'consoleRole'>>) | null }; policyIndex: number | null; byModel: Array<{ model: string; requests: number; errors: number; p50: number; p95: number }>; timeline: Ev[]; denied: Ev[]; usage: PersonUsage | null; spend: { rows: EffectiveSpendRow[]; meter: MeterNotes } | { rows: []; unavailable: UnavailableInfo }; /** The caller is a viewer: activity, usage and events were not read. */ activityHidden?: boolean }
export const useUsers = () => useApi<UsersResp>('/users');
export const useUserDetail = (sub: string | null) => useApi<UserDetailResp>(`/users/${sub ?? ''}`, undefined, { enabled: !!sub });
/**
 * One person's model requests, newest first, with the tokens of each from Bedrock's
 * invocation log (GET /users/:sub/requests, admin only; api core/requests.ts).
 * tokensState: ok (from the record) · pending (not delivered yet, ~5 min) · none (no record) · off (not read here).
 */
export type TokensState = 'ok' | 'pending' | 'none' | 'off';
export interface PersonRequest {
  ts: string; requestId: string | null; upstreamRequestId: string | null; model: string | null; upstream: string | null; path: string | null;
  status: number | null; ms: number | null; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null; tokensState: TokensState;
  profile: string | null; inferenceRegion: string | null; stream: boolean | null; outputPerSecond: number | null; costUsd: number | null;
  /** From the client's api_request event (Platform › Insights › Request events): app, version,
   *  session, time to first token. Null: no event for it. */
  client?: { entrypoint: string | null; version: string | null; sessionId: string | null; source: string | null; ttftMs: number | null; promptId: string | null } | null;
}
export interface PersonRequestsResp { requests: PersonRequest[]; /** `before` for the next, older page */ next: string | null; tokens: { on: boolean; note?: string }; clientEvents?: 'on' | 'off' | 'failed' }
/** The newest page refreshes with the page; an older one stays as it was read. */
export const usePersonRequests = (sub: string, before: string | null) =>
  useApi<PersonRequestsResp>(`/users/${encodeURIComponent(sub)}/requests`, before ? { before } : undefined, { refetchInterval: before ? false : 60_000 });

/* ---------- quotas / spend caps ---------- */
export type QuotaReason = 'disabled' | 'no_key' | 'no_cert' | 'network' | 'denied' | 'error';
export interface SpendLimit { id: string; type: 'spend_limit'; scope: { type: 'organization' | 'rbac_group' | 'user'; rbac_group_id?: string; user_id?: string }; amount: string | null; amountUsd: number | null; period: Period; created_at?: string; updated_at?: string }
export interface QuotasResp { writable?: boolean; defaultMonthlyCapUsd?: number | null; settingsUpdatedAt?: string | null; settingsUpdatedBy?: string | null; /** Version a Cap settings save carries (409 when someone saved since). */ settingsVersion?: string; enabled: boolean; available: boolean; reason?: QuotaReason; message?: string; hint?: string; groupLimitMode: 'min' | 'max'; blockedMessage: string | null; failClosed: boolean; retention: Record<string, unknown>; keyIds: { read: string[]; write: string[] }; adminGroups: string[]; pricing: unknown | null; meter?: MeterNotes; limits?: SpendLimit[]; /** The gateway's 1,000-cap read limit was hit: `limits` is the first 1,000. */ truncated?: boolean; summary?: { organization: number; groups: number; users: number }; queries?: RecordedQuery[] }
export interface EffectiveSpendRow { userId: string; email: string | null; name: string | null; groups: string[]; period: Period; spendUsd: number; capUsd: number | null; capSource: { type: string; [k: string]: unknown } | null; spendLimitId: string | null; utilization: number | null; /** $0 cap: every request refused. */ blocked?: boolean; /** @shared/access */ access?: Access; /** Can't sign in (access suspended, suspend_incomplete or signin_off). */ suspended?: boolean }
export type SpendFilter = 'all' | 'capped' | 'near' | 'none' | 'suspended';
export type SpendSort = 'spend_desc' | 'spend_asc' | 'used_desc' | 'used_asc' | 'cap_desc' | 'cap_asc' | 'name_asc' | 'name_desc';
export interface SpendTotals { people: number; spentUsd: number; near: number; highest: { userId: string; email: string | null; name: string | null; utilization: number | null } | null }
/** One page of spend against caps; totals and counts cover everyone for the period (the API's cached full walk). */
export interface EffectiveSpendResp { available: boolean; rows: EffectiveSpendRow[]; hasMore: boolean; meter?: MeterNotes; reason?: QuotaReason | string; message?: string; hint?: string;
  period?: Period; page?: number; limit?: number; pageCount?: number; total?: number; sort?: SpendSort; filter?: SpendFilter; q?: string | null;
  counts?: Record<SpendFilter, number>; totals?: SpendTotals; truncated?: boolean; walkedAt?: string }
export type AuditKind = 'set' | 'changed' | 'removed';
/** Gateway 2.1.274 sends created_at / target_id (and a string id); at / target are kept for older shapes. */
export interface QuotaAuditRow { id: number | string; created_at?: string; at?: string; actor: string; action: string; target_id?: string | null; target?: string | null; before?: unknown; after?: unknown; reason?: string | null; kind?: AuditKind; /** With ?group=1: this entry stands for one change to `count` people (a bulk cap), newest first. */ batch?: { count: number; subs: string[]; oldestAt: string | null; changed?: number } }
export type AuditWho = { type: 'user'; id: string; label: string } | { type: 'group'; id: string; label: string; members: string[] } | { type: 'text'; id: string; label: string };
export interface QuotaAuditResp { available: boolean; rows: QuotaAuditRow[]; hasMore: boolean; reason?: string; message?: string; hint?: string;
  page?: number; limit?: number; pageCount?: number; total?: number | null; all?: number | null; counts?: Record<'all' | AuditKind, number>; who?: AuditWho | null; entryPage?: number | null; truncated?: boolean; walkedAt?: string }
export interface SpendQuery { period: Period; page?: number; limit?: number; sort?: SpendSort; q?: string; filter?: SpendFilter }
export interface AuditQuery { page?: number; limit?: number; who?: string; action?: 'all' | AuditKind; period?: Period; entry?: string; /** Newest few only, no total (Recent changes). */ head?: boolean; /** With head: a bulk change to many people is one row (`batch`). */ group?: boolean }
export const useQuotas = () => useApi<QuotasResp>('/quotas', undefined, { ranged: false });
/** Previous rows stay on screen while the next page, sort or search loads (a thin progress line, not a blank table). */
export const useEffectiveSpend = (p: SpendQuery) => useApi<EffectiveSpendResp>('/quotas/effective', { period: p.period, page: p.page && p.page > 1 ? p.page : undefined, limit: p.limit, sort: p.sort, q: p.q, filter: p.filter && p.filter !== 'all' ? p.filter : undefined }, { ranged: false, placeholderData: keepPreviousData });
export const useQuotaAudit = (p: AuditQuery = {}, opts: { enabled?: boolean } = {}) => useApi<QuotaAuditResp>('/quotas/audit', { head: p.head ? '1' : undefined, group: p.head && p.group ? '1' : undefined, page: p.page && p.page > 1 ? p.page : undefined, limit: p.limit ?? 25, who: p.who, action: p.action && p.action !== 'all' ? p.action : undefined, period: p.period, entry: p.entry }, { ranged: false, placeholderData: keepPreviousData, enabled: opts.enabled ?? true });

/* ---------- cost per user ---------- */
export interface CostByUserRow { sub: string | null; email: string | null; telemetryUsd: number; tokens: { total: number }; byModel: Record<string, { cost: number }>; sessions: number; share: number; invoiceShareUsd: number | null; meterMonthToDateUsd: number | null; capUsd: number | null; utilization: number | null }
export interface CostByUserResp { rows: CostByUserRow[]; totals: { telemetryUsd: number; tokens: number; invoiceUsd: number | null; meterMonthToDateUsd: number }; /** Whole UTC days the invoice covers (ending yesterday); null when Cost Explorer failed. */ invoiceWindow?: { from: string; to: string } | null; invoiceError?: string | null; meter: MeterNotes | null; meterAvailable: boolean; meterUnavailable: UnavailableInfo | null; error?: string; notes: { telemetry: string; meter: string; invoiceShare: string }; /** equal-length window immediately before the selected range (F13) */ prior?: { from: string; to: string; telemetryUsd: number; tokens: number }; queries?: RecordedQuery[]; telemetryCapped?: TelemetryCapped }
export const useCostByUser = () => useApi<CostByUserResp>('/cost/by-user');

/* ---------- overview ---------- */
/** `requests` / `users` are null when the prior window couldn't be read (delta chips hide rather than read "new"). */
export interface OverviewPrior { range: { from: string; to: string }; requests: { total: number; errors: number; blocked429: number; upstream5xx: number } | null; users: { active: number | null; sessions: number } | null }
export interface OverviewDeployment { deployedAt: string; imageTag: string | null; summary: ConfigVersionSummary }
export interface OverviewResp {
  /** Only when spend cap requests are on. */
  spendRequests?: import('./quota').SpendRequestsBlock;
  gateway: { running: number; desired: number; rollout: string | null; targets: Array<{ id: string; state: string }> | undefined; healthCheck: string | null };
  config: ConfigIntegrity;
  /** active = people with a model request in the range; activeRemoved = how many of them are no longer in the directory. */
  users: { active: number; activeRemoved?: number | null; sessions: number; bootstraps: number; enrolled: number | null };
  requests: { total: number; errors: number; blocked429: number; upstream5xx: number; p50: number | null; countTokens: { total: number; errors: number; note: string }; authDenied: number; accessDenied: number };
  byModel: Array<{ model: string; ok: number; errors: number }>;
  funnel: Array<{ step: string; n: number }>;
  flow: { clients: { count: number; allowCidrs: string[] }; alb: { scheme: string | null; targets: number; tls: string | null }; gateway: { tasks: number; policies: number; oidcIssuer: string }; upstream: { provider: string | null; region: string | null; models: number; p50: number | null }; rejectedAtGateway: number; deniedBeforeAuth: number };
  /** Month to date over everyone (the full walk, as Spend limits). overCap + nearCap = Spend limits' "At 75%+". */
  spend: { enabled: boolean; reason?: string; monthToDateUsd?: number | null; overCap?: number | null; nearCap?: number | null; suspended?: number | null; truncated?: boolean };
  recent: Ev[];
  /** Newest denials, blocks and sign-ins in the last 3 hours (server-filtered); null when the query failed. */
  activity?: Ev[] | null;
  /** KPIs over the equal-length window immediately before `range` (F13). */
  prior?: OverviewPrior;
  /** Up to 10 config versions that were deployed, newest first (F12); [] on error. */
  deployments?: OverviewDeployment[];
  queries?: RecordedQuery[];
}
export const useOverview = () => useApi<OverviewResp>('/overview', undefined, { refetchInterval: 30_000 });

/* ---------- security: posture (/security/posture, no range) — shared by Security, Sign-in & network, Deployment ---------- */
export interface PostureResp {
  network: { alb: { name: string; scheme: string; dns: string; vpcId: string; ipType: string; state: string; ingress443: string[]; listeners: Array<{ port: number; protocol: string; sslPolicy: string; mutualTls?: string }> } | null; targets: Array<{ id: string; state: string }>; healthCheckPath: string | null; vpc: { id: string; cidr: string } | null; natGateways: number | null; blockPublicAccess: { mode: string; state: string; exclusionForVpc: string | null } | null; gatewayAllowCidrs: string[]; gatewayDenyCidrs: string[]; trustedProxies: string[]; drift: string[]; viewerIp: string | null; viewerAllowed: boolean | null };
  tls: { issuer?: string; status?: string; notAfter?: string; daysLeft?: number | null; sans?: string[]; renewalEligibility?: string; error?: string };
  identity: { issuer: string; clientId: string; allowedEmailDomains: string[]; allowedGroups: string[]; groupsClaim: string | null; scopes: string[]; pkce: boolean; sessionTtlHours: number; jwtSecretEntries: number; pool: { mfa: string; passwordPolicy: Record<string, unknown>; adminCreateOnly: boolean; estimatedUsers: number; advancedSecurity: string } | null; client: { oauthFlows: string[]; scopes: string[]; callbackUrls: string[]; refreshTokenValidity: string; explicitAuthFlows: string[] } | null };
  secrets: Array<{ name: string; created: string; lastChanged: string; lastRotated: string | null; rotationEnabled: boolean; versions: number | null }>;
  dataHandling: { bedrockInvocationLogging: boolean | null; bedrockInvocationLoggingStoresText: boolean | null; guardrails: Array<{ name: string; status: string }>; upstreamGuardrail: boolean; telemetrySignals: Array<{ url: string; metrics: boolean; logs: boolean; traces: boolean }>; promptStorage: string };
  image: { ref: string; pushedAt: string | null; scanStatus: string | null; findings: Record<string, number> | null } | null;
  denials24h: Array<{ evt: string; reason: string | null; n: number }>;
  enforcement: Array<{ control: string; enforcement: Enforcement; bypassable: string; state: string }>;
  devicePosture: Array<{ id: string; text: string }>;
  queries?: RecordedQuery[];
}
export const usePosture = () => useApi<PostureResp>('/security/posture', undefined, { ranged: false, refetchInterval: 120_000 });
/* ---------- security: Bedrock guardrail enforced on model calls (/security/guardrail, ranged) ---------- */
export interface EnforcedGuardrail { configId: string | null; guardrailId: string; guardrailArn: string; version: string; owner: string | null; updatedAt: string | null; includedModels: string[]; excludedModels: string[]; scan: { system: string; messages: string } }
export interface GuardrailPolicy {
  id: string; arn: string; name: string; version: string; status: string | null; blockedInputMessage: string | null; blockedOutputMessage: string | null;
  topics: Array<{ name: string; definition: string; examples: string[]; input: string | null; output: string | null }>;
  pii: Array<{ type: string; input: string | null; output: string | null }>;
  regexes: Array<{ name: string; input: string | null; output: string | null }>;
  contentFilters: Array<{ type: string; input: string | null; output: string | null }>;
  words: number; managedWordLists: string[]; grounding: boolean;
}
export interface GuardrailActivity { period: number; series: Array<{ t: string; prompts: number; answers: number }>; totals: { checks: number; requests: number; blocked: number; prompts: number; answers: number; sensitive: number; topics: number; content: number; words: number } }
/** Which gateway catalog models the enforced guardrail checks (Bedrock upstreams in the console's Region). covered null: unknown. */
export interface GuardrailCoverage {
  models: Array<{ id: string; upstream: string; target: string; foundationModels: string[]; covered: boolean | null }>;
  /** Regions of Bedrock upstreams outside the console's: the guardrail it reads doesn't cover them. */
  otherRegions: string[];
  error: string | null;
  fix: string | null;
}
export interface GuardrailResp { enforced: EnforcedGuardrail[]; guardrail: GuardrailPolicy | null; activity: GuardrailActivity | null; coverage?: GuardrailCoverage | null; error: string | null; activityError: string | null; queries?: RecordedQuery[] }
export const useGuardrail = () => useApi<GuardrailResp>('/security/guardrail', undefined, { refetchInterval: 120_000 });
/** Hourly denial counts by event type (ranged). */
export type DenialPoint = { t: string; evt: string; n: number };
export const useDenials = () => useApi<DenialPoint[]>('/security/denials');

/* ---------- monitoring: device-flow funnel (/monitoring/signin, ranged) ---------- */
export interface SigninFunnelResp { steps: Array<{ step: string; n: number }>; refreshes: number; bootstrapDenied: number; rateLimited: number | null; queries?: RecordedQuery[] }
export const useSigninFunnel = () => useApi<SigninFunnelResp>('/monitoring/signin');

/* ---------- security: sign-ins (F2, /security/signins) ---------- */
export interface SigninsResp { issued: number; refreshes: number; denied: number; byReason: Array<{ evt: string; reason: string | null; n: number }>; byPath: Array<{ path: string; n: number }>; note: string; queries?: RecordedQuery[] }
export const useSignins = () => useApi<SigninsResp>('/security/signins');

/* ---------- monitoring: responses by status (F7) + upstream share (F8) ---------- */
export interface StatusSeriesPoint { t: string; s2xx: number; s400: number; s401: number; s403: number; s429: number; s4xxOther: number; s5xx: number }
export interface ErrorsByStatusResp { bin: string; series: StatusSeriesPoint[]; queries?: RecordedQuery[] }
export const useErrorsByStatus = () => useApi<ErrorsByStatusResp>('/monitoring/errors-by-status');
export interface UpstreamShare { upstream: string; n: number; /** 0..1 */ share: number; errors: number }
export interface UpstreamsResp { primary: string | null; total: number; shares: UpstreamShare[]; failovers: number; failoverNote: string; bin: string; series: Array<{ t: string } & Record<string, number | string>>; queries?: RecordedQuery[] }
export const useUpstreams = () => useApi<UpstreamsResp>('/monitoring/upstreams');

/* ---------- monitoring: infrastructure (/monitoring/infra, ranged) — shared by Monitoring and Deployment ---------- */
export type MetricPoint = { t: string; v: number };
export interface InfraResp {
  ecs: { running: number; desired: number; pending: number; rollout: string; taskDefinition: string; events: Array<{ t: string; message: string }>; cpu: MetricPoint[]; memory: MetricPoint[] } | null;
  alb: { scheme: string; state: string; requests: MetricPoint[]; target5xx: MetricPoint[]; p95: MetricPoint[]; unhealthy: MetricPoint[] } | null;
  rds: { id: string; class: string; engine: string; status: string; multiAz: boolean; storageGb: number; backupRetentionDays: number; deletionProtection: boolean; cpu: MetricPoint[]; connections: MetricPoint[]; freeStorage: MetricPoint[] } | null;
}
export const useInfra = () => useApi<InfraResp>('/monitoring/infra');

/* ---------- monitoring: live requests per minute (/monitoring/rpm, 40 one-minute buckets, no range) ---------- */
export interface RpmPoint { t: string; requests: number; errors: number }
export interface RpmResp { minutes: RpmPoint[]; queries?: RecordedQuery[] }
export const useRpm = () => useApi<RpmResp>('/monitoring/rpm', undefined, { ranged: false, refetchInterval: 20_000, staleTime: 10_000 });

/* ---------- monitoring: component probes (/monitoring/probes, fixed order, no range) ---------- */
export type ProbeStatus = 'ok' | 'warn' | 'bad' | 'unknown';
export interface Probe { id: 'healthz' | 'readyz' | 'oidc' | 'postgres' | 'adot' | 'upstream'; label: string; status: ProbeStatus; detail: string; ms?: number; /** share of 24 h with zero unhealthy targets (healthz only) */ uptime24h?: number | null }
export const useProbes = () => useApi<Probe[]>('/monitoring/probes', undefined, { ranged: false, refetchInterval: 60_000 });

/* ---------- monitoring: health summary for the top-bar pill (/monitoring/health-summary, no range) ---------- */
export interface HealthSummary { healthy: boolean; label: 'Healthy' | 'Degraded' | 'Down'; reasons: string[] }
export const useHealthSummary = () => useApi<HealthSummary>('/monitoring/health-summary', undefined, { ranged: false, refetchInterval: 30_000 });

/* ---------- models: routing matrix (F9, /models/routing — no range, never has `queries`) ---------- */
export interface ModelRoutingResp { upstreams: Array<{ id: string; provider: string; region: string | null }>; rows: Array<{ model: string; cells: Record<string, string | null> }> }
export const useModelRouting = () => useApi<ModelRoutingResp>('/models/routing', undefined, { ranged: false, refetchInterval: 120_000 });

/* ---------- logs: facets + histogram (F15) ---------- */
/** Same filter record as /logs/query (evt may repeat) plus an optional explicit ISO window; `range` is added automatically unless from/to are set. */
export type LogFilterParams = { evt?: string | string[]; user?: string; ip?: string; status?: string; model?: string; q?: string; request_id?: string; from?: string; to?: string; limit?: number; /** derived level: info | warn */ level?: string; /** '1' = successful model requests served off the primary upstream */ failover?: string };
export interface Facet { v: string; n: number }
/** Note: /logs/query has no `upstream` param — map an upstream facet click to `q=<upstream>`. `level` is derived (see levelOf). */
export interface LogFacetsResp { level?: Facet[]; /** top 10 client IPs */ ip?: Facet[]; evt: Facet[]; status: Facet[]; model: Facet[]; upstream: Facet[]; queries?: RecordedQuery[] }
export interface LogHistogramResp { bin: string; series: Array<{ t: string; n: number; warn?: number }>; queries?: RecordedQuery[] }
/** Strip `limit` (meaningless for aggregates); `from`/`to` override the auto-added `range` server-side. */
const logParams = ({ limit: _limit, ...p }: LogFilterParams) => p as Record<string, string | number | string[] | undefined>;
export const useLogFacets = (params: LogFilterParams, enabled = true) => useApi<LogFacetsResp>('/logs/facets', logParams(params), { enabled });
export const useLogHistogram = (params: LogFilterParams, enabled = true) => useApi<LogHistogramResp>('/logs/histogram', logParams(params), { enabled });
