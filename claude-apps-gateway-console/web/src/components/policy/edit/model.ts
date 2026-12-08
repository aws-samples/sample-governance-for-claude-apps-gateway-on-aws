// How each control is edited: input kind, allowed values and per-item validation (the same rules as
// shared/policyEdit.ts). Plus helpers that read and write a control's value on a RawPolicy.
import { BUILTIN_TOOLS, PERMISSION_MODES, RE, type RawPolicy } from '@shared/policyEdit';
import type { ConfigResp } from '@/lib/api';
import type { LintContext } from '@shared/policyEdit';
import { CONTROLS, type Control } from '../controls';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);

export interface Choice { value: string; label: string; hint?: string }
export type InputKind =
  | { kind: 'tri'; on?: string; off?: string; onHint?: string; offHint?: string }
  | { kind: 'disable' }
  | { kind: 'models' }
  | { kind: 'list'; placeholder: string; check: (item: string) => string | null; suggestions?: string[]; warnEach?: (item: string) => string | null }
  | { kind: 'rules'; variant: 'allow' | 'ask' | 'deny' | 'desktop'; suggestions?: string[] }
  | { kind: 'mcp'; client: 'desktop' | 'code' }
  | { kind: 'marketplaces' }
  | { kind: 'folders' }
  | { kind: 'sandboxPaths' }
  | { kind: 'hooks' }
  | { kind: 'statusLine' }
  | { kind: 'enum'; choices: Choice[] }
  | { kind: 'number'; min: number; max?: number; unit?: string }
  | { kind: 'text'; placeholder: string; check: (v: string) => string | null; mono?: boolean }
  | { kind: 'banner' }
  | { kind: 'toolPolicy' }
  | { kind: 'env' }
  | { kind: 'costTag' }
  | { kind: 'flag1' }
  | { kind: 'json'; example: unknown; shape: 'object' | 'array' | 'string-or-object' };

const host = (h: string) => (!RE.host.test(h) || h.startsWith('*:') ? `"${h}" isn't a valid host. Use host, *.domain or *, with an optional :port.` : null);
const domainPattern = (h: string) => (/^(\*\.)?[a-z0-9.-]+$/i.test(h) ? null : `"${h}" isn't a domain. Use example.com or *.example.com.`);
const https = (v: string) => (RE.https.test(v) ? null : 'Use an HTTPS URL.');
const RULE_SUGGESTIONS = ['Bash', 'Read', 'Edit', 'WebFetch', 'WebSearch', 'Bash(rm -rf *)', 'Bash(git push *)', 'Read(./.env)', 'Read(./secrets/**)', 'WebFetch(domain:example.com)'];

/** Input for a control key. Anything not listed is edited as validated JSON (advanced). */
export const INPUTS: Record<string, InputKind> = {
  'cli.availableModels': { kind: 'models' },
  'cli.enforceAvailableModels': { kind: 'tri', onHint: '"Default" stays inside the list', offHint: '"Default" may pick a model the gateway rejects' },
  'desktop.modelDiscoveryEnabled': { kind: 'tri' },
  'cli.permissions.allow': { kind: 'rules', variant: 'allow', suggestions: RULE_SUGGESTIONS },
  'cli.permissions.ask': { kind: 'rules', variant: 'ask', suggestions: RULE_SUGGESTIONS },
  'cli.permissions.deny': { kind: 'rules', variant: 'deny', suggestions: RULE_SUGGESTIONS },
  'cli.permissions.defaultMode': { kind: 'enum', choices: PERMISSION_MODES.map((m) => ({ value: m, label: ({ default: 'Manual (default)', acceptEdits: 'Accept edits', plan: 'Plan', auto: 'Auto', dontAsk: "Don't ask", bypassPermissions: 'Bypass permissions' } as Record<string, string>)[m] ?? m, hint: ({ default: 'Asks on first use of each tool', acceptEdits: 'Accepts file edits without asking', plan: 'Read-only planning; no edits or commands', auto: 'Claude decides which actions need approval', dontAsk: 'Denies anything not pre-approved instead of asking', bypassPermissions: 'Skips every permission prompt' } as Record<string, string>)[m] })) },
  'cli.permissions.disableBypassPermissionsMode': { kind: 'disable' },
  'cli.allowManagedPermissionRulesOnly': { kind: 'tri', onHint: 'Only this policy\'s rules apply', offHint: 'User and project rules merge in' },
  'desktop.disabledBuiltinTools': { kind: 'rules', variant: 'desktop', suggestions: BUILTIN_TOOLS },
  'desktop.builtinToolPolicy': { kind: 'toolPolicy' },
  'desktop.autoModeEnabled': { kind: 'tri' },
  'cli.allowManagedHooksOnly': { kind: 'tri' },
  'cli.allowManagedReadPathsOnly': { kind: 'tri' },
  'cli.sandbox.network.allowedDomains': { kind: 'list', placeholder: 'example.com or *.example.com', check: domainPattern },
  'cli.allowManagedNetworkDomainsOnly': { kind: 'tri' },
  'desktop.coworkEgressAllowedHosts': { kind: 'list', placeholder: 'registry.npmjs.org, *.example.com, or *', check: host, warnEach: (h) => (h === '*' ? '"*" turns the Cowork network sandbox off.' : null) },
  'desktop.sshHostAllowlist': { kind: 'list', placeholder: 'build.example.com', check: (h) => (h === '*' || RE.host.test(h) ? null : `"${h}" isn't a hostname.`), warnEach: (h) => (h === '*' ? '"*" allows SSH to any host.' : null) },
  'cli.allowManagedMcpServersOnly': { kind: 'tri' },
  'desktop.isLocalDevMcpEnabled': { kind: 'tri', on: 'Allowed', off: 'Blocked' },
  'cli.strictKnownMarketplaces': { kind: 'json', example: [{ source: 'github', repo: 'example-org/plugins' }], shape: 'array' },
  'desktop.userPluginUploadsEnabled': { kind: 'tri', on: 'Allowed', off: 'Blocked' },
  'desktop.isDesktopExtensionEnabled': { kind: 'tri', on: 'Allowed', off: 'Blocked' },
  'desktop.isDesktopExtensionSignatureRequired': { kind: 'tri' },
  'cli.env': { kind: 'env' },
  'cli.parentSettingsBehavior': { kind: 'enum', choices: [{ value: 'merge', label: 'merge', hint: 'Desktop-launched Code sessions also take the parent settings (needs MDM too)' }] },
  'cli.apiKeyHelper': { kind: 'text', placeholder: '/usr/local/bin/get-key', check: (v) => (v.trim() ? null : 'Enter a command.'), mono: true },
  'cli.statusLine': { kind: 'statusLine' },
  'desktop.chatTabEnabled': { kind: 'tri', on: 'Shown', off: 'Hidden' },
  'desktop.coworkTabEnabled': { kind: 'tri', on: 'Shown', off: 'Hidden' },
  'desktop.isClaudeCodeForDesktopEnabled': { kind: 'tri', on: 'Shown', off: 'Hidden' },
  'desktop.banner': { kind: 'banner' },
  'desktop.chatAdvancedFileAnalysisEnabled': { kind: 'tri' },
  'desktop.builtinBrowserEnabled': { kind: 'tri' },
  'desktop.scheduledTasksEnabled': { kind: 'tri' },
  'desktop.skillCreationEnabled': { kind: 'tri', on: 'Allowed', off: 'Blocked' },
  'desktop.disableDeploymentModeChooser': { kind: 'tri', on: 'Hidden', off: 'Shown' },
  'desktop.disableAutoUpdates': { kind: 'tri', on: 'Updates off', off: 'Updates on' },
  'desktop.chatSessionRetentionDays': { kind: 'number', min: 1, max: 3650, unit: 'days' },
  'desktop.coworkSessionRetentionDays': { kind: 'number', min: 1, max: 3650, unit: 'days' },
  'desktop.codeSessionRetentionDays': { kind: 'number', min: 1, max: 3650, unit: 'days' },
  'desktop.sessionRetentionHold': { kind: 'tri' },
  'desktop.inferenceMaxTokensPerWindow': { kind: 'number', min: 1, unit: 'tokens' },
  'desktop.inferenceTokenWindowHours': { kind: 'number', min: 1, max: 720, unit: 'hours' },
  'desktop.disableBypassPermissionsMode': { kind: 'tri', on: 'Blocked', off: 'Allowed' },
  'desktop.blockReadsOutsideWorkingDirectories': { kind: 'tri', on: 'Blocked', off: 'Allowed' },
  'desktop.sshClientPath': { kind: 'text', placeholder: '/usr/bin/ssh', check: (v) => (/^(\/|[A-Za-z]:\\)/.test(v) ? null : 'Use an absolute path.'), mono: true },
  'desktop.configRecheckIntervalMinutes': { kind: 'number', min: 1, unit: 'minutes' },
  'extra.serve_to_desktop': { kind: 'tri', on: 'Sent', off: 'Not sent' },
  'cli.env.OTEL_RESOURCE_ATTRIBUTES': { kind: 'costTag' },
  'cli.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA': { kind: 'flag1' },
  'cli.env.OTEL_EXPORTER_OTLP_ENDPOINT': { kind: 'text', placeholder: 'https://otel.example.com', check: https, mono: true },
  'cli.env.OTEL_EXPORTER_OTLP_PROTOCOL': { kind: 'enum', choices: [{ value: 'http/protobuf', label: 'http/protobuf', hint: 'The gateway default' }, { value: 'http/json', label: 'http/json', hint: 'Desktop follows this one' }, { value: 'grpc', label: 'grpc' }] },
  'desktop.disableNonessentialTelemetry': { kind: 'tri', on: 'Not sent', off: 'Sent' },
  'desktop.disableEssentialTelemetry': { kind: 'tri', on: 'Not sent', off: 'Sent' },
  'desktop.disableNonessentialServices': { kind: 'tri', on: 'Off', off: 'On' },
  'desktop.autoUpdaterEnforcementHours': { kind: 'number', min: 1, max: 72, unit: 'hours' },
  'desktop.deploymentDisplayName': { kind: 'text', placeholder: 'Acme Claude', check: (v) => (v.length > 60 ? 'At most 60 characters.' : null) },
  'desktop.deploymentDisplaySubtitle': { kind: 'text', placeholder: 'Clinical pilot', check: () => null },
  'desktop.endUserAttribution': { kind: 'tri', on: 'Shown', off: 'Hidden' },
  // Structured objects: validated JSON with an example (the forms come later).
  'cli.hooks': { kind: 'hooks' },
  'cli.sandbox.filesystem': { kind: 'sandboxPaths' },
  'desktop.allowedWorkspaceFolders': { kind: 'folders' },
  'cli.managedMcpServers': { kind: 'mcp', client: 'code' },
  'desktop.managedMcpServers': { kind: 'mcp', client: 'desktop' },
  'cli.allowedMcpServers': { kind: 'json', example: [{ serverName: 'docs' }, { serverUrl: 'https://*.example.com/*' }], shape: 'array' },
  'cli.deniedMcpServers': { kind: 'json', example: [{ serverName: 'filesystem' }], shape: 'array' },
  'desktop.allowedPluginMarketplaces': { kind: 'marketplaces' },
};
export const inputFor = (c: Control): InputKind => INPUTS[c.key] ?? { kind: 'json', example: {}, shape: 'string-or-object' };

/* ---------- reading and writing a control on a raw policy ---------- */

/** OTEL_* and telemetry keys that have their own controls; "Environment" edits the rest of cli.env. */
const OWN_ENV = new Set(CONTROLS.filter((c) => c.key.startsWith('cli.env.')).map((c) => c.key.slice(8)));
const TELEMETRY_ENV = /^(OTEL_|CLAUDE_CODE_ENABLE_TELEMETRY$)/;
const plainEnv = (env: Dict) => Object.fromEntries(Object.entries(env).filter(([k]) => !OWN_ENV.has(k) && !TELEMETRY_ENV.test(k)));

export function getValue(p: RawPolicy, key: string): unknown {
  if (key === 'cli.env') { const env = isObj(p.cli?.env) ? (p.cli!.env as Dict) : {}; const own = plainEnv(env); return Object.keys(own).length ? own : undefined; }
  const [head, ...rest] = key.split('.');
  let v: unknown = head === 'cli' ? p.cli : head === 'extra' ? p.extra : p.desktop;
  for (const k of rest) { if (!isObj(v)) return undefined; v = v[k]; }
  return v;
}

/** Copy of `p` with the control set to `value` (undefined removes it). Empty parent objects are pruned. */
export function setValue(p: RawPolicy, key: string, value: unknown): RawPolicy {
  const out: RawPolicy = structuredClone(p);
  if (key === 'cli.env') {
    const env = isObj(out.cli?.env) ? (out.cli!.env as Dict) : {};
    const kept = Object.fromEntries(Object.entries(env).filter(([k]) => OWN_ENV.has(k) || TELEMETRY_ENV.test(k)));
    const next = { ...kept, ...(isObj(value) ? value : {}) };
    return setValue(out, 'cli.__env', Object.keys(next).length ? next : undefined);
  }
  const parts = key.replace('cli.__env', 'cli.env').split('.');
  const head = parts.shift()!;
  // Policy-level keys (serve_to_desktop) are flat: set or remove one key of `extra`, dropping `extra` when empty.
  if (head === 'extra') {
    const extra = { ...(out.extra ?? {}) };
    if (value === undefined) delete extra[parts[0]]; else extra[parts[0]] = value;
    if (Object.keys(extra).length) out.extra = extra; else delete out.extra;
    return out;
  }
  if (head === 'desktop' && out.desktop == null) { if (value === undefined) return out; out.desktop = {}; }
  if (head === 'cli' && !out.cli) out.cli = {};
  const root = (head === 'cli' ? out.cli : out.desktop) as Dict;
  const chain: Dict[] = [root];
  let cur = root;
  for (const k of parts.slice(0, -1)) { if (!isObj(cur[k])) cur[k] = {}; cur = cur[k] as Dict; chain.push(cur); }
  const last = parts[parts.length - 1];
  if (value === undefined) delete cur[last]; else cur[last] = value;
  // Prune empty containers bottom-up (but keep an empty desktop: {}, which still opts Desktop in).
  for (let i = chain.length - 1; i > 0; i--) if (!Object.keys(chain[i]).length) delete chain[i - 1][parts[i - 1]];
  if (out.cli && !Object.keys(out.cli).length) delete out.cli;
  return out;
}

/** Cost tag (team.id) inside OTEL_RESOURCE_ATTRIBUTES, leaving the other attributes alone. */
export function costTagOf(attrs: unknown): string { return /(?:^|,)\s*team\.id=([^,]*)/.exec(String(attrs ?? ''))?.[1]?.trim() ?? ''; }
export function withCostTag(attrs: unknown, tag: string): string | undefined {
  const rest = String(attrs ?? '').split(',').map((s) => s.trim()).filter((s) => s && !s.startsWith('team.id='));
  const all = tag.trim() ? [`team.id=${tag.trim()}`, ...rest] : rest;
  return all.length ? all.join(',') : undefined;
}

/** `gatewayVersion`: the version the draft will ship on (the next build's), the same one the API lints against. */
export function lintContext(config: ConfigResp, gatewayVersion: string | null): LintContext {
  return { modelIds: config.models.map((m) => m.id), gatewayVersion, tracesDestination: config.telemetry.forward_to.some((d) => d.traces), upstreamNames: config.upstreams.map((u) => String((u as Dict).name ?? (u as Dict).provider ?? '')), bedrockUpstream: config.upstreams.some((u) => (u as Dict).provider === 'bedrock'), underCode: config.policies.some((p) => p.underCode === true) };
}

/** The control a change key belongs to (deepest catalog key that prefixes it). */
export function controlForKey(key: string | null): Control | undefined {
  if (!key) return undefined;
  if (key.startsWith('cli.env.') && !CONTROLS.some((c) => c.key === key)) return CONTROLS.find((c) => c.key === 'cli.env');
  return [...CONTROLS].sort((a, b) => b.key.length - a.key.length).find((c) => key === c.key || key.startsWith(c.key + '.'));
}

/** Readable value for review lists. */
export function fmtValue(v: unknown): string {
  if (v === undefined) return 'not configured';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(', ') : '(empty list)';
  if (isObj(v)) return JSON.stringify(v);
  return String(v);
}
