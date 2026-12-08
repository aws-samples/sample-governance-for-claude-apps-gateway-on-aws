// Spend cap requests on the client (docs/user-guide/spend-requests.md): the shapes the API returns,
// the reads, and the writes. The API decides who may do what; these only call it.
import { keepPreviousData } from '@tanstack/react-query';
import { errorText } from '@/components/feedback';
import { useApi } from './api';
import { apiSend } from './drafts';
import { useWrite } from './write';

export type RequestStatus = 'pending' | 'approved' | 'auto_approved' | 'denied' | 'cancelled' | 'expired';
export type ApprovalType = 'this_period' | 'standing' | 'exempt';
export type CapSource = 'user' | 'rbac_group' | 'organization' | 'none';

export interface QuotaRequest {
  id: string; sub: string; period: string; periodKey: string;
  currentCapCents: number | null; currentSource: CapSource; currentSpendCents: number;
  requestedCapCents: number; wantsTemporary: boolean; justification: string; status: RequestStatus;
  ruleOutcome: { autoApprove: boolean; reasons: string[]; rulesVersion: number | null } | null;
  createdAt: string; decidedAt: string | null;
}
export interface Decision {
  id: string; requestId: string; decidedBy: string; outcome: 'approved' | 'denied'; approvalType: ApprovalType | null;
  capCents: number | null; note: string | null; overBudget: boolean; gatewayAuditId: string | null; createdAt: string;
}
export type WithDecision<T> = T & { decision: Decision | null };

export interface MySpend {
  period: string; periodKey: string; resets: string; periodStartsAt: string; periodEndsAt: string;
  /** Every share of the cap (%) a notice is sent at, e.g. [90, 98]; `warnings` are the ones crossed now. */
  thresholds: number[];
  /** This month's requests that count toward `limits.maxRequestsPerPeriod` (withdrawn ones don't). */
  requestsUsed: number;
  standing: { capUsd: number | null; source: CapSource; sourceGroup?: string; spendUsd: number; utilization: number | null; blocked: boolean } | null;
  warnings: number[];
  temporary: { until: string; restoresToUsd: number | null; restoreRemove: boolean } | null;
  openRequest: QuotaRequest | null;
  history: Array<WithDecision<QuotaRequest>>;
  canRequest: { ok: true } | { ok: false; reason: string };
  limits: { maxCapUsd: number; maxRequestsPerPeriod: number; justification: { min: number; max: number } };
}
export interface QueueRow extends WithDecision<QuotaRequest> { person: { email: string | null; name: string | null; username: string | null; teams: string[]; status: string } | null }
/** `teams`: the groups of everyone who has filed (the team filter); older APIs don't send it. */
export interface QueueResp { rows: QueueRow[]; total: number; page: number; limit: number; pending: number | null; teams?: string[] }
export interface RequestDetail {
  request: QuotaRequest; decision: Decision | null;
  person: { sub: string; email: string | null; name?: string | null; username: string | null; teams: string[]; status: string } | null;
  live: { capUsd: number | null; source: CapSource; sourceGroup?: string; spendUsd: number | null; capCents: number | null } | null;
  temporary: { until: string; setUsd: number | null; restoresToUsd: number | null; restoreRemove: boolean } | null;
  history: Array<WithDecision<QuotaRequest>>;
}
/** `count` > 1: a digest of that many same-kind events ("12 new spend cap requests"). */
export interface Notice { id: string; kind: string; severity: 'info' | 'warn' | 'bad'; title: string; body: string; link: string | null; createdAt: string; readAt: string | null; count?: number }
/** `total`: every live notice, for Show more (older APIs don't send it). */
export interface Inbox { rows: Notice[]; unread: number; total?: number }
export interface SpendRequestsBlock { pending: number; oldestPendingAt: string | null; decided7d: { approved: number; autoApproved: number; denied: number }; error?: string }
/** The warning thresholds (Spend › Requests): shares of each person's own cap, in percent, ascending. */
export interface WarningSettings { thresholds: number[]; version: number; updatedBy: string | null; updatedAt: string | null; defaults: number[]; max: number }
/** Automatic approval (Spend › Requests). Null limits are "no limit"; the increase limits apply together (the lower wins). */
export interface ApprovalRules {
  enabled: boolean; maxCapUsd: number | null; maxIncreaseUsd: number | null; maxIncreasePct: number | null;
  maxAutoPerPersonPerPeriod: number; excludedTeams: string[]; requireBudgetHeadroom: boolean; maxRequestsPerPeriod: number;
  version: number; updatedBy: string | null; updatedAt: string | null;
  /** False when people management is off: the rules can't be saved and don't act. */
  canChange: boolean;
  limits: { maxCapUsd: number; maxIncreasePct: number; maxAutoPerPersonPerPeriod: number; maxRequestsPerPeriod: number; maxExcludedTeams: number };
}
export type RulesInput = Pick<ApprovalRules, 'enabled' | 'maxCapUsd' | 'maxIncreaseUsd' | 'maxIncreasePct' | 'maxAutoPerPersonPerPeriod' | 'excludedTeams' | 'maxRequestsPerPeriod'>;
/** "rule:3" (an automatic approval) or an admin's email, for display. */
export const decider = (by: string) => (/^rule:\d+$/.test(by) ? `the automatic-approval rules (version ${by.slice(5)})` : by);
export type PausePreset = '5m' | '15m' | '1h' | '4h' | '24h' | 'never';
export interface DbSettings {
  available: boolean; reason?: string; note?: string;
  state?: { clusterId: string; status: string; minCapacity: number | null; maxCapacity: number | null; secondsUntilAutoPause: number | null; preset: PausePreset | null };
  presets: Array<{ preset: PausePreset; estimateUsdPerMonth: number }>;
}

// With thousands separators ($1,500.00), as the rest of the Admin Center writes amounts.
export const usd = (cents: number | null | undefined) => (cents == null ? 'no cap' : `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
/** A period boundary (UTC midnight), shown as its UTC date. Local time would put 2026-12-01T00:00Z on Nov 30 west of UTC. */
export const utcDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
export const SOURCE_LABEL: Record<CapSource, string> = { user: 'your own cap', rbac_group: 'your group\'s cap', organization: 'the organization default', none: 'no cap' };
export const STATUS_LABEL: Record<RequestStatus, string> = { pending: 'Waiting', approved: 'Approved', auto_approved: 'Approved automatically', denied: 'Denied', cancelled: 'Withdrawn', expired: 'Expired' };
export const TYPE_LABEL: Record<ApprovalType, string> = { this_period: 'This month only', standing: 'Standing cap', exempt: 'No cap' };
export const PRESET_LABEL: Record<PausePreset, string> = { '5m': '5 minutes', '15m': '15 minutes', '1h': '1 hour', '4h': '4 hours', '24h': '24 hours', never: 'Never pause' };

/* ---------- reads ---------- */
const r = { ranged: false } as const;
export const useMySpend = () => useApi<MySpend>('/me/spend', undefined, { ...r, refetchInterval: 60_000 });
export const useMyInbox = (enabled = true) => useApi<Inbox>('/me/notifications', undefined, { ...r, enabled, refetchInterval: 60_000 });
/** `limit`: how many of the newest to read (the panel's Show more asks for more). */
export const useAdminInbox = (enabled = true, limit = 50) => useApi<Inbox>('/notifications', limit === 50 ? undefined : { limit }, { ...r, enabled, refetchInterval: 60_000, placeholderData: keepPreviousData });
export const useRequestQueue = (p: { status?: string; team?: string; q?: string; page?: number }, enabled = true) =>
  useApi<QueueResp>('/requests', { status: p.status || undefined, team: p.team || undefined, q: p.q || undefined, page: p.page && p.page > 1 ? p.page : undefined }, { ...r, enabled, refetchInterval: 60_000, placeholderData: keepPreviousData });
/** How many wait, alone (the sidebar badge): GET /requests?count=1, no rows. */
export const useWaitingCount = (enabled = true) => useApi<{ pending: number }>('/requests', { count: 1 }, { ...r, enabled, refetchInterval: 60_000 });
export const useRequestDetail = (id: string | null) => useApi<RequestDetail>(`/requests/${id ?? ''}`, undefined, { ...r, enabled: !!id });
export const useDbSettings = (enabled = true) => useApi<DbSettings>('/settings/database', undefined, { ...r, enabled });
export const useApprovalRules = (enabled = true) => useApi<ApprovalRules>('/settings/approval-rules', undefined, { ...r, enabled });
export const useWarningSettings = (enabled = true) => useApi<WarningSettings>('/settings/warnings', undefined, { ...r, enabled });

/* ---------- writes ---------- */
const newKey = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '');

export function useFileRequest() {
  return useWrite({
    run: (b: { requestedCapUsd: number; justification: string; wantsTemporary: boolean }) =>
      apiSend<{ request: QuotaRequest; autoApproved: boolean }>('POST', '/me/requests', { ...b, idempotencyKey: newKey() }),
    refresh: ['/me/spend', '/me/notifications', '/me/requests'],
    success: (x) => ({ title: x.autoApproved ? 'Approved automatically' : 'Request sent', detail: x.autoApproved ? 'Your new cap applies from your next request.' : 'The admin has been told. You\'ll see the decision here.' }),
    failure: () => "Couldn't send your request",
  });
}
export function useCancelRequest() {
  return useWrite({ run: (id: string) => apiSend('POST', `/me/requests/${id}/cancel`), refresh: ['/me/spend', '/me/requests'], success: () => ({ title: 'Request withdrawn' }), failure: () => "Couldn't withdraw the request" });
}
export interface DecideBody { outcome: 'approved' | 'denied'; approvalType?: ApprovalType; capUsd?: number; note?: string; expected?: { capUsd: number | null; source: CapSource } }
export function useDecide() {
  return useWrite({
    run: (id: string, b: DecideBody) => apiSend<{ request: QuotaRequest; decision: Decision }>('POST', `/requests/${id}/decide`, b),
    refresh: ['/requests', '/notifications', '/overview', '/quotas'],
    success: (x) => ({ title: x.decision.outcome === 'approved' ? 'Approved' : 'Denied', detail: x.decision.outcome === 'approved' ? 'Live: the gateway applies it from the next request.' : 'They have been told.' }),
    failure: () => "Couldn't record the decision",
  });
}
export function useMarkRead(scope: 'me' | 'admin') {
  const path = scope === 'me' ? '/me/notifications' : '/notifications';
  // `counts`: id → the count shown, so a digest that has gathered more since stays unread (2026-12-01).
  return useWrite({ run: (ids: string[], counts?: Record<string, number>) => apiSend('POST', `${path}/read`, counts ? { ids, counts } : { ids }), refresh: [path] });
}
/** Every unread notice, also those not loaded on the page. */
export function useMarkAllRead(scope: 'me' | 'admin') {
  const path = scope === 'me' ? '/me/notifications' : '/notifications';
  return useWrite({ run: () => apiSend<{ read: number }>('POST', `${path}/read`, { all: true }), refresh: [path], success: (x) => ({ title: x.read === 1 ? '1 notification marked read' : `${x.read.toLocaleString('en-US')} notifications marked read` }), failure: () => "Couldn't mark the notifications read" });
}

/* ---------- deciding many ---------- */
/** The API's limit per call (BULK_DECIDE_MAX); the page sends a larger selection in parts of this size. */
export const BULK_DECIDE_CHUNK = 25;
/** How a bulk approval sets each cap. `as_asked`: this month only for those who asked for that, else a standing cap. */
export type BulkApproval = 'as_asked' | 'this_period' | 'standing';
export interface BulkDecideBody { outcome: 'approved' | 'denied'; approvalType?: BulkApproval; note?: string }
export interface BulkResult { id: string; ok: boolean; sub?: string; code?: string; message?: string; request?: QuotaRequest; decision?: Decision }
export interface BulkDecideResp { results: BulkResult[]; decided: number; notDecided: number }
/** One part of a bulk decision (at most BULK_DECIDE_CHUNK ids). */
export const decideMany = (ids: string[], b: BulkDecideBody) => apiSend<BulkDecideResp>('POST', '/requests/decide', { ids, ...b });
/**
 * Decides a selection in parts of BULK_DECIDE_CHUNK, one part after another, and returns one result per id. A part
 * that fails as a whole (the network, a timeout) is reported against each of its requests; the next parts still go.
 * `onProgress(done)` after each part. The queue, the inbox, Overview and caps refresh once, at the end.
 */
export function useBulkDecide() {
  return useWrite<[ids: string[], body: BulkDecideBody, onProgress?: (done: number) => void], BulkResult[]>({
    run: async (ids: string[], b: BulkDecideBody, onProgress?: (done: number) => void) => {
      const results: BulkResult[] = [];
      for (let i = 0; i < ids.length; i += BULK_DECIDE_CHUNK) {
        const part = ids.slice(i, i + BULK_DECIDE_CHUNK);
        try { results.push(...(await decideMany(part, b)).results); }
        catch (e) { for (const id of part) results.push({ id, ok: false, code: 'error', message: errorText(e) }); }
        onProgress?.(i + part.length);
      }
      return results;
    },
    refresh: ['/requests', '/notifications', '/overview', '/quotas', '/me/spend'],
    success: (rs: BulkResult[], _ids: string[], b: BulkDecideBody) => {
      const n = rs.filter((x) => x.ok).length;
      if (!n) return null;
      const left = rs.length - n;
      return { title: `${b.outcome === 'approved' ? 'Approved' : 'Denied'} ${n.toLocaleString('en-US')} ${n === 1 ? 'request' : 'requests'}`,
        detail: left ? `${left.toLocaleString('en-US')} not decided; the list says why.` : b.outcome === 'approved' ? 'Live: the gateway applies them from the next request.' : 'They have been told.' };
    },
    failure: () => "Couldn't record the decisions",
  });
}
export function useSaveRules() {
  return useWrite({
    run: (rules: RulesInput, version: number) => apiSend<ApprovalRules>('PUT', '/settings/approval-rules', { ...rules, version }),
    refresh: ['/settings/approval-rules', '/me/spend'],
    success: (x) => ({ title: x.enabled ? 'Automatic approval is on' : 'Automatic approval is off', detail: `Saved as version ${x.version}. It applies to requests from now on.` }),
    failure: () => "Couldn't save the approval rules",
  });
}
export function useSaveWarnings() {
  return useWrite({
    run: (thresholds: number[], version: number) => apiSend<WarningSettings>('PUT', '/settings/warnings', { thresholds, version }),
    refresh: ['/settings/warnings', '/me/spend'],
    success: (x) => ({ title: 'Warning thresholds saved', detail: x.thresholds.length ? `People see a warning at ${x.thresholds.map((t) => `${t}%`).join(', ')} of their cap.` : 'Warnings are off.' }),
    failure: () => "Couldn't save the warning thresholds",
  });
}
export function useSetPausePreset() {
  return useWrite({
    run: (preset: PausePreset) => apiSend<{ changed: boolean }>('PUT', '/settings/database', { preset }),
    refresh: ['/settings/database'],
    success: (x, p) => (x.changed ? { title: `Database pauses after ${PRESET_LABEL[p].toLowerCase()} idle`, detail: 'Changing it woke the database once.' } : null),
    failure: () => "Couldn't change the pause window",
  });
}
