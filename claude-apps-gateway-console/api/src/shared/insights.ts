// Insights: the native Claude apps gateway and client settings that decide what the Admin
// Center can show about people's use of Claude, in one place (Platform › Insights). Shared by the API and the web app.
//
// Every setting here is native: a `gateway.yaml` key or a Claude Code / Claude Desktop setting the gateway pushes
// through the "Everyone (base)" policy. Nothing is collected that these don't turn on. Sources:
//   https://code.claude.com/docs/en/claude-apps-gateway-config#telemetry
//   https://code.claude.com/docs/en/monitoring-usage (events, standard attributes, OTEL_* variables)
//   https://claude.com/docs/third-party/claude-desktop/configuration (otlpDesktopLogLevel, otlpContentCapture)
import { isBase, type RawPolicy, type RawTelemetry } from './policyEdit.js';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);

export type InsightSettingId = 'events' | 'clientNames' | 'repositories' | 'desktopEvents' | 'content';
export type DesktopLevel = 'off' | 'error' | 'warn' | 'info' | 'debug';
export const DESKTOP_LEVELS: DesktopLevel[] = ['off', 'error', 'warn', 'info', 'debug'];
/** What each insight on the Admin Center's pages needs. */
export type InsightId = 'sessions' | 'tools' | 'clients' | 'firstToken' | 'repositories' | 'desktopApp';

export interface InsightSettingInfo {
  id: InsightSettingId;
  label: string;
  /** What turning it on adds, in a sentence. */
  adds: string;
  /** What leaves people's devices with it on. */
  leaves: string;
  /** The native keys it writes, as config paths. */
  keys: string[];
  /** Where people's clients pick it up. */
  reaches: string;
  unlocks: InsightId[];
  /** Needs `events` on to show anything (its data rides on the events). */
  needsEvents: boolean;
}
export const INSIGHT_SETTINGS: InsightSettingInfo[] = [
  { id: 'events', label: 'Request events', needsEvents: false,
    adds: 'One event per model request and tool call from Claude Code, the Agent SDK, Desktop’s Code tab and Cowork: session, which subagent sent it, time to first token, tools used and their outcome.',
    leaves: 'Event names, counts, durations, token counts, tool names. Never prompt or response text, commands, file paths or tool inputs: those stay on the device, and the collector removes them if a client sends them anyway.',
    keys: ['telemetry.forward_to[collector].logs'], reaches: 'Claude Code at its next settings check (within an hour) or restart; Desktop within 10 minutes',
    unlocks: ['sessions', 'tools', 'firstToken'] },
  { id: 'clientNames', label: 'Client name and version', needsEvents: false,
    adds: 'Which app sent each request (terminal, VS Code, Agent SDK, Desktop’s Code tab, Cowork) and its version, on events and on the usage metrics.',
    leaves: 'The app’s entry point name and version number.',
    keys: ['Everyone policy · env.OTEL_METRICS_INCLUDE_ENTRYPOINT', 'Everyone policy · env.OTEL_METRICS_INCLUDE_VERSION'],
    reaches: 'Claude Code at its next settings check or restart', unlocks: ['clients'] },
  { id: 'repositories', label: 'Repository names', needsEvents: false,
    adds: 'Which repository each Claude Code session works in, so usage can be grouped by repository.',
    leaves: 'The repository’s URL and name, from its origin remote. No file contents.',
    keys: ['Everyone policy · env.OTEL_METRICS_INCLUDE_REPOSITORY'], reaches: 'Claude Code at its next settings check or restart', unlocks: ['repositories'] },
  { id: 'desktopEvents', label: 'Claude Desktop app events', needsEvents: true,
    adds: 'Claude Desktop’s own records at this level and above: errors, and at info its skill scans, data imports and Cowork VM security-software installs.',
    leaves: 'Event names and outcomes. A skill scan’s record includes the model’s short summary of the skill.',
    keys: ['Everyone policy · desktop.otlpDesktopLogLevel'], reaches: 'Claude Desktop within 10 minutes', unlocks: ['desktopApp'] },
  { id: 'content', label: 'Content capture', needsEvents: false,
    adds: 'Kept off. With events on, the Admin Center sets these to 0 for everyone, so prompts, responses, tool details and raw request bodies never leave devices.',
    leaves: 'Nothing.',
    keys: ['Everyone policy · env.OTEL_LOG_USER_PROMPTS = 0', 'env.OTEL_LOG_ASSISTANT_RESPONSES = 0', 'env.OTEL_LOG_TOOL_DETAILS = 0', 'env.OTEL_LOG_RAW_API_BODIES = 0'],
    reaches: 'Claude Code at its next settings check or restart', unlocks: [] },
];
export const INSIGHT_LABEL: Record<InsightId, string> = {
  sessions: 'Sessions', tools: 'Tools used', clients: 'Client and version', firstToken: 'Time to first token', repositories: 'Repositories', desktopApp: 'Desktop app events',
};
/** Which settings an insight needs, all of them on. */
export const NEEDS: Record<InsightId, InsightSettingId[]> = {
  sessions: ['events'], tools: ['events'], firstToken: ['events'], clients: ['events', 'clientNames'], repositories: ['events', 'repositories'], desktopApp: ['events', 'desktopEvents'],
};

export const ENV = {
  entrypoint: 'OTEL_METRICS_INCLUDE_ENTRYPOINT', version: 'OTEL_METRICS_INCLUDE_VERSION', repository: 'OTEL_METRICS_INCLUDE_REPOSITORY',
} as const;
/** Claude Code's content switches. "0" in the Everyone policy wins over anything set on a device. */
export const CONTENT_ENV = ['OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_TOOL_DETAILS', 'OTEL_LOG_RAW_API_BODIES'] as const;
/** The destination that is the collector in the gateway task (the only one whose events the Admin Center stores). */
export const COLLECTOR_URL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;

export interface InsightValues {
  events: boolean; clientNames: boolean; repositories: boolean; desktopEvents: DesktopLevel;
  /** All four content switches are "0" in the Everyone policy. */
  contentLocked: boolean;
}
export interface InsightReading {
  values: InsightValues;
  /** Things that stop a setting from being changed here, by setting. */
  blocked: Partial<Record<InsightSettingId, string>>;
  /** Group policies that set the same key another way: their people don't get the Everyone value. */
  overrides: Array<{ setting: InsightSettingId; policy: string; key: string; value: string }>;
  /** A policy that turns content capture on (prompts, responses, tool details) somewhere. */
  contentOn: Array<{ policy: string; key: string }>;
  /** The Everyone policy's index, or -1. */
  baseIndex: number;
}
const envOf = (p: RawPolicy | undefined): Dict => (p && isObj(p.cli) && isObj(p.cli.env) ? p.cli.env : {});
const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
const label = (p: RawPolicy) => p.name?.trim() || (p.match.groups?.length ? `groups: ${p.match.groups.join(', ')}` : p.match.email_domain ? `email domain: ${p.match.email_domain}` : 'Everyone (base)');

export function readInsights(t: RawTelemetry, policies: RawPolicy[]): InsightReading {
  const baseIndex = policies.findIndex(isBase);
  const base = baseIndex >= 0 ? policies[baseIndex] : undefined;
  const env = envOf(base);
  const collector = (t.forward_to ?? []).find((d) => COLLECTOR_URL.test(d.url));
  const level = str(isObj(base?.desktop) ? (base!.desktop as Dict).otlpDesktopLogLevel : undefined);
  const values: InsightValues = {
    events: collector?.logs === true,
    clientNames: str(env[ENV.entrypoint]) === 'true' && str(env[ENV.version]) === 'true',
    repositories: str(env[ENV.repository]) === 'true',
    desktopEvents: (DESKTOP_LEVELS as string[]).includes(level ?? '') ? (level as DesktopLevel) : 'error',
    contentLocked: CONTENT_ENV.every((k) => str(env[k]) === '0'),
  };
  const blocked: InsightReading['blocked'] = {};
  if (!collector) blocked.events = 'gateway.yaml has no telemetry destination for the collector in the gateway task (http://localhost:4318).';
  if (!base) for (const id of ['clientNames', 'repositories', 'desktopEvents', 'content'] as const) blocked[id] = 'There is no Everyone (base) policy (match: {}) to set it in. Add one on Policies first.';
  else if (!isObj(base.desktop)) blocked.desktopEvents = 'The Everyone policy has no desktop block, so Claude Desktop isn’t set up through the gateway.';
  const overrides: InsightReading['overrides'] = [], contentOn: InsightReading['contentOn'] = [];
  const want: Array<[InsightSettingId, string, string]> = [['clientNames', ENV.entrypoint, values.clientNames ? 'true' : ''], ['clientNames', ENV.version, values.clientNames ? 'true' : ''], ['repositories', ENV.repository, values.repositories ? 'true' : '']];
  policies.forEach((p, i) => {
    const e = envOf(p);
    for (const k of CONTENT_ENV) if (str(e[k]) && str(e[k]) !== '0') contentOn.push({ policy: label(p), key: `env.${k}` });
    const cc = isObj(p.desktop) ? (p.desktop as Dict).otlpContentCapture : undefined;
    if (Array.isArray(cc) && cc.length) contentOn.push({ policy: label(p), key: 'desktop.otlpContentCapture' });
    if (i === baseIndex) return;
    for (const [setting, key, v] of want) if (str(e[key]) !== undefined && str(e[key]) !== (v || str(env[key]))) overrides.push({ setting, policy: label(p), key: `env.${key}`, value: String(e[key]) });
    const pl = isObj(p.desktop) ? str((p.desktop as Dict).otlpDesktopLogLevel) : undefined;
    if (pl !== undefined && pl !== values.desktopEvents) overrides.push({ setting: 'desktopEvents', policy: label(p), key: 'desktop.otlpDesktopLogLevel', value: pl });
  });
  return { values, blocked, overrides, contentOn, baseIndex };
}

/**
 * The telemetry block and policy list with `want` applied. Only the collector destination's `logs` and the Everyone
 * policy's env / desktop keys change; every other key keeps its value. Turning events on also sets the content
 * switches to "0" (they stay at "0" when events go off again: harmless, and turning content on is a separate decision).
 */
export function applyInsights(t: RawTelemetry, policies: RawPolicy[], want: Partial<InsightValues>): { telemetry: RawTelemetry; policies: RawPolicy[] } {
  const telemetry: RawTelemetry = { ...t, forward_to: (t.forward_to ?? []).map((d) => (COLLECTOR_URL.test(d.url) && want.events !== undefined ? { ...d, logs: want.events } : d)) };
  const baseIndex = policies.findIndex(isBase);
  if (baseIndex < 0) return { telemetry, policies };
  const base = policies[baseIndex];
  const cli: Dict = isObj(base.cli) ? { ...base.cli } : {};
  const env: Dict = isObj(cli.env) ? { ...(cli.env as Dict) } : {};
  const set = (k: string, on: boolean | undefined) => { if (on === undefined) return; if (on) env[k] = 'true'; else delete env[k]; };
  set(ENV.entrypoint, want.clientNames); set(ENV.version, want.clientNames); set(ENV.repository, want.repositories);
  if (want.events === true || want.contentLocked === true) for (const k of CONTENT_ENV) env[k] = '0';
  const next: RawPolicy = { ...base };
  if (Object.keys(env).length) next.cli = { ...cli, env }; else if (isObj(base.cli)) { const { env: _e, ...rest } = cli; next.cli = Object.keys(rest).length ? rest : undefined; if (!next.cli) delete next.cli; }
  if (want.desktopEvents !== undefined && isObj(base.desktop)) {
    const desktop: Dict = { ...(base.desktop as Dict) };
    if (want.desktopEvents === 'error') delete desktop.otlpDesktopLogLevel; else desktop.otlpDesktopLogLevel = want.desktopEvents;
    next.desktop = desktop;
  }
  const out = [...policies]; out[baseIndex] = next;
  return { telemetry, policies: out };
}

/* ---------- what the API reports (GET /insights/status) ---------- */
/** off: not in the running config. saved: on in the saved config, not built and deployed. waiting: running, nothing
 *  received yet. on: running and data arriving. turningOff: saved off, the running config still has it. */
export type SettingState = 'off' | 'saved' | 'waiting' | 'on' | 'turningOff';
export interface InsightStatus {
  /** Can the admin change settings here (managed or local editing on, and the caller is the admin)? */
  editable: boolean;
  /** Why not, when not. */
  editableReason?: string;
  /** The collector's log group exists (the gateway stack has the client-events pipeline). */
  storage: { ready: boolean; logGroup: string; reason?: string };
  saved: InsightReading;
  running: InsightReading | null;
  /** The running config version and when it was deployed (null: not known, e.g. local mode). */
  runningVersion: { versionId: string | null; deployedAt: string | null; latest: boolean } | null;
  settings: Record<InsightSettingId, { state: SettingState; since: string | null }>;
  /** Events received in the last 24 hours, by event name, and when the newest arrived; how many carry a client name
   *  or a repository, and how many are Claude Desktop's own records. */
  arriving: { total: number; byEvent: Record<string, number>; people: number; last: string | null; withClient: number; withRepo: number; desktop: number } | null;
  insights: Record<InsightId, { ready: boolean; missing: InsightSettingId[] }>;
}
