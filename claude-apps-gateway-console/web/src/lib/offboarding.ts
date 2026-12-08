// Offboarding on the client: Suspend (reversible) → Remove permanently, Restore, Revoke invite. The API does the work
// and refuses anything not allowed (admin seat, yourself, wrong state); this decides which actions to offer and runs
// them one person at a time (Cognito admin calls are rate-limited), then refreshes People.
import { useQueryClient } from '@tanstack/react-query';
import { useApi, type UserRow } from './api';
import { apiSend } from './drafts';
import { cantSignIn, type Access } from '@shared/access';

export type Reason = 'left_company' | 'role_change' | 'security' | 'other';
export const REASON_LABEL: Record<Reason, string> = { left_company: 'Left the company', role_change: 'Role change', security: 'Security concern', other: 'Other' };
export type OffboardState = 'suspended' | 'active' | 'removed' | 'invite_revoked';
export interface Step { step: string; ok: boolean; message: string }
export interface OffboardSummary {
  state: OffboardState; reason: Reason | null; note: string | null;
  suspendedAt: string | null; suspendedBy: string | null; removedAt: string | null; removedBy: string | null;
  unfinished: Step[];
}
export interface HistoryEntry { action: 'suspended' | 'restored' | 'removed' | 'invite_revoked'; at: string; by: string; reason: Reason | null; note: string | null; steps: Step[] }
export interface OffboardRecord extends OffboardSummary {
  sub: string; username: string; email: string | null; groups: string[]; consoleRole: 'viewer' | null; invitedAt: string | null;
  spendAtOffboard: { period: string; spendUsd: number; capUsd: number | null; capSource: string | null; at: string } | null;
  history: HistoryEntry[];
}
export interface OffboardingResp { records: OffboardRecord[]; reasons: Reason[]; auditRetentionDays: number | null; sessionTtlHours: number; capsEnforced: boolean }
export const useOffboarding = (enabled = true) => useApi<OffboardingResp>('/people/offboarding', undefined, { ranged: false, enabled, refetchInterval: 120_000 });

export type Op = 'suspend' | 'restore' | 'remove' | 'revoke-invite' | 'no-console';

/** The API's access (@shared/access); for an older API without it, the closest reading of Cognito alone. */
export const accessOf = (p: Pick<UserRow, 'enabled' | 'status' | 'access'>): Access =>
  p.access ?? (!p.enabled ? 'suspended' : p.status === 'FORCE_CHANGE_PASSWORD' ? 'invited' : 'active');

/** Who an action applies to; anything else is skipped with a reason the UI shows. Same rules as the API. */
export function eligible(op: Op, p: Pick<UserRow, 'username' | 'email' | 'enabled' | 'status' | 'console' | 'access'>, me: { email: string | null }): true | string {
  if (p.console === 'admin') return "That's the admin (set at deploy).";
  if (me.email && p.email && me.email.toLowerCase() === p.email.toLowerCase()) return "That's you.";
  const invited = p.status === 'FORCE_CHANGE_PASSWORD';
  const a = accessOf(p);
  switch (op) {
    // Suspend also finishes an unfinished suspension, or a sign-in turned off outside the console.
    case 'suspend': return a === 'suspended' ? 'Already suspended.' : invited && p.enabled ? "Hasn't accepted the invite. Revoke it instead." : true;
    // Restore also finishes a suspension whose sign-in was turned back on outside the console (drift).
    case 'restore': return cantSignIn(a) || a === 'drift' ? true : 'Not suspended.';
    // Only a finished suspension (the API refuses the rest): Suspend finishes a sign-in turned off outside the console.
    case 'remove': return p.enabled ? 'Suspend first. Remove is only for suspended people.' : a === 'suspended' ? true : 'Finish the suspension first (Suspend).';
    case 'revoke-invite': return invited ? true : 'Already accepted the invite.';
    case 'no-console': return p.console === 'viewer' ? true : 'Has no Admin Center access.';
  }
}

export interface RunResult { username: string; email: string | null; ok: boolean; message: string; steps: Step[] }
const PATH: Record<Exclude<Op, 'no-console'>, string> = { suspend: 'suspend', restore: 'restore', remove: 'remove', 'revoke-invite': 'revoke-invite' };

export function useRunOffboarding() {
  const qc = useQueryClient();
  return async (op: Op, people: Array<Pick<UserRow, 'username' | 'email'>>, body: { reason?: Reason | null; note?: string | null }): Promise<RunResult[]> => {
    const out: RunResult[] = [];
    for (const p of people) {
      try {
        if (op === 'no-console') {
          await apiSend('PUT', `/people/${encodeURIComponent(p.username)}/console-access`, { access: 'none' });
          out.push({ username: p.username, email: p.email, ok: true, message: 'Admin Center access removed.', steps: [] });
        } else {
          const r = await apiSend<{ steps: Step[] }>('POST', `/people/${encodeURIComponent(p.username)}/${PATH[op]}`, op === 'restore' ? { note: body.note ?? null } : body);
          const failed = r.steps.filter((s) => !s.ok);
          out.push({ username: p.username, email: p.email, ok: true, message: failed.length ? `Done, but ${failed.length} step${failed.length === 1 ? '' : 's'} didn't finish.` : 'Done.', steps: r.steps });
        }
      } catch (e) {
        const b = (e as { body?: { message?: string; error?: string; steps?: Step[] } }).body;
        out.push({ username: p.username, email: p.email, ok: false, message: b?.message ?? b?.error ?? (e as Error).message, steps: b?.steps ?? [] });
      }
    }
    await qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && (q.queryKey[0].startsWith('/users') || q.queryKey[0] === '/people/offboarding' || q.queryKey[0].startsWith('/quotas')) });
    return out;
  };
}

/** Plain-words label for each step the API reports. */
export const STEP_LABEL: Record<string, string> = { sign_in: 'Sign-in', sessions: 'Sessions', cap: 'Spend cap', console: 'Admin Center access', delete: 'Directory', record: 'Offboarding record' };
