// Platform › Insights: which native gateway and client settings are on, and the client events
// they produce (api routes/insights.ts, core/clientEvents.ts). Shared vocabulary for every page that shows them.
import { useApi } from './api';
import { NEEDS, type InsightId, type InsightSettingId, type InsightStatus, type SettingState } from '@shared/insights';
export type { InsightId, InsightSettingId, InsightStatus, SettingState, InsightValues, DesktopLevel } from '@shared/insights';
export { INSIGHT_SETTINGS, INSIGHT_LABEL, DESKTOP_LEVELS } from '@shared/insights';
export { NEEDS };

export const useInsightStatus = () => useApi<InsightStatus>('/insights/status', undefined, { ranged: false, refetchInterval: 60_000 });

export interface ToolRow { tool: string; uses: number; failures: number; p50Ms: number | null; p95Ms: number | null; rejected: number }
export interface ClientRow { entrypoint: string | null; version: string | null; requests: number; people: number; ttftP50: number | null; ttftP95: number | null; durationP50: number | null }
export interface ErrorRow { error: string; status: string | null; count: number; people: number }
export interface ActivitySummaryResp { available: boolean; reason?: string; tools: ToolRow[]; clients: ClientRow[]; errors: ErrorRow[]; requests: number; withClient: number }
export const useInsightSummary = (enabled = true) => useApi<ActivitySummaryResp>('/insights/summary', undefined, { enabled, refetchInterval: 120_000 });
export const usePersonActivity = (sub: string, enabled = true) => useApi<ActivitySummaryResp>(`/users/${encodeURIComponent(sub)}/activity`, undefined, { enabled, refetchInterval: 120_000 });

export interface SessionRow {
  sessionId: string; start: string | null; end: string | null; entrypoint: string | null; version: string | null;
  prompts: number; requests: number; errors: number; tools: number; toolFailures: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; costUsd: number; models: string[]; ttftP50: number | null;
}
export interface SessionsResp { available: boolean; pageSize?: number; sessions: SessionRow[]; next: string | null }
export const usePersonSessions = (sub: string, before: string | null, enabled = true) =>
  useApi<SessionsResp>(`/users/${encodeURIComponent(sub)}/sessions`, before ? { before } : undefined, { enabled, refetchInterval: before ? false : 120_000 });

/** Claude Code's app.entrypoint values in words (monitoring-usage, standard attributes). Unknown ones show as sent. */
const ENTRYPOINT: Record<string, string> = {
  cli: 'Terminal', 'sdk-cli': 'Agent SDK', 'sdk-ts': 'Agent SDK (TypeScript)', 'sdk-py': 'Agent SDK (Python)', 'claude-vscode': 'VS Code',
  'claude-desktop': 'Desktop · Code', 'claude-desktop-3p': 'Desktop · Code', 'local-agent': 'Cowork', 'claude-in-slack': 'Claude in Slack',
  remote: 'Cloud session', remote_desktop: 'Cloud session (Desktop)', remote_mobile: 'Cloud session (mobile)',
};
export const clientLabel = (entrypoint: string | null | undefined) => (entrypoint ? ENTRYPOINT[entrypoint] ?? entrypoint : 'Unnamed client');
/** query_source in words: what inside Claude Code sent a request. */
export function sourceLabel(src: string | null | undefined): string | null {
  if (!src) return null;
  if (src === 'repl_main_thread' || src === 'sdk') return 'Main conversation';
  if (src === 'compact') return 'Compaction';
  return `Subagent: ${src}`;
}
/** A setting's state in a few words, and how loud to show it. */
export const STATE_TEXT: Record<SettingState, { text: string; sev: 'ok' | 'info' | 'warn' | 'off' }> = {
  on: { text: 'Collecting', sev: 'ok' },
  waiting: { text: 'On · waiting for clients', sev: 'info' },
  saved: { text: 'Saved · not deployed', sev: 'warn' },
  turningOff: { text: 'Turning off · deploy pending', sev: 'warn' },
  off: { text: 'Off', sev: 'off' },
};
/** Is an insight showing data now, and if not, the first reason why (for NeedsSetting). */
export function insightReadiness(st: InsightStatus | undefined, id: InsightId): { ready: boolean; reason: 'storage' | 'off' | 'saved' | 'waiting' | null; setting: InsightSettingId | null } {
  if (!st) return { ready: false, reason: null, setting: null };
  if (!st.storage.ready) return { ready: false, reason: 'storage', setting: null };
  const i = st.insights[id];
  if (i.ready) {
    const waiting = (['events', 'clientNames', 'repositories', 'desktopEvents'] as InsightSettingId[]).find((k) => i.missing.length === 0 && st.settings[k].state === 'waiting' && NEEDS[id].includes(k));
    return { ready: true, reason: waiting ? 'waiting' : null, setting: waiting ?? null };
  }
  const first = i.missing[0];
  return { ready: false, reason: st.settings[first].state === 'saved' ? 'saved' : 'off', setting: first };
}
