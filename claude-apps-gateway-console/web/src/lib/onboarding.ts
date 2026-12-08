// Onboarding client: invite people into the gateway's Cognito pool and hand them the Claude Desktop configuration.
import { useApi } from './api';
import { apiSend } from './drafts';
// Claude Desktop configuration files: same generator the stack uses to publish /connect/* (cdk/lib/desktop-config.ts).
import { macProfile as macProfileWith, windowsReg, linuxJson, linuxInstallCommand, CONNECT_FILES, LINUX_SETTINGS_PATH } from '@desktop';

export interface OnboardingContext {
  writable: boolean;
  /** The console's own groups; invitations can't carry them (view access is granted on the person's page). */
  consoleGroups?: string[];
  /** Monthly cap new people get (null = none), and whether the gateway enforces caps at all. */
  defaultMonthlyCapUsd?: number | null;
  capsEnforced?: boolean;
  maxInvites: number;
  allowedEmailDomains: string[];
  groups: string[] | null;
  groupMatch: 'directory' | 'none' | 'unknown';
  pool: { adminCreateOnly: boolean | null; inviteValidDays: number | null; emailSending: string; mfa: string } | null;
  gateway: { publicUrl: string; bootstrapUrl: string };
  basePolicyServesDesktop: boolean;
}
export interface InviteRow { email: string; outcome: 'ready' | 'invited' | 'partial' | 'exists' | 'invalid' | 'failed' | 'not_sent'; message: string; policy: { index: number | null; label: string; desktop: boolean } | null; username?: string }
export type InviteAccess = 'none' | 'viewer';
export interface InviteResp { dryRun: boolean; groups: string[]; consoleAccess?: InviteAccess; monthlyCapUsd?: number | null; rows: InviteRow[]; groupMatch: OnboardingContext['groupMatch'] }

export const useOnboarding = () => useApi<OnboardingContext>('/onboarding', undefined, { ranged: false, refetchInterval: false, staleTime: 60_000 });
/** monthlyCapUsd: undefined = the console's default for new people; null = no cap. */
export const invite = (emails: string[], groups: string[], dryRun: boolean, consoleAccess: InviteAccess = 'none', monthlyCapUsd?: number | null) =>
  apiSend<InviteResp>('POST', '/people/invite', { emails, groups, consoleAccess, dryRun, ...(monthlyCapUsd === undefined ? {} : { monthlyCapUsd }) });
export const resendInvite = (username: string) => apiSend<{ resent: true }>('POST', `/people/${encodeURIComponent(username)}/resend`);

/** "a@example.com, b@example.com\nc@example.com" → unique, trimmed, lower-cased addresses. */
export const parseEmails = (text: string) => [...new Set(text.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];

export { windowsReg, linuxJson, linuxInstallCommand, CONNECT_FILES, LINUX_SETTINGS_PATH };

const uuid = () => crypto.randomUUID().toUpperCase();
export const macProfile = (bootstrapUrl: string, host: string) => macProfileWith(bootstrapUrl, host, [uuid(), uuid()]);

export function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
}
