import type { Enforcement, Policy } from '@shared/types';

/**
 * The policy control catalog: every per-policy key the console explains, grouped the way Claude Desktop and
 * Claude Code organise their own settings. Client defaults are checked against the Desktop configuration reference
 * and the Claude Code settings, permissions and gateway config references. Gateway-wide keys (oidc, access_control, telemetry.forward_to)
 * are deliberately absent: they are the same for every policy.
 */
export type GroupId = 'access' | 'tools' | 'connectors' | 'runtime' | 'desktop' | 'telemetry';
export type Client = 'desktop' | 'code' | 'both';
export type Merge = 'replace' | 'union' | 'shallow' | 'restrictive';

export const GROUPS: Array<{ id: GroupId; label: string; clients: string; blurb: string }> = [
  { id: 'access', label: 'Access & models', clients: 'Desktop and Claude Code', blurb: 'model allowlist checked by the gateway on every request' },
  { id: 'tools', label: 'Tools & permissions', clients: 'Claude Code, plus Desktop where noted', blurb: 'what Claude may do on the machine: tool rules, modes, files and network reach' },
  { id: 'connectors', label: 'Connectors', clients: 'Desktop and Claude Code', blurb: 'MCP servers, plugins and Desktop extensions, applied on the device' },
  { id: 'runtime', label: 'Claude Code runtime', clients: 'Claude Code only', blurb: 'environment and helpers for Claude Code sessions' },
  { id: 'desktop', label: 'Claude Desktop app', clients: 'Desktop only', blurb: "the desktop: block makes the gateway serve Desktop's config" },
  { id: 'telemetry', label: 'Telemetry & cost attribution', clients: 'Claude Code, plus Desktop for encoding', blurb: 'cost tag, traces and export for this group; destinations are gateway-wide' },
];

export interface Control {
  /** Dotted path from the policy root: `cli.permissions.deny`, `desktop.banner`, `cli.env.OTEL_RESOURCE_ATTRIBUTES`. */
  key: string;
  group: GroupId;
  label: string;
  client: Client;
  /** Delivery: B = /user/bootstrap (Desktop), M = /managed/settings (Claude Code). */
  channel: 'B' | 'M' | 'M + B';
  enforcement: Enforcement;
  /** Can the user override it on the device? */
  override: string;
  merge: Merge;
  mergeNote?: string;
  /** Client default, only as the docs state it. */
  def: string;
  /** Rows that render together in "What this policy changes" (e.g. the three Desktop tabs). */
  row?: string;
  /** Prompts each user before it applies (Claude Code approval dialog / Desktop consent). */
  asks?: boolean;
  /** Needs validation against the pinned gateway before it can be relied on. */
  gateUnknown?: boolean;
  /** Doc-stated minimum gateway version; below it the key fails boot, so it's shown locked. */
  minGateway?: string;
}

const C = (c: Control) => c;
export const CONTROLS: Control[] = [
  // Access & models
  C({ key: 'cli.availableModels', group: 'access', label: 'Models offered', client: 'both', channel: 'M + B', enforcement: 'server', override: 'No: the gateway rejects any other model with a 400', merge: 'replace', mergeNote: "a group's list replaces the base list", def: 'every catalog model' }),
  C({ key: 'cli.enforceAvailableModels', group: 'access', label: 'Keep "Default" inside the list', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'replace', def: 'off: "Default" may resolve outside the list' }),
  C({ key: 'desktop.modelDiscoveryEnabled', group: 'access', label: 'Model discovery', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)' }),
  // Tools & permissions
  C({ key: 'cli.permissions.allow', group: 'tools', label: 'Pre-approved tools', client: 'code', channel: 'M', enforcement: 'device', override: 'User allow rules still merge unless locked', merge: 'replace', def: 'none set: Claude Code prompts on first use of each tool' }),
  C({ key: 'cli.permissions.ask', group: 'tools', label: 'Always ask', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'union', def: 'none set' }),
  C({ key: 'cli.permissions.deny', group: 'tools', label: 'Denied tools', client: 'both', channel: 'M + B', enforcement: 'device', override: 'No: deny beats any user allow', merge: 'union', mergeNote: 'bare tool names also disable the tool in Desktop; scoped rules reach Claude Code only', def: 'none set' }),
  C({ key: 'cli.permissions.defaultMode', group: 'tools', label: 'Starting permission mode', client: 'code', channel: 'M', enforcement: 'device', override: 'User can switch modes in a session', merge: 'replace', def: 'built-in starting mode for the client version' }),
  C({ key: 'cli.permissions.disableBypassPermissionsMode', group: 'tools', label: 'Bypass mode (Claude Code)', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'replace', def: 'unset: bypass mode allowed' }),
  C({ key: 'cli.allowManagedPermissionRulesOnly', group: 'tools', label: 'Only managed permission rules', client: 'code', channel: 'M', enforcement: 'device', override: 'Closes user allow room', merge: 'replace', def: 'unset: user and project rules merge' }),
  C({ key: 'desktop.disabledBuiltinTools', group: 'tools', label: 'Desktop disabled tools', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'union', mergeNote: 'base ∪ policy ∪ bare names from permissions.deny', def: 'nothing disabled' }),
  C({ key: 'desktop.builtinToolPolicy', group: 'tools', label: 'Desktop tool policy', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'restrictive', mergeNote: "a base value other than allow can't be relaxed", def: 'allow per tool' }),
  C({ key: 'desktop.autoModeEnabled', group: 'tools', label: 'Auto mode (Desktop)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'offered in Code unless false; in Cowork only when true' }),
  C({ key: 'cli.hooks', group: 'tools', label: 'Managed hooks', client: 'code', channel: 'M', enforcement: 'device', override: 'User must approve, or the session exits', merge: 'union', def: 'none set', asks: true }),
  C({ key: 'cli.allowManagedHooksOnly', group: 'tools', label: 'Only managed hooks', client: 'code', channel: 'M', enforcement: 'device', override: 'Closes user room', merge: 'replace', def: 'unset' }),
  C({ key: 'cli.sandbox.filesystem', group: 'tools', label: 'Sandbox file paths', client: 'code', channel: 'M', enforcement: 'device', override: 'Locks close user room', merge: 'replace', def: 'unset' }),
  C({ key: 'cli.allowManagedReadPathsOnly', group: 'tools', label: 'Only managed read paths', client: 'code', channel: 'M', enforcement: 'device', override: 'Closes user room', merge: 'replace', def: 'unset' }),
  C({ key: 'desktop.allowedWorkspaceFolders', group: 'tools', label: 'Desktop workspace folders', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'unrestricted' }),
  C({ key: 'cli.sandbox.network.allowedDomains', group: 'tools', label: 'Sandbox allowed domains', client: 'both', channel: 'M + B', enforcement: 'device', override: 'Locks close user room', merge: 'replace', mergeNote: 'also becomes Cowork egress hosts unless desktop.coworkEgressAllowedHosts is set', def: 'unset' }),
  C({ key: 'cli.allowManagedNetworkDomainsOnly', group: 'tools', label: 'Only managed network domains', client: 'code', channel: 'M', enforcement: 'device', override: 'Closes user room', merge: 'replace', def: 'unset' }),
  C({ key: 'desktop.coworkEgressAllowedHosts', group: 'tools', label: 'Cowork egress hosts', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'derived from sandbox allowed domains, if set' }),
  C({ key: 'desktop.sshHostAllowlist', group: 'tools', label: 'SSH hosts (Desktop Code tab)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: "unset: SSH off unless the device's managed settings allow it" }),
  // Connectors
  C({ key: 'cli.managedMcpServers', group: 'connectors', label: 'Managed MCP servers (Claude Code)', client: 'code', channel: 'M', enforcement: 'device', override: 'Users can add their own unless locked', merge: 'replace', def: 'none set' }),
  C({ key: 'desktop.managedMcpServers', group: 'connectors', label: 'Managed MCP servers (Desktop)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'Users can add their own unless locked', merge: 'replace', def: 'none set', asks: true }),
  C({ key: 'cli.allowedMcpServers', group: 'connectors', label: 'Allowed MCP servers', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'replace', def: 'unset: no allowlist' }),
  C({ key: 'cli.deniedMcpServers', group: 'connectors', label: 'Denied MCP servers', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'union', def: 'none set' }),
  C({ key: 'cli.allowManagedMcpServersOnly', group: 'connectors', label: 'Only managed MCP servers', client: 'code', channel: 'M', enforcement: 'device', override: 'Closes user room', merge: 'replace', def: 'unset' }),
  C({ key: 'desktop.isLocalDevMcpEnabled', group: 'connectors', label: 'User-added local MCP servers', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)' }),
  C({ key: 'cli.strictKnownMarketplaces', group: 'connectors', label: 'Only known plugin marketplaces', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'replace', def: 'unset' }),
  C({ key: 'desktop.allowedPluginMarketplaces', group: 'connectors', label: 'Plugin marketplaces (Desktop)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'none set', asks: true }),
  C({ key: 'desktop.userPluginUploadsEnabled', group: 'connectors', label: 'User plugin uploads', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)' }),
  C({ key: 'desktop.isDesktopExtensionEnabled', group: 'connectors', label: 'Desktop extensions', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', row: 'extensions' }),
  C({ key: 'desktop.isDesktopExtensionSignatureRequired', group: 'connectors', label: 'Signed extensions only', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', row: 'extensions' }),
  // Claude Code runtime
  C({ key: 'cli.env', group: 'runtime', label: 'Environment (non-telemetry)', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'shallow', mergeNote: 'key by key', def: 'none set' }),
  C({ key: 'cli.parentSettingsBehavior', group: 'runtime', label: 'Settings inheritance for Desktop-launched Code', client: 'code', channel: 'M', enforcement: 'mdm', override: 'No', merge: 'replace', mergeNote: 'must also be set in MDM to take effect', def: "the device's MDM value decides" }),
  C({ key: 'extra.serve_to_desktop', group: 'runtime', label: 'Claude Code settings in Desktop sessions', client: 'both', channel: 'M', enforcement: 'server', override: 'No', merge: 'replace', mergeNote: 'a group policy inherits the base value unless it sets its own', def: 'not sent: from gateway 2.1.309, Cowork in Claude Desktop gets none of these settings', minGateway: '2.1.309' }),
  C({ key: 'cli.apiKeyHelper', group: 'runtime', label: 'API key helper', client: 'code', channel: 'M', enforcement: 'device', override: 'User must approve', merge: 'replace', def: 'unset', asks: true }),
  C({ key: 'cli.statusLine', group: 'runtime', label: 'Status line', client: 'code', channel: 'M', enforcement: 'device', override: 'User must approve', merge: 'replace', def: 'unset', asks: true }),
  // Claude Desktop app
  C({ key: 'desktop.chatTabEnabled', group: 'desktop', label: 'Chat', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'hidden unless true', row: 'tabs' }),
  C({ key: 'desktop.coworkTabEnabled', group: 'desktop', label: 'Cowork', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', row: 'tabs' }),
  C({ key: 'desktop.isClaudeCodeForDesktopEnabled', group: 'desktop', label: 'Code', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', row: 'tabs' }),
  C({ key: 'desktop.banner', group: 'desktop', label: 'Banner', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', mergeNote: 'replaced whole: a group that sets banner.text drops the base sub-keys, including enabled', def: 'no banner' }),
  C({ key: 'desktop.chatAdvancedFileAnalysisEnabled', group: 'desktop', label: 'Advanced file analysis', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off' }),
  C({ key: 'desktop.builtinBrowserEnabled', group: 'desktop', label: 'Built-in browser', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off', gateUnknown: true }),
  C({ key: 'desktop.scheduledTasksEnabled', group: 'desktop', label: 'Scheduled tasks', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', gateUnknown: true }),
  C({ key: 'desktop.skillCreationEnabled', group: 'desktop', label: 'User-created skills', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)' }),
  C({ key: 'desktop.disableDeploymentModeChooser', group: 'desktop', label: 'Hide claude.ai sign-in', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off' }),
  C({ key: 'desktop.disableAutoUpdates', group: 'desktop', label: 'Disable auto-updates', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off' }),
  C({ key: 'desktop.autoUpdaterEnforcementHours', group: 'desktop', label: 'Update deadline (hours)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)' }),
  C({ key: 'desktop.deploymentDisplayName', group: 'desktop', label: 'Display name', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: "Desktop's own provider label", row: 'branding' }),
  C({ key: 'desktop.deploymentDisplaySubtitle', group: 'desktop', label: 'Display subtitle', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'none', row: 'branding' }),
  C({ key: 'desktop.endUserAttribution', group: 'desktop', label: 'Show the signed-in person', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'on', row: 'branding' }),
  C({ key: 'desktop.disableNonessentialServices', group: 'desktop', label: 'Nonessential services', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off (services used)' }),
  C({ key: 'desktop.chatSessionRetentionDays', group: 'desktop', label: 'Chat retention (days)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'kept until the user deletes them', gateUnknown: true }),
  C({ key: 'desktop.coworkSessionRetentionDays', group: 'desktop', label: 'Cowork retention (days)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'kept until the user deletes them', gateUnknown: true }),
  C({ key: 'desktop.codeSessionRetentionDays', group: 'desktop', label: 'Code retention (days)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'kept until the user deletes them', gateUnknown: true }),
  C({ key: 'desktop.sessionRetentionHold', group: 'desktop', label: 'Legal hold', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', gateUnknown: true }),
  C({ key: 'desktop.inferenceMaxTokensPerWindow', group: 'desktop', label: 'Token soft cap', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', mergeNote: 'client-side soft cap, not a spend cap; needs inferenceTokenWindowHours too', def: 'client default (not documented)', row: 'tokencap' }),
  C({ key: 'desktop.inferenceTokenWindowHours', group: 'desktop', label: 'Token cap window (hours)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', row: 'tokencap' }),
  // Telemetry & cost attribution
  C({ key: 'cli.env.OTEL_RESOURCE_ATTRIBUTES', group: 'telemetry', label: 'Cost tag (team.id)', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'shallow', mergeNote: "Desktop never gets the policy's attributes, so Desktop usage can't be tagged per policy", def: 'none set' }),
  C({ key: 'cli.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA', group: 'telemetry', label: 'Traces for this group', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'shallow', mergeNote: 'collects nothing unless a gateway telemetry destination accepts traces', def: 'unset: no traces', asks: true }),
  C({ key: 'cli.env.OTEL_EXPORTER_OTLP_ENDPOINT', group: 'telemetry', label: 'Export directly to a collector', client: 'code', channel: 'M', enforcement: 'device', override: 'No', merge: 'shallow', mergeNote: 'skips the gateway relay', def: 'the gateway relay', asks: true }),
  C({ key: 'cli.env.OTEL_EXPORTER_OTLP_PROTOCOL', group: 'telemetry', label: 'Export encoding', client: 'both', channel: 'M + B', enforcement: 'device', override: 'No', merge: 'shallow', mergeNote: 'Desktop switches to http/json when set to that', def: 'http/protobuf (pushed by the gateway)' }),
  C({ key: 'desktop.disableNonessentialTelemetry', group: 'telemetry', label: 'Desktop telemetry to Anthropic', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off (telemetry sent)' }),
  C({ key: 'desktop.disableEssentialTelemetry', group: 'telemetry', label: 'Desktop crash reports to Anthropic', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off (reports sent)' }),
];

// Keys the gateway accepts only from 2.1.281 (config reference). Locked in the UI below that version.
CONTROLS.push(
  C({ key: 'desktop.disableBypassPermissionsMode', group: 'tools', label: 'Bypass mode (Desktop)', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'off: bypass mode allowed', minGateway: '2.1.281' }),
  C({ key: 'desktop.blockReadsOutsideWorkingDirectories', group: 'tools', label: 'Block reads outside working folders', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'client default (not documented)', minGateway: '2.1.281' }),
  C({ key: 'desktop.sshClientPath', group: 'tools', label: 'SSH client program', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: 'the first ssh on the user\'s PATH', minGateway: '2.1.281' }),
  C({ key: 'desktop.configRecheckIntervalMinutes', group: 'desktop', label: 'Config re-check interval', client: 'desktop', channel: 'B', enforcement: 'device', override: 'No', merge: 'replace', def: '10 minutes', minGateway: '2.1.281' }),
);

/** cli.env keys that have their own control; the rest count as "Environment (non-telemetry)". */
const ENV_CONTROLS = new Set(CONTROLS.filter((c) => c.key.startsWith('cli.env.')).map((c) => c.key.slice('cli.env.'.length)));
const TELEMETRY_ENV = /^(OTEL_|CLAUDE_CODE_ENABLE_TELEMETRY$)/;

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);

/** A control or change key as people read it in gateway.yaml: policy-level keys sit on the policy itself, without `extra.`. */
export const configPath = (key: string): string => key.replace(/^extra\./, '');

/** Value at a dotted control key in a policy's own (unmerged) cli/desktop blocks, or its policy-level `extra` keys. */
export function getKey(root: { cli: Dict; desktop: Dict | null; extra?: Dict }, key: string): unknown {
  const [head, ...rest] = key.split('.');
  let v: unknown = head === 'cli' ? root.cli : head === 'extra' ? root.extra : root.desktop;
  if (key === 'cli.env') {
    const env = isObj(root.cli.env) ? root.cli.env : {};
    const own = Object.fromEntries(Object.entries(env).filter(([k]) => !ENV_CONTROLS.has(k) && !TELEMETRY_ENV.test(k)));
    return Object.keys(own).length ? own : undefined;
  }
  for (const k of rest) { if (!isObj(v)) return undefined; v = v[k]; }
  return v;
}

export type Origin = 'set' | 'overrides' | 'adds' | 'inherited';
export interface SetControl { control: Control; value: unknown; origin: Origin; baseValue?: unknown }

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Controls this policy sets, and (for group policies) what it inherits from the base.
 * The base reports everything it sets as `set`. A group policy reports its own keys as
 * set / overrides (value differs from base) / adds (union list with extra entries), and base keys it
 * doesn't set as `inherited`.
 */
export function policyControls(p: Policy, base: Policy | null): SetControl[] {
  // Policy-level keys as each entry writes them (serve_to_desktop), so inheritance shows like any other key.
  const extraOf = (x: Policy): Dict => (x.serveToDesktopOwn !== undefined ? { serve_to_desktop: x.serveToDesktopOwn } : {});
  const own = { cli: p.cli ?? {}, desktop: p.desktop, extra: extraOf(p) };
  const b = base && !p.isCatchAll ? { cli: base.cli ?? {}, desktop: base.desktop, extra: extraOf(base) } : null;
  const out: SetControl[] = [];
  for (const c of CONTROLS) {
    const v = getKey(own, c.key);
    const bv = b ? getKey(b, c.key) : undefined;
    if (v !== undefined) {
      const origin: Origin = bv === undefined || same(v, bv) ? 'set' : c.merge === 'union' ? 'adds' : 'overrides';
      out.push({ control: c, value: v, origin, baseValue: bv });
    } else if (bv !== undefined) out.push({ control: c, value: bv, origin: 'inherited', baseValue: bv });
  }
  return out;
}

/** Keys the policy sets that the catalog doesn't explain, so nothing in gateway.yaml is hidden. */
export function uncataloguedKeys(p: Policy): string[] {
  const known = new Set(CONTROLS.map((c) => c.key));
  const out: string[] = [];
  const walk = (prefix: string, obj: unknown) => {
    if (!isObj(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      const path = `${prefix}.${k}`;
      if (known.has(path)) continue;
      if (path === 'cli.env') continue; // covered by cli.env + the env-specific controls
      const isPrefix = [...known].some((x) => x.startsWith(path + '.'));
      if (isPrefix && isObj(v)) walk(path, v); else out.push(path);
    }
  };
  walk('cli', p.cli); walk('desktop', p.desktop);
  return out;
}

/* ---------- descriptions, subgroups and reference links ---------- */
// One line each on what users experience, rephrased from the Desktop configuration reference and the
// Claude Code settings, permissions, MCP and gateway config references.

const DOCS = {
  desktop: 'https://claude.com/docs/third-party/claude-desktop/configuration',
  permissions: 'https://code.claude.com/docs/en/permissions',
  settings: 'https://code.claude.com/docs/en/settings',
  mcp: 'https://code.claude.com/docs/en/mcp',
  gateway: 'https://code.claude.com/docs/en/claude-apps-gateway-config',
} as const;
export const DOC_LABEL: Record<keyof typeof DOCS, string> = {
  desktop: 'Desktop configuration reference', permissions: 'Claude Code permissions', settings: 'Claude Code settings', mcp: 'Claude Code MCP', gateway: 'Gateway configuration reference',
};

const META: Record<string, [sub: string, desc: string]> = {
  'cli.availableModels': ['Models', 'The models people can pick in Desktop and Claude Code. The gateway rejects any other model with a 400. The first one is Claude Code\'s default; Desktop lists them in model catalog order and starts on the first.'],
  'cli.enforceAvailableModels': ['Models', 'Keeps Claude Code\'s "Default" choice inside the list, so sessions don\'t start on a model the gateway rejects.'],
  'desktop.modelDiscoveryEnabled': ['Models', 'Lets Desktop fill its model picker from the provider at launch instead of using only the list above.'],
  'cli.permissions.allow': ['Permission rules', 'Tools or commands Claude Code may use without asking. In a group policy this list replaces the base list.'],
  'cli.permissions.ask': ['Permission rules', 'Tools or commands Claude Code always asks about, even if a user allowed them.'],
  'cli.permissions.deny': ['Permission rules', 'Tools or commands Claude can never use. Deny beats any user allow rule. A bare tool name also turns the tool off in Desktop.'],
  'cli.allowManagedPermissionRulesOnly': ['Permission rules', 'Ignores permission rules from user and project settings, so only this policy\'s rules apply.'],
  'cli.permissions.defaultMode': ['Modes', 'The permission mode Claude Code sessions start in, such as Manual (ask on first use) or Plan.'],
  'cli.permissions.disableBypassPermissionsMode': ['Modes', 'Removes bypass-permissions mode and the --dangerously-skip-permissions flag from Claude Code.'],
  'desktop.autoModeEnabled': ['Modes', 'Offers Auto mode, where Claude decides which actions need approval. On in Code unless turned off; in Cowork only when on.'],
  'desktop.disabledBuiltinTools': ['Desktop tools', 'Built-in tools, or scoped rules such as Read(//**/.env), that Desktop\'s Cowork and Code sessions refuse.'],
  'desktop.builtinToolPolicy': ['Desktop tools', 'Per tool, whether Desktop asks before each call or allows it. A base "ask" can\'t be relaxed by a group policy.'],
  'cli.hooks': ['Hooks', 'Commands Claude Code runs on events such as before a tool call. Each user approves them once.'],
  'cli.allowManagedHooksOnly': ['Hooks', 'Ignores hooks from user and project settings, so only this policy\'s hooks run.'],
  'cli.sandbox.filesystem': ['Files & network', 'Paths sandboxed commands in Claude Code may read or write.'],
  'cli.allowManagedReadPathsOnly': ['Files & network', 'Ignores read paths from user and project settings.'],
  'desktop.allowedWorkspaceFolders': ['Files & network', 'Folders Claude may work in from Desktop. An empty list allows none; unset allows any.'],
  'cli.sandbox.network.allowedDomains': ['Files & network', 'Domains sandboxed commands may reach. Also becomes Cowork\'s egress list unless that\'s set separately.'],
  'cli.allowManagedNetworkDomainsOnly': ['Files & network', 'Ignores network domains from user and project settings.'],
  'desktop.coworkEgressAllowedHosts': ['Files & network', 'Hosts Cowork and Code tools may reach. Unset: only the gateway, so package installs and web fetches fail.'],
  'desktop.sshHostAllowlist': ['Files & network', 'SSH hosts users may connect to from Desktop\'s Code tab. "*" allows any host.'],
  'cli.managedMcpServers': ['MCP servers', 'Remote MCP servers given to everyone on this policy in Claude Code, alongside their own.'],
  'desktop.managedMcpServers': ['MCP servers', 'MCP servers pushed to Desktop: remote, local command, or built-in connectors. Local commands ask each user first.'],
  'cli.allowedMcpServers': ['MCP servers', 'Only these MCP servers may connect in Claude Code, by name or URL.'],
  'cli.deniedMcpServers': ['MCP servers', 'MCP servers Claude Code refuses, by name or URL. Adds to the base list.'],
  'cli.allowManagedMcpServersOnly': ['MCP servers', 'Ignores MCP servers users add themselves in Claude Code.'],
  'desktop.isLocalDevMcpEnabled': ['MCP servers', 'Whether Desktop users can add MCP servers that run on their own machine.'],
  'cli.strictKnownMarketplaces': ['Plugins', 'Limits Claude Code plugins to known marketplaces.'],
  'desktop.allowedPluginMarketplaces': ['Plugins', 'Plugin marketplaces shown in Desktop\'s Organization tab, and whether plugins install automatically.'],
  'desktop.userPluginUploadsEnabled': ['Plugins', 'Whether Desktop users can add their own plugins.'],
  'desktop.isDesktopExtensionEnabled': ['Desktop extensions', 'Whether users can install .dxt and .mcpb extensions in Desktop.'],
  'desktop.isDesktopExtensionSignatureRequired': ['Desktop extensions', 'Rejects extensions not signed by a trusted publisher.'],
  'cli.env': ['Environment', 'Environment variables set in every Claude Code session. Proxy and base-URL variables ask each user first.'],
  'cli.parentSettingsBehavior': ['Environment', 'How Code sessions launched from Desktop combine settings. Only takes effect when MDM sets it too.'],
  'cli.apiKeyHelper': ['Helpers', 'A command Claude Code runs to get credentials. Each user approves it.'],
  'cli.statusLine': ['Helpers', 'A command that draws Claude Code\'s status line. Each user approves it.'],
  'desktop.chatTabEnabled': ['Tabs', 'Shows the Chat tab. Hidden unless turned on.'],
  'desktop.coworkTabEnabled': ['Tabs', 'Shows the Cowork tab for longer tasks.'],
  'desktop.isClaudeCodeForDesktopEnabled': ['Tabs', 'Shows the Code tab, where Claude writes and runs code.'],
  'desktop.banner': ['Appearance', 'A banner across the top of Desktop that users can\'t dismiss. Up to 200 characters, optional colours and link.'],
  'desktop.chatAdvancedFileAnalysisEnabled': ['Features', 'Lets Claude run code in a local sandbox to read files like Excel and PowerPoint.'],
  'desktop.builtinBrowserEnabled': ['Features', 'Offers a built-in browser in Cowork and Code sessions.'],
  'desktop.scheduledTasksEnabled': ['Features', 'Allows scheduled tasks in Cowork and Code. Off hides the Scheduled page and stops existing tasks.'],
  'desktop.skillCreationEnabled': ['Features', 'Lets users create and upload their own skills.'],
  'desktop.disableDeploymentModeChooser': ['Features', 'Shows only this provider at sign-in, hiding the claude.ai option.'],
  'desktop.disableAutoUpdates': ['Updates', 'Stops Desktop updating itself. You then push new versions yourself.'],
  'desktop.autoUpdaterEnforcementHours': ['Updates', 'How long people can postpone a downloaded update before Desktop installs it (1–72 hours).'],
  'desktop.deploymentDisplayName': ['Appearance', 'Replaces the provider name in the sidebar footer, account menu and connection errors. Up to 60 characters.'],
  'desktop.deploymentDisplaySubtitle': ['Appearance', 'Optional detail shown after the display name in the account menu.'],
  'desktop.endUserAttribution': ['Appearance', 'Shows the signed-in person in the sidebar and account menu, and tags their telemetry with it.'],
  'desktop.disableNonessentialServices': ['Features', 'Turns off connector favicons, artifact previews, MCP Apps frames and the Linux spellcheck download.'],
  'desktop.chatSessionRetentionDays': ['Data retention & limits', 'Deletes chats after this many days without activity (1–3650).'],
  'desktop.coworkSessionRetentionDays': ['Data retention & limits', 'Deletes Cowork tasks after this many days without activity (1–3650).'],
  'desktop.codeSessionRetentionDays': ['Data retention & limits', 'Deletes Code sessions after this many days without activity (1–3650).'],
  'desktop.sessionRetentionHold': ['Data retention & limits', 'Legal hold: while on, the retention periods delete nothing.'],
  'desktop.inferenceMaxTokensPerWindow': ['Data retention & limits', 'A per-user soft cap counted by Desktop over the window below. Not a spend cap.'],
  'desktop.inferenceTokenWindowHours': ['Data retention & limits', 'Length of the token cap window, 1–720 hours. The cap does nothing without it.'],
  'desktop.disableBypassPermissionsMode': ['Modes', 'Removes bypass-permissions mode from Desktop\'s Code sessions and Cowork tasks, so Claude always follows the permission policy.'],
  'desktop.blockReadsOutsideWorkingDirectories': ['Files & network', 'Keeps Desktop\'s Code sessions from reading files outside their working folders.'],
  'desktop.sshClientPath': ['Files & network', 'Absolute path to the ssh program Desktop runs for SSH sessions.'],
  'desktop.configRecheckIntervalMinutes': ['Updates', 'How often Desktop re-checks its configuration while running.'],
  'extra.serve_to_desktop': ['Delivery', 'Sends this policy\'s Claude Code settings (deny rules, sandbox, MCP servers) to Cowork in Claude Desktop too. Desktop\'s Code tab applies them only when every policy is written under code:, which this setting doesn\'t change.'],
  'cli.env.OTEL_RESOURCE_ATTRIBUTES': ['Cost attribution', 'Tags Claude Code usage with team.id so cost can be split by team. Desktop usage can\'t be tagged per policy.'],
  'cli.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA': ['Signals', 'Sends traces from Claude Code. Collects nothing unless a gateway telemetry destination accepts traces.'],
  'cli.env.OTEL_EXPORTER_OTLP_ENDPOINT': ['Signals', 'Sends Claude Code telemetry straight to your collector instead of through the gateway.'],
  'cli.env.OTEL_EXPORTER_OTLP_PROTOCOL': ['Signals', 'The encoding telemetry is sent in. Desktop follows it when set to http/json.'],
  'desktop.disableNonessentialTelemetry': ['Signals', 'Stops Desktop sending product-usage analytics and diagnostic reports to Anthropic. No message content is sent either way.'],
  'desktop.disableEssentialTelemetry': ['Signals', 'Stops Desktop sending crash and performance reports to Anthropic. No message content is sent either way.'],
};

function docFor(key: string): keyof typeof DOCS {
  if (key.startsWith('desktop.')) return 'desktop';
  if (key.startsWith('cli.permissions.') || key === 'cli.allowManagedPermissionRulesOnly') return 'permissions';
  if (/Mcp/.test(key)) return 'mcp';
  if (key === 'cli.availableModels' || key === 'cli.enforceAvailableModels' || key.startsWith('cli.env.')) return 'gateway';
  return 'settings';
}

export interface ControlInfo { sub: string; desc: string; doc: string; docLabel: string }
/** Subgroup, one-line description and reference link for a control. */
export function controlInfo(c: Control): ControlInfo {
  const [sub, desc] = META[c.key] ?? ['Other', c.label];
  const d = docFor(c.key);
  return { sub, desc, doc: DOCS[d], docLabel: DOC_LABEL[d] };
}
