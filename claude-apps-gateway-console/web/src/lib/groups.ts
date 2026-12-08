// Groups and caps by scope (api/src/routes/groups.ts, api/src/routes/caps.ts). Group and cap writes are live:
// Cognito and the gateway admin API, no gateway deploy.
import type { Access } from '@shared/access';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Period, Resolved } from '@shared/caps';
import { api, ApiError, authedFetch, useApi } from './api';
import { apiSend } from './drafts';
import { refreshes } from './write';

export interface GroupMember { username: string; sub: string; email: string | null; status: string; enabled: boolean; access?: Access; suspended: boolean }
export type GroupPolicy =
  | { state: 'selects'; index: number; label: string; partlyShadowed?: number }
  | { state: 'shadowed'; index: number; label: string; shadowedBy: { index: number | null; label: string } }
  | { state: 'none'; index: null; label: null; fallsTo: { index: number | null; label: string } };
export interface GroupRow { name: string; description: string | null; created: string | null; members: GroupMember[] | null; policy: GroupPolicy; caps: Array<{ id?: string; period: string; amountUsd: number | null }> | null }
export type ClaimState =
  | { state: 'not_set'; claim: string | null }
  | { state: 'unknown'; claim: string | null; issuer: string }
  | { state: 'waiting'; claim: string; reason?: string }
  | { state: 'confirmed'; claim: string; lastServed: string | null };
/** When the directory was read, and groups whose members couldn't be (shown as of the read before). */
export interface DirectoryState { readAt: string; failedGroups: string[] }
export interface GroupsResp { directory?: DirectoryState; groups: GroupRow[]; claim: ClaimState; groupMatch: 'directory' | 'none' | 'unknown'; managedElsewhere: boolean; writable: boolean; capsAvailable: boolean; capsMessage: string | null; groupLimitMode: string; consoleGroups: string[] }
export interface Landing { policy: { index: number | null; label: string }; monthlyCap: Resolved | null }
export interface MoveRow { username: string; sub: string; email: string | null; access?: Access; suspended: boolean; from: Landing; to: Landing; change?: 'add' | 'remove'; already?: boolean }
export interface ImpactResp { group: string; moves: MoveRow[]; policiesMatchingNobody: Array<{ index: number; label: string }>; caps: GroupRow['caps'] }
export interface MemberResult { username: string; change: 'add' | 'remove'; ok: boolean; message: string }

export const useGroups = () => useApi<GroupsResp>('/groups', undefined, { ranged: false, refetchInterval: 60_000 });
export const useGroupPreview = (group: string | null, add: string[], remove: string[] = []) =>
  useQuery<{ rows: MoveRow[] }>({ queryKey: ['/groups/preview', group, add.join(','), remove.join(',')], queryFn: () => api(`/groups/${encodeURIComponent(group!)}/preview`, { add: add.join(','), remove: remove.join(',') }), enabled: !!group && (add.length + remove.length > 0), staleTime: 30_000 });
export const useGroupImpact = (group: string | null) =>
  useQuery<ImpactResp>({ queryKey: ['/groups/impact', group], queryFn: () => api(`/groups/${encodeURIComponent(group!)}/impact`), enabled: !!group, staleTime: 0 });

/** Group, member and cap writes change /users, /groups, /policies and /quotas. */
const touches = (k: unknown) => typeof k === 'string' && ['/users', '/groups', '/quotas', '/policies', '/onboarding'].some((p) => k.startsWith(p));
function useWrite() {
  const qc = useQueryClient();
  return async <T,>(fn: () => Promise<T>) => { try { return await fn(); } finally { await qc.invalidateQueries({ predicate: (q) => touches(q.queryKey[0]) }); } };
}
export function useGroupWrites() {
  const w = useWrite();
  return {
    create: (name: string, description: string, members: string[]) => w(() => apiSend<{ created: string; results: MemberResult[]; lands: string }>('POST', '/groups', { name, description, members })),
    members: (group: string, add: string[], remove: string[]) => w(() => apiSend<{ results: MemberResult[]; lands: string }>('POST', `/groups/${encodeURIComponent(group)}/members`, { add, remove })),
    remove: (group: string) => w(() => apiSend<{ deleted: string; caps: Array<{ id: string; period: string; ok: boolean; message: string }>; capsUnknown: boolean }>('POST', `/groups/${encodeURIComponent(group)}/delete`, { confirm: group })),
  };
}

/* ---------- caps by scope and period ---------- */

export type CapTarget = { scope: 'user'; users: string[] } | { scope: 'rbac_group'; group: string } | { scope: 'organization' };
export interface CapPreviewRow { sub: string; email: string | null; username: string; access?: Access; suspended: boolean; spendUsd: number | null; before: Resolved; after: Resolved; changes: boolean; over: boolean; /** The group or organization cap that applies without their own cap. */ fallback?: Resolved }
/** `rows` lists at most PREVIEW_LIMIT people (those who'd be stopped first); `summary` counts everyone in scope. */
export interface CapPreview { period: Period; rows: CapPreviewRow[]; summary?: { people: number; changes: number; over: number; keep: number; suspended: number }; spendAvailable?: boolean; unavailable?: boolean; message?: string; groupLimitMode?: string }
export interface ScopeResult { target: string; ok: boolean; message: string; auditId?: string }
export const PREVIEW_LIMIT = 50;
/** Target key the API uses in results and `expected`: a person's sub, "group:<name>" or "organization". */
export const targetKeys = (t: CapTarget): string[] => (t.scope === 'user' ? t.users : t.scope === 'rbac_group' ? [`group:${t.group}`] : ['organization']);
const targetQuery = (t: CapTarget) => (t.scope === 'user' ? { scope: 'user', users: t.users.join(',') } : t.scope === 'rbac_group' ? { scope: 'rbac_group', group: t.group } : { scope: 'organization' });
/** GET with the query's AbortSignal, so a preview superseded by newer input is cancelled, not just ignored. */
async function getWithSignal<T>(path: string, params: Record<string, string | undefined>, signal?: AbortSignal): Promise<T> {
  const u = new URL('/api' + path, window.location.origin);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  const r = await authedFetch(u.toString(), { signal });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, body);
  return body as T;
}
/**
 * Who a cap would change (07). Callers debounce the inputs (0.4 s); each key change starts a new request and the
 * previous one is aborted. A preview the API couldn't compute is an error, never an empty "nobody changes".
 */
export const useCapPreview = (t: CapTarget | null, period: Period, amount: number | null) =>
  useQuery<CapPreview>({
    queryKey: ['/quotas/preview', t && JSON.stringify(targetQuery(t)), period, amount],
    queryFn: async ({ signal }) => {
      const r = await getWithSignal<CapPreview>('/quotas/preview', { ...targetQuery(t!), period, amount: amount === null ? '' : String(amount), limit: String(PREVIEW_LIMIT) }, signal);
      if (r.unavailable) throw new Error(r.message ?? 'The preview is unavailable.');
      return r;
    },
    enabled: !!t && (t.scope !== 'user' || t.users.length > 0), staleTime: 15_000, placeholderData: keepPreviousData, retry: false,
  });
/** The cap each target had when the panel showed it: the API re-reads just before writing and refuses on a mismatch. */
export type CapExpected = Record<string, { id: string | null; amountUsd: number | null }>;
export interface CapConflict { target: string; expected: { id: string | null; amountUsd: number | null }; current: { id: string | null; amountUsd: number | null; updatedAt: string | null; updatedBy?: string | null } }
export class CapConflictError extends Error { constructor(public conflicts: CapConflict[], message: string) { super(message); } }
export interface SetCapResp { results: ScopeResult[]; capUsd: number | null; lands: string }
/** Caps, spend, change history and people: what a cap write refreshes, nothing else. */
export const CAP_REFRESH = ['/quotas', '/users', '/groups'];
export function useCapRefresh() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ predicate: (q) => refreshes(CAP_REFRESH)(q.queryKey) });
}
/** One PUT /quotas/caps. A 409 becomes CapConflictError with the current values; nothing was sent. */
export function useSetCap() {
  return async (t: CapTarget, period: Period, amountUsd: number | null, expected?: CapExpected): Promise<SetCapResp> => {
    try { return await apiSend<SetCapResp>('PUT', '/quotas/caps', { ...t, period, amountUsd, ...(expected && Object.keys(expected).length ? { expected } : {}) }); }
    catch (e) {
      const b = e instanceof ApiError ? (e.body as { error?: string; message?: string; conflicts?: CapConflict[] } | null) : null;
      if (e instanceof ApiError && e.status === 409 && b?.conflicts) throw new CapConflictError(b.conflicts, b.message ?? 'Changed since you opened it.');
      throw e;
    }
  };
}
/** Next reset of a period, UTC (weeks start Monday, as the gateway counts them). */
export function periodReset(period: Period, now = new Date()): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === 'daily') return new Date(d.getTime() + 86400e3);
  if (period === 'weekly') return new Date(d.getTime() + (((8 - d.getUTCDay()) % 7) || 7) * 86400e3);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}
