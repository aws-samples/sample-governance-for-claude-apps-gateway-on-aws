// Policy editing logic shared by the API (publish checks) and the web app (live validation in the editor).
// Dependency-free. The allowed values follow the Anthropic gateway, Claude Desktop and Claude Code configuration
// references.

export type Dict = Record<string, unknown>;
export interface RawMatch { groups?: string[]; email_domain?: string }
/**
 * A managed.policies entry as it appears in gateway.yaml. `name` is written as a `# name:` comment.
 * `cli` holds the Claude Code block whichever key the file spells it with (`cli`, the legacy `settings`, or `code`
 * from gateway 2.1.296); the writer keeps the file's spelling. `extra` holds the policy-level keys the editor doesn't
 * model but must carry through every read, save and write (POLICY_EXTRA_KEYS), e.g. `serve_to_desktop`.
 */
export interface RawPolicy { name?: string; match: RawMatch; cli?: Dict; desktop?: Dict | null; extra?: Dict }
/**
 * Policy-level keys besides match/cli/settings/code/desktop that the gateway accepts and the console carries as is.
 * An allowlist, so a draft body can't add arbitrary keys. `serve_to_desktop` (gateway 2.1.309): serve the policy's
 * Claude Code settings to Claude Desktop sessions too; without it, from 2.1.309 those sessions get a 404 from
 * /managed/settings unless the settings sit under `code`.
 */
export const POLICY_EXTRA_KEYS = ['serve_to_desktop'] as const;
/** The Claude Code block's key in the file: `code` (2.1.296+), `cli`, or the legacy `settings`. */
export type CliKey = 'cli' | 'settings' | 'code';
/** Which spelling a raw managed.policies entry uses for its Claude Code block (null: none of them). */
export function cliKeyOf(entry: Dict): CliKey | null {
  return entry.code !== undefined ? 'code' : entry.cli !== undefined ? 'cli' : entry.settings !== undefined ? 'settings' : null;
}
/** The policy-level extras of a raw managed.policies entry (only POLICY_EXTRA_KEYS), or undefined when it has none. */
export function extrasOf(entry: Dict): Dict | undefined {
  const out: Dict = {};
  for (const k of POLICY_EXTRA_KEYS) if (entry[k] !== undefined) out[k] = entry[k];
  return Object.keys(out).length ? out : undefined;
}
/**
 * One policy's own entry in the shape and key order the console writes to gateway.yaml (match, serve_to_desktop,
 * cli or code, desktop), for Export YAML and the per-policy history. Takes the normalized policy's fields.
 */
export function policyBlock(p: { match: RawMatch; cli?: Dict | null; desktop?: Dict | null; serveToDesktopOwn?: boolean; underCode?: boolean }): Dict {
  return {
    match: p.match,
    ...(p.serveToDesktopOwn !== undefined ? { serve_to_desktop: p.serveToDesktopOwn } : {}),
    ...(p.cli && Object.keys(p.cli).length ? { [p.underCode ? 'code' : 'cli']: p.cli } : {}),
    ...(p.desktop ? { desktop: p.desktop } : {}),
  };
}
export interface RawModel { id: string; label?: string; upstream_model?: Record<string, string>; [k: string]: unknown }
/** One `pricing.overrides` row: USD per million tokens for (upstream name, gateway model id). */
export interface RawPriceRow { upstream: string; model: string; input?: number; output?: number; cache_read?: number; cache_write?: number; [k: string]: unknown }
export const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const RATE_KEYS = ['input', 'output', 'cache_read', 'cache_write'] as const;
export type RateKey = (typeof RATE_KEYS)[number];
export type Rates = Record<RateKey, number>;
export const priceKey = (r: { upstream: string; model: string }) => `${r.upstream}|${r.model}`;

/* ---------- Bedrock inference profiles ---------- */

/** Where a profile sends requests, from its id prefix: global.* anywhere, us./eu./… a geography, bare anthropic.* one region. */
export type ProfileScope = 'global' | 'geo' | 'region';
export function profileScope(id: string): ProfileScope { return id.startsWith('global.') ? 'global' : /^[a-z]{2,4}\.anthropic\./.test(id) ? 'geo' : 'region'; }
/** The model a profile serves, without the routing prefix: `us.anthropic.claude-opus-5-5` → `anthropic.claude-opus-5-5`. */
export const profileBase = (id: string) => id.replace(/^[a-z]{2,6}\.(?=anthropic\.)/, '');
/** Gateway id suggested for a profile: strip routing prefix, vendor, date and version suffix. */
export function suggestModelId(profileId: string): string {
  return profileBase(profileId).replace(/^anthropic\./, '').replace(/-\d{8}(-v\d+(:\d+)?)?$/, '').replace(/-v\d+(:\d+)?$/, '').toLowerCase();
}
/** Display name for a profile: from its Bedrock name ("US Anthropic Claude Opus 5.5"), or derived from the id. */
export function modelDisplayName(profileId: string, profileName?: string | null): string {
  const fromName = profileName?.replace(/^(US|EU|APAC|JP|AU|CA|GLOBAL|Global)\s+/i, '').replace(/^Anthropic\s+/, '').trim();
  if (fromName && /^Claude\b/.test(fromName)) return fromName;
  const parts = suggestModelId(profileId).replace(/^claude-/, '').split('-');
  const words: string[] = []; const nums: string[] = [];
  for (const p of parts) (/^\d+$/.test(p) ? nums : words).push(p);
  return ['Claude', ...words.map((w) => w[0].toUpperCase() + w.slice(1)), nums.join('.')].filter(Boolean).join(' ');
}

/* ---------- AWS Price List (service AmazonBedrockFoundationModels) ---------- */

/**
 * Usage types per rate, for each naming scheme the Price List uses for Anthropic models (verified on the live list
 * 2026-10-06: newer models use input_tokens_standard…, older ones InputTokenCount…). Standard tier, on-demand;
 * the cache-write rate is the 1-hour one, which is what the spend meter takes (see gateway.yaml pricing comment).
 */
const USAGE: Record<'geo' | 'global', Record<RateKey, string[]>> = {
  geo: { input: ['input_tokens_standard', 'InputTokenCount'], output: ['output_tokens_standard', 'OutputTokenCount'], cache_read: ['cache_read_tokens_standard', 'CacheReadInputTokenCount'], cache_write: ['cache_write_tokens_1h_standard', 'CacheWrite1hInputTokenCount'] },
  global: { input: ['input_tokens_global_standard', 'InputTokenCount_Global'], output: ['output_tokens_global_standard', 'OutputTokenCount_Global'], cache_read: ['cache_read_tokens_global_standard', 'CacheReadInputTokenCount_Global'], cache_write: ['cache_write_tokens_1h_global_standard', 'CacheWrite1hInputTokenCount_Global'] },
};
export const priceListService = (displayName: string) => `${displayName} (Amazon Bedrock Edition)`;
export interface PriceLookup { rates: Partial<Rates>; missing: RateKey[]; publishedAt: string | null; effectiveDate: string | null }
/** Pick the four rates for a profile scope out of GetProducts PriceList entries (JSON strings or objects). */
export function parsePriceList(entries: Array<string | Dict>, scope: ProfileScope): PriceLookup {
  const want = USAGE[scope === 'global' ? 'global' : 'geo'];
  const byUsage = new Map<string, { usd: number; publishedAt: string | null; effectiveDate: string | null }>();
  for (const raw of entries) {
    // The SDK hands entries back as JSON strings (or LazyJsonString wrappers around one).
    const e = (typeof raw === 'string' ? JSON.parse(raw) : raw && typeof raw === 'object' && !('product' in raw) ? JSON.parse(String(raw)) : raw) as Dict;
    const attrs = ((e.product as Dict | undefined)?.attributes ?? {}) as Dict;
    const usage = /MP:[A-Z0-9]+_(.+)-Units$/.exec(String(attrs.usagetype ?? ''))?.[1];
    if (!usage) continue;
    const terms = Object.values(((e.terms as Dict | undefined)?.OnDemand ?? {}) as Record<string, Dict>);
    for (const t of terms) for (const dim of Object.values((t.priceDimensions ?? {}) as Record<string, Dict>)) {
      if (dim.unit !== '1M tokens') continue;
      const usd = Number((dim.pricePerUnit as Dict | undefined)?.USD);
      if (Number.isFinite(usd)) byUsage.set(usage, { usd, publishedAt: typeof e.publicationDate === 'string' ? e.publicationDate : null, effectiveDate: typeof t.effectiveDate === 'string' ? t.effectiveDate : null });
    }
  }
  const rates: Partial<Rates> = {}; const missing: RateKey[] = [];
  let publishedAt: string | null = null, effectiveDate: string | null = null;
  for (const k of RATE_KEYS) {
    const hit = want[k].map((u) => byUsage.get(u)).find(Boolean);
    if (hit) { rates[k] = Math.round(hit.usd * 1e6) / 1e6; publishedAt ??= hit.publishedAt; effectiveDate ??= hit.effectiveDate; } else missing.push(k);
  }
  return { rates, missing, publishedAt, effectiveDate };
}
/** The top-level `telemetry:` block: where client OTLP telemetry is relayed, and attributes stamped on every metric. */
export interface RawDestination { url: string; metrics?: boolean; logs?: boolean; traces?: boolean }
export interface RawTelemetry { forward_to: RawDestination[]; resource_attributes?: Record<string, string> }

export type LintSeverity = 'error' | 'warning';
export interface Lint { severity: LintSeverity; policy: number | null; key: string | null; message: string }

export interface LintContext {
  modelIds: string[];
  /** The version the config will run on: the next build's. Keys newer than it are errors (the gateway would refuse to boot). */
  gatewayVersion: string | null;
  /** The version running now, when it differs (an upgrade in progress). Only for messages; gates use gatewayVersion. */
  runningVersion?: string | null;
  /** True when a gateway-wide telemetry destination accepts traces. */
  tracesDestination: boolean;
  upstreamNames?: string[];
  /** True when a model upstream is Amazon Bedrock (no server-side web search). */
  bedrockUpstream?: boolean;
  /** True when the file writes Claude Code blocks under `code:` (gateway 2.1.296+). */
  underCode?: boolean;
}

const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** The base is `match: {}`. A draft with `groups: []` is an invalid group policy, not a second base. */
export const isBase = (p: Pick<RawPolicy, 'match'>) => p.match?.groups === undefined && p.match?.email_domain === undefined;
export const matchKey = (p: Pick<RawPolicy, 'match'>) => JSON.stringify({ g: p.match?.groups ? [...p.match.groups].sort() : null, d: p.match?.email_domain?.toLowerCase() ?? null });
export const policyLabel = (p: RawPolicy) => p.name?.trim() || (isBase(p) ? 'Everyone (base)' : p.match.groups?.length ? `groups: ${p.match.groups.join(', ')}` : `email domain: ${p.match.email_domain}`);

export function versionAtLeast(running: string | null | undefined, min: string): boolean | null {
  if (!running) return null;
  const a = running.split('.').map((x) => parseInt(x, 10) || 0), b = min.split('.').map((x) => parseInt(x, 10) || 0);
  for (let k = 0; k < Math.max(a.length, b.length); k++) { const d = (a[k] ?? 0) - (b[k] ?? 0); if (d) return d > 0; }
  return true;
}

/**
 * Keys the gateway accepts only from a given version (gateway config reference; the cli and extra keys verified by
 * booting 2.1.274 and 2.1.309 on the live config, 2026-10-25). An older gateway refuses to boot on them. Keyed like
 * lints and editor controls: `cli.<k>`, `desktop.<k>`, and `extra.<k>` for a policy-level key.
 */
export const MIN_GATEWAY: Record<string, string> = {
  'desktop.disableBypassPermissionsMode': '2.1.281',
  'desktop.blockReadsOutsideWorkingDirectories': '2.1.281',
  'desktop.sshClientPath': '2.1.281',
  'desktop.configRecheckIntervalMinutes': '2.1.281',
  'cli.deniedModels': '2.1.299',
  'cli.availableModelsMatch': '2.1.299',
  'extra.serve_to_desktop': '2.1.309',
};

/** Built-in tool names Desktop accepts in disabledBuiltinTools / builtinToolPolicy (Desktop configuration reference). */
export const BUILTIN_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskStop', 'Skill', 'REPL', 'JavaScript', 'AskUserQuestion', 'ToolSearch', 'SendUserMessage'];
/** Claude Code permission modes (Claude Code permissions reference). */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

export const RE = {
  domain: /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i,
  host: /^(\*|(\*\.)?(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*)(:\d{1,5})?$/i,
  envName: /^[A-Z_][A-Z0-9_]*$/,
  hex: /^#[0-9A-Fa-f]{6}$/,
  https: /^https:\/\/[^\s]+$/,
  varRef: /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/,
  costTag: /^[A-Za-z0-9._-]{1,64}$/,
  mcpName: /^[A-Za-z0-9_-]+$/,
};

/** Value looks like a credential that should be a ${VAR} reference instead. */
export function looksLikeSecret(name: string, value: string): boolean {
  if (RE.varRef.test(value.trim())) return false;
  if (/(_TOKEN|_KEY|_SECRET|_PASSWORD|_HEADERS)$/.test(name) && value.trim().length > 0) return true;
  return /(authorization\s*=|bearer\s+[a-z0-9._-]{8,}|api-key=|x-api-key=|:\/\/[^/\s:@]+:[^/\s@]+@)/i.test(value) || /^[A-Za-z0-9+/_-]{32,}={0,2}$/.test(value.trim());
}

/** Validate one permission rule string (Tool or Tool(specifier)). Returns an error/warning message or null. */
export function ruleProblem(rule: string): { severity: LintSeverity; message: string } | null {
  // MCP tool names keep hyphens: Claude Code builds mcp__<server>__<tool> replacing only characters outside [a-zA-Z0-9_-].
  const m = /^(mcp__[A-Za-z0-9_-]+|[A-Za-z_][A-Za-z0-9_]*)(?:\((.*)\))?$/.exec(rule.trim());
  if (!m) return { severity: 'error', message: `"${rule}" isn't a valid rule. Use Tool or Tool(specifier).` };
  const [, tool, spec] = m;
  if (tool.startsWith('mcp__') && spec !== undefined) return { severity: 'error', message: `Claude Code skips MCP rules with parentheses ("${rule}"). Use the bare mcp__server__tool name.` };
  if (spec !== undefined && ['Write', 'Glob', 'NotebookEdit', 'MultiEdit'].includes(tool)) return { severity: 'warning', message: `Claude Code never checks path rules on ${tool}. Use Edit(…) or Read(…) instead.` };
  if (spec === '') return { severity: 'error', message: `"${rule}" has an empty scope. Drop the parentheses to match every use.` };
  return null;
}

/* ---------- MCP servers (both clients) ---------- */

/** Built-in Desktop connectors set with `server` instead of a transport. */
export const DESKTOP_MCP_BUILTINS = ['microsoft365', 'websearch', 'github'];
export const DESKTOP_MCP_TRANSPORTS = ['http', 'sse', 'stdio', 'policy-only'];
export const MCP_TOOL_POLICY = ['blocked', 'ask', 'allow'];
export const WEBSEARCH_PROVIDERS = ['brave', 'tavily', 'exa', 'custom'];
/** A header that would carry a credential to every device (static headers are for routing only). */
export const credentialHeader = (name: string, value: string) =>
  /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$/i.test(name) || looksLikeSecret(name.toUpperCase().replace(/-/g, '_') + (/(auth|token|key|secret)/i.test(name) ? '_TOKEN' : ''), value);

/**
 * Checks for a managedMcpServers value. Claude Desktop takes an ARRAY of entries (name + transport or built-in
 * server); Claude Code takes an OBJECT keyed by server name with http/sse entries (gateway config reference:
 * "Claude Desktop's managedMcpServers takes an array value rather than an object"; cli entries are "http and sse only").
 */
export function mcpProblems(client: 'desktop' | 'code', value: unknown): Array<{ severity: LintSeverity; message: string; server?: string }> {
  const out: Array<{ severity: LintSeverity; message: string; server?: string }> = [];
  const P = (severity: LintSeverity, message: string, server?: string) => out.push({ severity, message, server });
  const headers = (name: string, h: unknown) => {
    if (h === undefined) return;
    if (!isObj(h)) { P('error', `${name}: headers must be name → value pairs.`, name); return; }
    for (const [hk, hv] of Object.entries(h)) if (credentialHeader(hk, String(hv))) P('error', `${name}: header ${hk} looks like a credential. Every device receives static headers; use a headers helper or the server's own sign-in.`, name);
  };
  if (client === 'desktop') {
    if (!Array.isArray(value)) { P('error', 'Claude Desktop takes a list of servers here, not an object.'); return out; }
    const seen = new Set<string>();
    value.forEach((s, i) => {
      if (!isObj(s)) { P('error', `Server ${i + 1} must be an object.`); return; }
      const name = typeof s.name === 'string' ? s.name.trim() : '';
      const label = name || `Server ${i + 1}`;
      if (!name) P('error', `${label}: give the server a name.`);
      else if (seen.has(name.toLowerCase())) P('error', `Two servers are called "${name}".`, name);
      seen.add(name.toLowerCase());
      if (s.server !== undefined) {
        if (!DESKTOP_MCP_BUILTINS.includes(String(s.server))) P('error', `${label}: built-in server must be one of ${DESKTOP_MCP_BUILTINS.join(', ')}.`, name);
        if (s.transport !== undefined) P('error', `${label}: set either a built-in server or a transport, not both.`, name);
        // Required fields per built-in, as gateway 2.1.274 enforces them at boot (verified 2026-10-06).
        const need = (k: string, what: string) => { if (typeof s[k] !== 'string' || !String(s[k]).trim()) P('error', `${label}: enter the ${what}.`, name); };
        if (s.server === 'microsoft365') { need('tenantId', 'Microsoft Entra tenant ID'); need('clientId', 'app client ID'); }
        if (s.server === 'github') need('clientId', 'OAuth app client ID');
        if (s.server === 'websearch') {
          if (!WEBSEARCH_PROVIDERS.includes(String(s.provider))) P('error', `${label}: choose a search provider (${WEBSEARCH_PROVIDERS.join(', ')}).`, name);
          if (s.headersHelper === undefined && s.headers === undefined) P('error', `${label}: the search provider's API key comes from a headers helper script. Add one.`, name);
          if (s.provider === 'custom' && !s.customUrl) P('error', `${label}: enter the custom search endpoint.`, name);
          if (s.customUrl !== undefined && !RE.https.test(String(s.customUrl))) P('error', `${label}: the custom endpoint must be HTTPS.`, name);
        }
      } else if (s.transport === undefined) {
        P('warning', `${label}: no transport. The gateway accepts it with a deprecation warning; choose HTTP, SSE or a local command.`, name);
      } else if (!DESKTOP_MCP_TRANSPORTS.includes(String(s.transport))) {
        P('error', `${label}: transport must be ${DESKTOP_MCP_TRANSPORTS.join(', ')}.`, name);
      }
      if (s.transport === 'http' || s.transport === 'sse') { if (!s.url) P('error', `${label}: enter the server's URL.`, name); }
      if (s.url !== undefined && !RE.https.test(String(s.url))) P('error', `${label}: the URL must be HTTPS.`, name);
      if (s.transport === 'stdio') {
        if (!s.command) P('error', `${label}: enter the command to run.`, name);
        else if (!/^(\/|[A-Za-z]:\\|~\/)/.test(String(s.command))) P('error', `${label}: the command must be an absolute path.`, name);
      }
      headers(label, s.headers);
      if (s.toolPolicy !== undefined) {
        if (!isObj(s.toolPolicy)) P('error', `${label}: tool permissions must be tool → blocked / ask / allow.`, name);
        else for (const [t, v] of Object.entries(s.toolPolicy)) if (!MCP_TOOL_POLICY.includes(String(v))) P('error', `${label}: ${t} must be blocked, ask or allow.`, name);
      }
    });
    return out;
  }
  if (!isObj(value)) { P('error', 'Claude Code takes servers keyed by name here ({ "docs": { … } }), not a list.'); return out; }
  for (const [name, s] of Object.entries(value)) {
    if (!RE.mcpName.test(name)) P('error', `"${name}": server names can use letters, digits, - and _.`, name);
    if (!isObj(s)) { P('error', `${name}: must be an object.`, name); continue; }
    if (s.type !== 'http' && s.type !== 'sse') P('error', `${name}: Claude Code managed servers must be http or sse.`, name);
    if (!s.url) P('error', `${name}: enter the server's URL.`, name);
    else if (!RE.https.test(String(s.url))) P('error', `${name}: the URL must be HTTPS.`, name);
    headers(name, s.headers);
  }
  return out;
}

/** The Desktop disabled-tools entry that covers the same files as a Claude Code Read/Edit rule, or null. */
export function desktopEquivalent(rule: string): string | null {
  const m = /^(Read|Edit)\((.+)\)$/.exec(rule.trim());
  if (!m) return null;
  const [, tool, spec] = m;
  if (spec.startsWith('//') || spec.startsWith('~/')) return `${tool}(${spec})`;
  if (spec.startsWith('/')) return null; // relative to the settings file: no Desktop equivalent
  const rest = spec.replace(/^\.\//, '');
  return `${tool}(//${rest.startsWith('**/') ? rest : `**/${rest}`})`;
}

/* ---------- plugin marketplaces, workspace folders, sandbox paths, hooks ---------- */
type Problem = { severity: LintSeverity; message: string };

export const MARKETPLACE_SOURCES = ['github', 'git', 'url'];
export const MARKETPLACE_INSTALL = ['available', 'auto_install', 'required'];
export const MARKETPLACE_CREDENTIALS = ['anonymous', 'userGit', 'credentialHelper', 'inferenceCredential'];
/** Desktop allowedPluginMarketplaces (Claude Desktop configuration reference). */
export function marketplaceProblems(value: unknown): Problem[] {
  const out: Problem[] = []; const P = (severity: LintSeverity, message: string) => out.push({ severity, message });
  if (!Array.isArray(value)) { P('error', 'Plugin marketplaces must be a list.'); return out; }
  value.forEach((m, i) => {
    if (!isObj(m)) { P('error', `Marketplace ${i + 1} must be an object.`); return; }
    const label = String(m.repo ?? m.url ?? `Marketplace ${i + 1}`);
    if (!MARKETPLACE_SOURCES.includes(String(m.source))) { P('error', `${label}: source must be github, git or url.`); return; }
    const src = m.source as string;
    // Gateway 2.1.274 refuses to boot on a sub-key the entry's source doesn't take (verified 2026-10-06).
    for (const k of Object.keys(m)) if (!MARKETPLACE_KEYS[src].includes(k)) P('error', `${label}: "${k}" doesn't apply to a ${src} marketplace. Remove it.`);
    if (src === 'github' && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(m.repo ?? ''))) P('error', `${label}: enter the GitHub repository as owner/repo.`);
    if (src !== 'github' && !RE.https.test(String(m.url ?? ''))) P('error', `${label}: the ${src === 'git' ? 'Git remote' : 'marketplace.json'} URL must be HTTPS.`);
    if (m.expectedName !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(m.expectedName)) || String(m.expectedName).endsWith('.')))
      P('error', `${label}: the expected name starts with a letter or digit, uses letters, digits, . _ -, doesn't end with a dot, and is at most 128 characters.`);
    if (m.installationPreference !== undefined && !MARKETPLACE_INSTALL.includes(String(m.installationPreference))) P('error', `${label}: installation must be available, auto_install or required.`);
    if (m.credentialKind !== undefined && !MARKETPLACE_CREDENTIALS.includes(String(m.credentialKind))) P('error', `${label}: access must be anonymous, userGit, credentialHelper or inferenceCredential.`);
    if (m.credentialKind === 'inferenceCredential' && src !== 'url') P('error', `${label}: "same sign-in as the gateway" only works for a hosted marketplace.json (url source).`);
    if (m.credentialKind === 'credentialHelper' && !String(m.credentialHelper ?? '').trim()) P('error', `${label}: enter the credential helper executable.`);
    if (m.credentialKind !== 'credentialHelper' && m.credentialHelper !== undefined) P('error', `${label}: a credential helper only applies when access is credentialHelper.`);
    if (m.manifestSha256 !== undefined && !/^[0-9a-f]{64}$/i.test(String(m.manifestSha256))) P('error', `${label}: the manifest SHA-256 must be 64 hex characters.`);
    if (m.installationPreference === 'auto_install' || m.installationPreference === 'required') {
      if (src !== 'url' && !/^[0-9a-f]{40}$/i.test(String(m.ref ?? ''))) P('error', `${label}: ${m.installationPreference} needs the ref pinned to a full 40-character commit SHA.`);
      if (src === 'url' && m.manifestSha256 === undefined) P('error', `${label}: ${m.installationPreference} needs the SHA-256 of the exact marketplace.json.`);
    }
  });
  return out;
}
/** Sub-keys each marketplace source accepts (gateway 2.1.274 rejects the rest at boot). */
export const MARKETPLACE_KEYS: Record<string, string[]> = {
  github: ['source', 'repo', 'ref', 'path', 'expectedName', 'installationPreference', 'credentialKind', 'credentialHelper'],
  git: ['source', 'url', 'ref', 'path', 'expectedName', 'installationPreference', 'credentialKind', 'credentialHelper'],
  url: ['source', 'url', 'expectedName', 'installationPreference', 'credentialKind', 'credentialHelper', 'manifestSha256'],
};

/** The %VAR% tokens Desktop expands in workspace folder paths; any other %VAR% makes the entry ignored. */
export const FOLDER_VARS = ['%OneDrive%', '%OneDriveCommercial%', '%OneDriveConsumer%', '%APPDATA%', '%LOCALAPPDATA%', '%USERNAME%', '%XDG_DOCUMENTS_DIR%'];
/** Desktop allowedWorkspaceFolders. An empty list allows no folder at all. */
export function folderProblems(value: unknown): Problem[] {
  const out: Problem[] = []; const P = (severity: LintSeverity, message: string) => out.push({ severity, message });
  if (!Array.isArray(value)) { P('error', 'Workspace folders must be a list.'); return out; }
  if (!value.length) P('warning', 'An empty list allows no folder at all: Cowork and Code can\'t open anything. Remove the setting to leave access unrestricted.');
  value.forEach((raw, i) => {
    // An entry is a bare path string or { path, isDefaultSelected?, mode? } (gateway 2.1.274 accepts both).
    const f: Dict = typeof raw === 'string' ? { path: raw } : isObj(raw) ? raw : {};
    if (typeof f.path !== 'string' || !f.path.trim()) { P('error', `Folder ${i + 1}: enter a path.`); return; }
    const p = f.path.trim();
    const vars = p.match(/%[A-Za-z_]+%/g) ?? [];
    for (const v of vars) if (!FOLDER_VARS.includes(v)) P('warning', `${p}: Desktop only expands ${FOLDER_VARS.join(', ')}; this entry is ignored.`);
    if (!vars.length && !/^(\/|~(\/|\\|$)|[A-Za-z]:\\)/.test(p)) P('warning', `${p}: isn't an absolute path, ~ or a supported %VAR%, so it doesn't name a fixed folder.`);
    if (f.mode !== undefined && f.mode !== 'rw' && f.mode !== 'ro') P('error', `${p}: access must be rw or ro.`);
    if (f.isDefaultSelected !== undefined && typeof f.isDefaultSelected !== 'boolean') P('error', `${p}: "pre-selected" must be on or off.`);
  });
  return out;
}

export const SANDBOX_PATH_LISTS = ['allowWrite', 'denyWrite', 'denyRead', 'allowRead'];
/** Claude Code sandbox.filesystem path lists. Paths: /absolute, ~ home, or relative (NOT // as in permission rules). */
export function sandboxPathProblems(value: unknown): Problem[] {
  const out: Problem[] = []; const P = (severity: LintSeverity, message: string) => out.push({ severity, message });
  if (!isObj(value)) { P('error', 'Sandbox paths must be an object such as { "allowWrite": ["./build"] }.'); return out; }
  for (const k of SANDBOX_PATH_LISTS) {
    if (value[k] === undefined) continue;
    if (!Array.isArray(value[k]) || !(value[k] as unknown[]).every((x) => typeof x === 'string')) { P('error', `${k} must be a list of paths.`); continue; }
    for (const p of value[k] as string[]) {
      if (!p.trim()) P('error', `${k}: a path is blank.`);
      if (p.startsWith('//')) P('warning', `${k}: "${p}" starts with //. Sandbox paths use /path for absolute; // is the permission-rule form.`);
    }
  }
  return out;
}

export const HOOK_EVENTS = ['SessionStart', 'Setup', 'UserPromptSubmit', 'UserPromptExpansion', 'PreToolUse', 'PermissionRequest', 'PermissionDenied', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'Notification', 'MessageDisplay', 'SubagentStart', 'SubagentStop', 'TaskCreated', 'TaskCompleted', 'Stop', 'StopFailure', 'TeammateIdle', 'InstructionsLoaded', 'ConfigChange', 'CwdChanged', 'DirectoryAdded', 'FileChanged', 'WorktreeCreate', 'WorktreeRemove', 'PreCompact', 'PostCompact', 'PreModelSwitch', 'PostModelSwitch', 'Elicitation', 'ElicitationResult', 'SessionEnd'];
/** Hook handler types gateway 2.1.274 accepts (its error lists exactly these). */
export const HOOK_TYPES = ['command', 'prompt', 'agent', 'http', 'mcp_tool'];
/** Claude Code hooks: { Event: [{ matcher?, hooks: [{ type: "command", command, timeout? }] }] } (hooks reference). */
export function hookProblems(value: unknown): Problem[] {
  const out: Problem[] = []; const P = (severity: LintSeverity, message: string) => out.push({ severity, message });
  if (!isObj(value)) { P('error', 'Hooks must be an object keyed by event, such as { "PreToolUse": [ … ] }.'); return out; }
  for (const [ev, groups] of Object.entries(value)) {
    if (!HOOK_EVENTS.includes(ev)) P('error', `"${ev}" isn't a Claude Code hook event.`);
    if (!Array.isArray(groups)) { P('error', `${ev}: must be a list of { matcher, hooks }.`); continue; }
    groups.forEach((g, i) => {
      if (!isObj(g)) { P('error', `${ev} ${i + 1}: must be an object.`); return; }
      if (g.matcher !== undefined && typeof g.matcher !== 'string') P('error', `${ev} ${i + 1}: the matcher must be text.`);
      if (!Array.isArray(g.hooks) || !g.hooks.length) { P('error', `${ev} ${i + 1}: add at least one hook.`); return; }
      for (const h of g.hooks) {
        if (!isObj(h) || typeof h.type !== 'string') { P('error', `${ev} ${i + 1}: every hook needs a type.`); continue; }
        if (!HOOK_TYPES.includes(h.type)) P('error', `${ev} ${i + 1}: hook type must be ${HOOK_TYPES.join(', ')}.`);
        if (h.type === 'command' && !String(h.command ?? '').trim()) P('error', `${ev} ${i + 1}: enter the command to run.`);
        if (h.timeout !== undefined && !(typeof h.timeout === 'number' && h.timeout > 0)) P('error', `${ev} ${i + 1}: the timeout must be a positive number of seconds.`);
      }
    });
  }
  return out;
}
/** Claude Code statusLine: { type: "command", command }. */
export function statusLineProblems(value: unknown): Problem[] {
  if (!isObj(value)) return [{ severity: 'error', message: 'The status line must be { "type": "command", "command": "…" }.' }];
  if (value.type !== 'command') return [{ severity: 'error', message: 'The status line type must be "command".' }];
  return String(value.command ?? '').trim() ? [] : [{ severity: 'error', message: 'Enter the status line command.' }];
}

/** Checks for one Desktop disabledBuiltinTools entry: a bare built-in name, or a scoped rule. */
export function desktopRuleProblems(t: string): Array<{ severity: LintSeverity; message: string }> {
  const out: Array<{ severity: LintSeverity; message: string }> = [];
  if (/^[A-Za-z]+$/.test(t)) { if (!BUILTIN_TOOLS.includes(t)) out.push({ severity: 'error', message: `"${t}" isn't a Desktop built-in tool.` }); return out; }
  const pr = ruleProblem(t); if (pr) out.push(pr);
  if (/^(Read|Edit)\((?!\/\/|~)/.test(t)) out.push({ severity: 'warning', message: `"${t}" is relative, so it only covers a Code session's project folder. Start absolute paths with //.` });
  if (/^(WebSearch|WebFetch)\(/.test(t)) out.push({ severity: 'error', message: 'WebSearch and WebFetch take the bare name only. Use Cowork egress hosts for per-host access.' });
  return out;
}

function lintPolicy(p: RawPolicy, i: number, all: RawPolicy[], ctx: LintContext, base: RawPolicy | null): Lint[] {
  const out: Lint[] = [];
  const L = (severity: LintSeverity, key: string | null, message: string) => out.push({ severity, policy: i, key, message });
  const cli = isObj(p.cli) ? p.cli : {};
  const d = isObj(p.desktop) ? p.desktop : null;
  const perms = isObj(cli.permissions) ? cli.permissions : {};

  // Assignment
  const name = p.name?.trim() ?? '';
  if (!isBase(p) && !name) L('error', 'name', 'Give the policy a name.');
  if (name.length > 60) L('error', 'name', 'Names can be at most 60 characters.');
  if (name && all.some((q, j) => j !== i && q.name?.trim().toLowerCase() === name.toLowerCase())) L('error', 'name', `Another policy is already called "${name}".`);
  // Version-gated keys: an older gateway refuses to boot on them.
  const needs = (key: string, present: boolean) => { const min = MIN_GATEWAY[key]; if (present && min && versionAtLeast(ctx.gatewayVersion, min) === false) L('error', key, `Needs gateway ${min} or later (running ${ctx.gatewayVersion}). The gateway would fail to boot.`); };
  // Lint keys name the editor control they belong to (`extra.<k>` for a policy-level key), so the editor can show
  // each lint on its control and count it in that section.
  needs('extra.serve_to_desktop', p.extra?.serve_to_desktop !== undefined);
  needs('cli.deniedModels', p.cli?.deniedModels !== undefined);
  needs('cli.availableModelsMatch', p.cli?.availableModelsMatch !== undefined);
  if (p.extra?.serve_to_desktop !== undefined && typeof p.extra.serve_to_desktop !== 'boolean') L('error', 'extra.serve_to_desktop', 'Use true or false.');
  if (p.cli?.availableModelsMatch !== undefined && !['prefix', 'exact'].includes(String(p.cli.availableModelsMatch))) L('error', 'cli.availableModelsMatch', 'Use prefix or exact.');
  if (p.cli?.deniedModels !== undefined && (!Array.isArray(p.cli.deniedModels) || !p.cli.deniedModels.every((x) => typeof x === 'string' && x.trim()))) L('error', 'cli.deniedModels', 'List model ids.');
  // From 2.1.309 /managed/settings answers Claude Desktop sessions (Cowork) 404 unless the policy sets
  // serve_to_desktop or the file uses code:. The base decides it for every policy that doesn't set its own.
  if (isBase(p) && p.desktop && versionAtLeast(ctx.gatewayVersion, '2.1.309') === true && p.extra?.serve_to_desktop === undefined && !ctx.underCode)
    L('warning', 'extra.serve_to_desktop', 'Cowork in Claude Desktop won\'t get these Claude Code settings (deny rules, sandbox, MCP servers). Turn on serve_to_desktop to send them there. Desktop\'s Code tab needs every policy under code: instead, which this setting doesn\'t change.');
  if (p.match.groups !== undefined && p.match.groups.length === 0) L('error', 'match.groups', 'Pick at least one group, or switch to email domain. An empty list fails boot.');
  if (p.match.groups?.some((g) => !g.trim())) L('error', 'match.groups', 'Group names can\'t be blank.');
  if (p.match.email_domain !== undefined) {
    const dom = p.match.email_domain.trim();
    if (!dom) L('error', 'match.email_domain', 'Enter a domain, or switch to groups. An empty domain fails boot.');
    else if (!RE.domain.test(dom.replace(/^@/, ''))) L('error', 'match.email_domain', `"${dom}" isn't a bare domain. Use something like example.com, with no scheme, path or wildcard.`);
  }
  if (all.some((q, j) => j < i && matchKey(q) === matchKey(p))) L('error', 'match', 'Another policy above has the same match rule, so this one could never be selected.');

  // Models
  if (cli.availableModels !== undefined) {
    const ids = arr(cli.availableModels).map(String);
    if (!ids.length) L('error', 'cli.availableModels', 'Select at least one model. An empty list makes the gateway reject every request.');
    for (const id of ids) if (ctx.modelIds.length && !ctx.modelIds.includes(id)) L('error', 'cli.availableModels', `"${id}" isn't in the model catalog.`);
  }

  // Permissions
  for (const k of ['allow', 'ask', 'deny'] as const) for (const r of arr(perms[k]).map(String)) { const pr = ruleProblem(r); if (pr) L(pr.severity, `cli.permissions.${k}`, pr.message); }
  if (perms.disableBypassPermissionsMode !== undefined && perms.disableBypassPermissionsMode !== 'disable') L('error', 'cli.permissions.disableBypassPermissionsMode', 'Claude Code only accepts the value "disable" here.');
  if (perms.defaultMode !== undefined) {
    if (!PERMISSION_MODES.includes(String(perms.defaultMode))) L('error', 'cli.permissions.defaultMode', `"${perms.defaultMode}" isn't a permission mode. Use one of ${PERMISSION_MODES.join(', ')}.`);
    else if (perms.defaultMode === 'bypassPermissions' && (perms.disableBypassPermissionsMode === 'disable' || (base && isObj(base.cli?.permissions) && (base.cli!.permissions as Dict).disableBypassPermissionsMode === 'disable')))
      L('error', 'cli.permissions.defaultMode', 'Sessions can\'t start in bypass mode while bypass mode is blocked.');
  }

  // Env
  const env = isObj(cli.env) ? cli.env : {};
  for (const [k, v] of Object.entries(env)) {
    if (!RE.envName.test(k)) L('error', 'cli.env', `"${k}" isn't a valid variable name. Use A–Z, 0–9 and _.`);
    if (typeof v !== 'string') L('error', 'cli.env', `${k} must be a string.`);
    else if (looksLikeSecret(k, v)) L('error', 'cli.env', `${k} looks like a credential. Use a \${VAR} reference and put the value in the gateway's secret env.`);
  }
  if (env.OTEL_RESOURCE_ATTRIBUTES !== undefined) {
    const tag = /(?:^|,)\s*team\.id=([^,]*)/.exec(String(env.OTEL_RESOURCE_ATTRIBUTES))?.[1]?.trim();
    if (tag !== undefined && !RE.costTag.test(tag)) L('error', 'cli.env.OTEL_RESOURCE_ATTRIBUTES', 'The cost tag can use letters, digits, ".", "_" and "-", up to 64 characters.');
  }
  if (env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA === '1' && !ctx.tracesDestination && !env.OTEL_EXPORTER_OTLP_ENDPOINT)
    L('warning', 'cli.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA', 'Traces are on, but no gateway telemetry destination accepts traces. Members are asked to approve and nothing is collected.');
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined && !RE.https.test(String(env.OTEL_EXPORTER_OTLP_ENDPOINT))) L('error', 'cli.env.OTEL_EXPORTER_OTLP_ENDPOINT', 'Use an HTTPS collector URL.');
  if (env.OTEL_EXPORTER_OTLP_PROTOCOL !== undefined && !['http/protobuf', 'http/json', 'grpc'].includes(String(env.OTEL_EXPORTER_OTLP_PROTOCOL))) L('error', 'cli.env.OTEL_EXPORTER_OTLP_PROTOCOL', 'Use http/protobuf, http/json or grpc.');

  // Recommended guards, checked on the base (everyone inherits it) every time a change is validated or published.
  // These used to be page-load "findings"; they now report only when the config changes, which is when they can.
  if (isBase(p)) {
    const deny = arr(perms.deny).map(String), dis = d ? arr(d.disabledBuiltinTools).map(String) : [];
    if (!perms.disableBypassPermissionsMode && !cli.disableBypassPermissionsMode)
      L('warning', 'cli.permissions.disableBypassPermissionsMode', 'Bypass mode isn\'t blocked, so people can run Claude Code with --dangerously-skip-permissions and skip every prompt.');
    if (!deny.includes('WebSearch') && !dis.includes('WebSearch') && ctx.bedrockUpstream)
      L('warning', 'cli.permissions.deny', 'WebSearch isn\'t denied. Bedrock rejects server-side web search, so those attempts fail at the upstream.');
    if (![...deny, ...dis].some((r) => r.includes('.env')))
      L('warning', 'cli.permissions.deny', 'Nothing denies reading .env or secrets/ files. Add Read(**/.env) and Read(**/secrets/**) for Claude Code, and //-absolute entries to Desktop disabled tools.');
  }

  if (cli.parentSettingsBehavior === 'merge' && cli.allowManagedPermissionRulesOnly !== true && cli.allowManagedMcpServersOnly !== true)
    L('warning', 'cli.parentSettingsBehavior', 'With merge, any app that launches Claude Code can add allow rules and MCP servers. Pair it with "Only managed rules" or "Only managed MCP servers".');

  // Desktop
  if (d) {
    for (const [k, min] of Object.entries(MIN_GATEWAY)) {
      if (!k.startsWith('desktop.')) continue;
      const key = k.slice('desktop.'.length);
      if (d[key] !== undefined && versionAtLeast(ctx.gatewayVersion, min) === false) L('error', k, `Needs gateway ${min} or later (running ${ctx.gatewayVersion}). The gateway would fail to boot.`);
    }
    if (d.disableBypassPermissionsMode !== undefined && typeof d.disableBypassPermissionsMode !== 'boolean') L('error', 'desktop.disableBypassPermissionsMode', 'Desktop expects On or Off here, not a string.');
    if (d.chatTabEnabled !== true && isBase(p)) L('warning', 'desktop.chatTabEnabled', 'Chat is hidden unless this is turned on.');
    if (isObj(d.banner)) {
      const b = d.banner;
      if (b.enabled !== true && b.text) L('warning', 'desktop.banner', 'Banner text is set but "Show banner" is off, so Desktop shows nothing.');
      if (typeof b.text === 'string' && b.text.length > 200) L('error', 'desktop.banner', 'Banner text can be at most 200 characters.');
      if (typeof b.text === 'string' && /\n/.test(b.text)) L('error', 'desktop.banner', 'Banner text must be a single line.');
      for (const c of ['backgroundColor', 'textColor'] as const) if (b[c] !== undefined && !RE.hex.test(String(b[c]))) L('error', 'desktop.banner', `${c === 'backgroundColor' ? 'Background' : 'Text'} colour must be #RRGGBB.`);
      if (b.linkUrl !== undefined && !RE.https.test(String(b.linkUrl))) L('error', 'desktop.banner', 'The banner link must be an HTTPS URL.');
      if (!isBase(p) && base?.desktop && isObj(base.desktop.banner)) {
        const dropped = Object.keys(base.desktop.banner).filter((k) => !(k in b));
        if (dropped.length) L('warning', 'desktop.banner', `This banner replaces the base banner whole, so ${dropped.join(', ')} from the base no longer apply.`);
      }
    }
    for (const t of arr(d.disabledBuiltinTools).map(String)) for (const pr of desktopRuleProblems(t)) L(pr.severity, 'desktop.disabledBuiltinTools', pr.message);
    if (isObj(d.builtinToolPolicy)) {
      for (const [k, v] of Object.entries(d.builtinToolPolicy)) {
        if (v !== 'ask' && v !== 'allow') L('error', 'desktop.builtinToolPolicy', `${k}: use ask or allow.`);
        const bv = base && !isBase(p) && isObj(base.desktop?.builtinToolPolicy) ? (base.desktop!.builtinToolPolicy as Dict)[k] : undefined;
        if (v === 'allow' && bv && bv !== 'allow') L('warning', 'desktop.builtinToolPolicy', `${k}: the base sets ${String(bv)}, and a group policy can't relax it.`);
      }
    }
    for (const h of arr(d.coworkEgressAllowedHosts).map(String)) {
      if (!RE.host.test(h) || (h.startsWith('*:'))) L('error', 'desktop.coworkEgressAllowedHosts', `"${h}" isn't a valid host. Use host, *.domain, or *, with an optional :port.`);
    }
    if (arr(d.coworkEgressAllowedHosts).includes('*')) L('warning', 'desktop.coworkEgressAllowedHosts', '"*" turns the Cowork network sandbox off.');
    if (arr(d.sshHostAllowlist).includes('*')) L('warning', 'desktop.sshHostAllowlist', '"*" allows SSH to any host.');
    const range = (k: string, lo: number, hi: number, label: string) => {
      if (d[k] === undefined) return;
      const n = Number(d[k]);
      if (!Number.isInteger(n) || n < lo || n > hi) L('error', `desktop.${k}`, `${label} must be a whole number from ${lo} to ${hi}.`);
    };
    range('chatSessionRetentionDays', 1, 3650, 'Chat retention'); range('coworkSessionRetentionDays', 1, 3650, 'Cowork retention'); range('codeSessionRetentionDays', 1, 3650, 'Code retention');
    range('autoUpdaterEnforcementHours', 1, 72, 'The update window'); range('inferenceTokenWindowHours', 1, 720, 'The token cap window');
    if (d.inferenceMaxTokensPerWindow !== undefined && !(Number.isInteger(Number(d.inferenceMaxTokensPerWindow)) && Number(d.inferenceMaxTokensPerWindow) > 0)) L('error', 'desktop.inferenceMaxTokensPerWindow', 'The token cap must be a positive whole number.');
    if ((d.inferenceMaxTokensPerWindow === undefined) !== (d.inferenceTokenWindowHours === undefined)) L('warning', 'desktop.inferenceMaxTokensPerWindow', 'Set the token cap and its window together; one without the other does nothing.');
    if (d.managedMcpServers !== undefined) for (const pr of mcpProblems('desktop', d.managedMcpServers)) L(pr.severity, 'desktop.managedMcpServers', pr.message);
    // Branding and Anthropic-bound telemetry (Claude Desktop configuration reference, Appearance / Telemetry).
    if (d.deploymentDisplayName !== undefined && (typeof d.deploymentDisplayName !== 'string' || !d.deploymentDisplayName.trim())) L('error', 'desktop.deploymentDisplayName', 'The display name must be text.');
    else if (typeof d.deploymentDisplayName === 'string' && d.deploymentDisplayName.length > 60) L('error', 'desktop.deploymentDisplayName', 'The display name can be at most 60 characters.');
    if (d.deploymentDisplaySubtitle !== undefined && (typeof d.deploymentDisplaySubtitle !== 'string' || !d.deploymentDisplaySubtitle.trim())) L('error', 'desktop.deploymentDisplaySubtitle', 'The subtitle must be text.');
    if (d.deploymentDisplaySubtitle !== undefined && d.deploymentDisplayName === undefined && !(base?.desktop && (base.desktop as Dict).deploymentDisplayName !== undefined)) L('warning', 'desktop.deploymentDisplaySubtitle', 'A subtitle shows after the display name; set a display name too.');
    for (const k of ['endUserAttribution', 'disableEssentialTelemetry', 'disableNonessentialServices', 'disableNonessentialTelemetry'] as const)
      if (d[k] !== undefined && typeof d[k] !== 'boolean') L('error', `desktop.${k}`, 'Desktop expects On or Off here.');
  }
  if (cli.managedMcpServers !== undefined) for (const pr of mcpProblems('code', cli.managedMcpServers)) L(pr.severity, 'cli.managedMcpServers', pr.message);
  if (d?.allowedPluginMarketplaces !== undefined) for (const pr of marketplaceProblems(d.allowedPluginMarketplaces)) L(pr.severity, 'desktop.allowedPluginMarketplaces', pr.message);
  if (d?.allowedWorkspaceFolders !== undefined) for (const pr of folderProblems(d.allowedWorkspaceFolders)) L(pr.severity, 'desktop.allowedWorkspaceFolders', pr.message);
  const sandbox = isObj(cli.sandbox) ? cli.sandbox : null;
  if (sandbox?.filesystem !== undefined) for (const pr of sandboxPathProblems(sandbox.filesystem)) L(pr.severity, 'cli.sandbox.filesystem', pr.message);
  if (cli.hooks !== undefined) for (const pr of hookProblems(cli.hooks)) L(pr.severity, 'cli.hooks', pr.message);
  if (cli.statusLine !== undefined) for (const pr of statusLineProblems(cli.statusLine)) L(pr.severity, 'cli.statusLine', pr.message);
  return out;
}

/** All lints for a proposed managed.policies list. */
export function lintPolicies(policies: RawPolicy[], ctx: LintContext): Lint[] {
  const out: Lint[] = [];
  const bases = policies.map((p, i) => (isBase(p) ? i : -1)).filter((i) => i >= 0);
  const base = bases.length ? policies[bases[0]] : null;
  if (!bases.length) out.push({ severity: 'warning', policy: null, key: null, message: 'There\'s no match: {} base. People who match no policy get every catalog model and no managed settings, and Desktop gets 404.' });
  if (bases.length > 1) out.push({ severity: 'error', policy: bases[1], key: 'match', message: 'Only one policy can match everyone.' });
  if (bases.length && bases[0] !== policies.length - 1) out.push({ severity: 'error', policy: bases[0], key: 'match', message: 'The base must be last. Policies after it can never be selected.' });
  policies.forEach((p, i) => out.push(...lintPolicy(p, i, policies, ctx, base)));
  return out;
}

/** Lints for a proposed model catalog. */
export function lintModels(models: RawModel[], ctx: { upstreamNames: string[]; policies: RawPolicy[]; pricing?: RawPriceRow[]; autoInclude?: boolean }): Lint[] {
  const out: Lint[] = [];
  const L = (key: string | null, message: string, severity: LintSeverity = 'error') => out.push({ severity, policy: null, key, message });
  models.forEach((m, i) => {
    if (!m.id?.trim()) L(`models.${i}.id`, 'Every model needs an id.');
    else if (!MODEL_ID_RE.test(m.id)) L(`models.${i}.id`, `"${m.id}": ids use lowercase letters, digits, ".", "_" and "-", start with a letter or digit, and are at most 64 characters.`);
    if (models.some((x, j) => j < i && x.id === m.id)) L(`models.${i}.id`, `Two models use the id "${m.id}".`);
    for (const k of Object.keys(m.upstream_model ?? {})) if (!ctx.upstreamNames.includes(k)) L(`models.${i}.upstream_model`, `"${k}" isn't a configured upstream (${ctx.upstreamNames.join(', ')}). The gateway would fail to boot.`);
    if (!Object.keys(m.upstream_model ?? {}).length) L(`models.${i}.upstream_model`, `${m.id}: map it to an upstream model id.`);
  });
  ctx.policies.forEach((p) => {
    for (const id of arr(p.cli?.availableModels).map(String)) if (!models.some((m) => m.id === id)) L('models', `${policyLabel(p)} still offers "${id}", which this change removes from the catalog.`);
  });
  if (ctx.pricing) out.push(...lintPricing(ctx.pricing, models, ctx.upstreamNames, ctx.autoInclude ?? true));
  return out;
}

/** Checks for pricing.overrides. Keys: `pricing.<upstream>|<model>` per row, `pricing` otherwise. */
export function lintPricing(rows: RawPriceRow[], models: RawModel[], upstreamNames: string[], autoInclude: boolean): Lint[] {
  const out: Lint[] = [];
  const L = (key: string, message: string, severity: LintSeverity = 'error') => out.push({ severity, policy: null, key, message });
  const seen = new Set<string>();
  rows.forEach((r) => {
    const k = `pricing.${priceKey(r)}`, who = `${r.model} on ${r.upstream}`;
    if (!upstreamNames.includes(r.upstream)) L(k, `${who}: "${r.upstream}" isn't a configured upstream (${upstreamNames.join(', ')}).`);
    if (seen.has(priceKey(r))) L(k, `${who} has two price rows.`);
    seen.add(priceKey(r));
    const bad = RATE_KEYS.filter((x) => !(typeof r[x] === 'number' && Number.isFinite(r[x]) && (r[x] as number) > 0 && (r[x] as number) <= 10000));
    if (bad.length) L(k, `${who}: enter all four rates, each above 0 and at most 10000 $ per million tokens (${bad.join(', ')}).`);
    if (!autoInclude && !models.some((m) => m.id === r.model)) L(k, `${who}: has a price row but isn't in the catalog.`, 'warning');
  });
  for (const m of models) for (const u of Object.keys(m.upstream_model ?? {})) {
    if (upstreamNames.includes(u) && !seen.has(priceKey({ upstream: u, model: m.id })))
      L(`pricing.${u}|${m.id}`, `${m.id} on ${u} has no price row. Gateway 2.1.274 then meters it at its built-in list price, or at $5 / $25 per million tokens for a model it doesn't know.`, 'warning');
  }
  return out;
}

/** Lints for the gateway-wide telemetry block. Errors block publish; warnings are shown in review. */
export function lintTelemetry(t: RawTelemetry): Lint[] {
  const out: Lint[] = [];
  const L = (key: string | null, message: string, severity: LintSeverity = 'error') => out.push({ severity, policy: null, key, message });
  const dests = Array.isArray(t.forward_to) ? t.forward_to : [];
  dests.forEach((d, i) => {
    const k = `telemetry.forward_to.${i}`;
    const url = String(d.url ?? '').trim();
    const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url);
    if (!url) L(`${k}.url`, 'Every destination needs a URL.');
    else if (!/^https?:\/\/[^\s]+$/.test(url)) L(`${k}.url`, `"${url}" isn't an http(s) URL.`);
    else if (!local && !RE.https.test(url)) L(`${k}.url`, `${url}: use HTTPS for a destination outside the gateway task.`);
    if (dests.some((x, j) => j < i && String(x.url ?? '').trim() === url)) L(`${k}.url`, `${url} is listed twice.`);
    const on = d.metrics !== false || d.logs === true || d.traces === true;
    if (!on) L(`${k}`, `${url || 'This destination'} has every signal off, so nothing is sent to it.`);
    if (d.logs === true || d.traces === true) L(`${k}`, `${url}: logs and traces carry commands, file paths and tool inputs. Make sure that destination may hold them.`, 'warning');
  });
  for (const [k, v] of Object.entries(t.resource_attributes ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k)) L(`telemetry.resource_attributes.${k}`, `"${k}" isn't a valid attribute name. Use letters, digits, ".", "_" and "-".`);
    if (typeof v !== 'string' || !v.trim()) L(`telemetry.resource_attributes.${k}`, `${k} needs a value.`);
  }
  return out;
}

/** What a telemetry draft changes, for review and the publish log. */
export function telemetryChanges(before: RawTelemetry, after: RawTelemetry): Change[] {
  const out: Change[] = [];
  const norm = (d: RawDestination) => ({ url: String(d.url ?? '').trim(), metrics: d.metrics !== false, logs: d.logs === true, traces: d.traces === true });
  const bd = (before.forward_to ?? []).map(norm), ad = (after.forward_to ?? []).map(norm);
  for (const d of ad) {
    const b = bd.find((x) => x.url === d.url);
    if (!b) out.push({ policy: 'Destinations', kind: 'added', key: 'forward_to', after: d.url });
    else if (JSON.stringify(b) !== JSON.stringify(d)) out.push({ policy: 'Destinations', kind: 'changed', key: `forward_to.${d.url}`, before: signals(b), after: signals(d) });
  }
  for (const b of bd) if (!ad.some((x) => x.url === b.url)) out.push({ policy: 'Destinations', kind: 'removed', key: 'forward_to', before: b.url });
  const ba = before.resource_attributes ?? {}, aa = after.resource_attributes ?? {};
  for (const [k, v] of Object.entries(aa)) { if (!(k in ba)) out.push({ policy: 'Resource attributes', kind: 'set', key: k, after: v }); else if (ba[k] !== v) out.push({ policy: 'Resource attributes', kind: 'changed', key: k, before: ba[k], after: v }); }
  for (const k of Object.keys(ba)) if (!(k in aa)) out.push({ policy: 'Resource attributes', kind: 'unset', key: k, before: ba[k] });
  return out;
}
const signals = (d: { metrics: boolean; logs: boolean; traces: boolean }) => (['metrics', 'logs', 'traces'] as const).filter((k) => d[k]).join(' + ') || 'nothing';

/* ---------- change lists, used by review and rebase ---------- */

export interface Change { policy: string; kind: 'added' | 'removed' | 'moved' | 'set' | 'unset' | 'changed'; key: string | null; before?: unknown; after?: unknown }

/**
 * Flatten a policy into `key → value` at the granularity the editor works in (cli.<k>, cli.permissions.<k>,
 * cli.env.<k>, desktop.<k>, and extra.<k> for policy-level keys). Review, the publish log and rebase all go through
 * this, so a key it leaves out is invisible to review and dropped by a rebase.
 */
export function flatten(p: RawPolicy): Record<string, unknown> {
  const out: Record<string, unknown> = { name: p.name ?? undefined, 'match.groups': p.match.groups, 'match.email_domain': p.match.email_domain };
  const cli = isObj(p.cli) ? p.cli : {};
  for (const [k, v] of Object.entries(cli)) {
    if (k === 'permissions' && isObj(v)) for (const [pk, pv] of Object.entries(v)) out[`cli.permissions.${pk}`] = pv;
    else if (k === 'env' && isObj(v)) for (const [ek, ev] of Object.entries(v)) out[`cli.env.${ek}`] = ev;
    else out[`cli.${k}`] = v;
  }
  if (p.desktop !== undefined && p.desktop !== null) { out.desktop = true; for (const [k, v] of Object.entries(p.desktop)) out[`desktop.${k}`] = v; }
  // Last, so unflatten builds the same key order readEditable does ({ match, name, cli, desktop, extra }).
  if (isObj(p.extra)) for (const [k, v] of Object.entries(p.extra)) out[`extra.${k}`] = v;
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}
export function unflatten(flat: Record<string, unknown>): RawPolicy {
  const p: RawPolicy = { match: {} };
  for (const [k, v] of Object.entries(flat)) {
    if (v === undefined) continue;
    if (k === 'name') p.name = v as string;
    else if (k === 'match.groups') p.match.groups = v as string[];
    else if (k === 'match.email_domain') p.match.email_domain = v as string;
    else if (k === 'desktop') { if (v) p.desktop = p.desktop ?? {}; }
    else if (k.startsWith('extra.')) { p.extra = p.extra ?? {}; p.extra[k.slice(6)] = v; }
    else if (k.startsWith('cli.permissions.')) { p.cli = p.cli ?? {}; const perms = (p.cli.permissions = (p.cli.permissions as Dict) ?? {}); perms[k.slice(16)] = v; }
    else if (k.startsWith('cli.env.')) { p.cli = p.cli ?? {}; const env = (p.cli.env = (p.cli.env as Dict) ?? {}); env[k.slice(8)] = v; }
    else if (k.startsWith('cli.')) { p.cli = p.cli ?? {}; p.cli[k.slice(4)] = v; }
    else if (k.startsWith('desktop.')) { p.desktop = p.desktop ?? {}; p.desktop[k.slice(8)] = v; }
  }
  return p;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Changes from one policy list to another, matched by identity (match rule), then by name. */
export function diffPolicies(before: RawPolicy[], after: RawPolicy[], ids?: { before: string[]; after: string[] }): Change[] {
  const idB = ids?.before ?? before.map(matchKey), idA = ids?.after ?? after.map(matchKey);
  const out: Change[] = [];
  after.forEach((p, i) => {
    const j = idB.indexOf(idA[i]);
    if (j < 0) { out.push({ policy: policyLabel(p), kind: 'added', key: null, after: i }); return; }
    const fb = flatten(before[j]), fa = flatten(p);
    for (const k of new Set([...Object.keys(fb), ...Object.keys(fa)])) {
      if (k === 'match.groups' || k === 'match.email_domain') { if (!same(fb[k], fa[k])) out.push({ policy: policyLabel(p), kind: 'changed', key: k, before: fb[k], after: fa[k] }); continue; }
      if (!(k in fa)) out.push({ policy: policyLabel(p), kind: 'unset', key: k, before: fb[k] });
      else if (!(k in fb)) out.push({ policy: policyLabel(p), kind: 'set', key: k, after: fa[k] });
      else if (!same(fb[k], fa[k])) out.push({ policy: policyLabel(p), kind: 'changed', key: k, before: fb[k], after: fa[k] });
    }
  });
  before.forEach((p, j) => { if (!idA.includes(idB[j])) out.push({ policy: policyLabel(p), kind: 'removed', key: null, before: j }); });
  const orderB = idB.filter((x) => idA.includes(x)), orderA = idA.filter((x) => idB.includes(x));
  if (!same(orderB, orderA)) out.push({ policy: '(order)', kind: 'moved', key: 'order', before: orderB.map((x) => policyLabel(before[idB.indexOf(x)])), after: orderA.map((x) => policyLabel(after[idA.indexOf(x)])) });
  return out;
}

export interface Conflict { policy: string; key: string; base: unknown; mine: unknown; theirs: unknown; union: boolean }
/** Keys that add to the base list, so "combine" is a valid resolution. */
const UNION_KEYS = /^(cli\.permissions\.(ask|deny)|cli\.deniedMcpServers|desktop\.disabledBuiltinTools)$/;

/**
 * Three-way, key-level rebase of a draft onto a newer published list. Draft policies carry a stable `_id`
 * (their identity in the base the draft started from), so a renamed or re-matched policy still lines up.
 */
export function rebase(base: RawPolicy[], mine: RawPolicy[], theirs: RawPolicy[], idsMine: string[], resolutions: Record<string, 'mine' | 'theirs' | 'union'> = {}): { result: RawPolicy[]; ids: string[]; conflicts: Conflict[]; orderConflict: boolean } {
  const idBase = base.map(matchKey), idTheirs = theirs.map(matchKey);
  const conflicts: Conflict[] = [];
  const result: RawPolicy[] = [];
  /** Identity of each result entry: its key in `theirs` (the new base), or my draft id for policies I added. */
  const idOf = new Map<RawPolicy, string>();
  const push = (p: RawPolicy, id: string) => { result.push(p); idOf.set(p, id); };
  const handled = new Set<number>();
  // Policies in theirs, with my key-level changes applied on top.
  theirs.forEach((t, ti) => {
    const bi = idBase.indexOf(idTheirs[ti]);
    const mi = bi >= 0 ? idsMine.indexOf(idBase[bi]) : -1;
    if (bi >= 0 && mi < 0 && idsMine.length) return; // I deleted it
    if (mi >= 0) handled.add(mi);
    if (mi < 0) { push(t, idTheirs[ti]); return; }
    const fb = flatten(base[bi]), fm = flatten(mine[mi]), ft = flatten(t);
    const out: Record<string, unknown> = { ...ft };
    for (const k of new Set([...Object.keys(fb), ...Object.keys(fm), ...Object.keys(ft)])) {
      const mineChanged = !same(fb[k], fm[k]), theirsChanged = !same(fb[k], ft[k]);
      if (!mineChanged) continue;
      if (!theirsChanged || same(fm[k], ft[k])) { out[k] = fm[k]; continue; }
      const id = `${idTheirs[ti]}|${k}`;
      const r = resolutions[id];
      const union = UNION_KEYS.test(k);
      if (r === 'mine') out[k] = fm[k];
      else if (r === 'theirs') out[k] = ft[k];
      else if (r === 'union' && union) out[k] = [...new Set([...arr(ft[k]), ...arr(fm[k])])];
      else conflicts.push({ policy: policyLabel(t), key: id, base: fb[k], mine: fm[k], theirs: ft[k], union });
    }
    push(unflatten(out), idTheirs[ti]);
  });
  // Policies I edited that the other publish removed (or re-matched): ask, unless resolved.
  mine.forEach((m, mi) => {
    const bi = idBase.indexOf(idsMine[mi]);
    if (handled.has(mi) || bi < 0 || same(flatten(base[bi]), flatten(m))) return;
    const id = `${idsMine[mi]}|*`;
    if (resolutions[id] === 'mine') { const b = result.findIndex(isBase); result.splice(b >= 0 && !isBase(m) ? b : result.length, 0, m); idOf.set(m, idsMine[mi]); }
    else if (resolutions[id] !== 'theirs') conflicts.push({ policy: policyLabel(m), key: id, base: base[bi], mine: m, theirs: null, union: false });
  });
  // Policies I added go just above the base.
  mine.forEach((m, mi) => {
    if (handled.has(mi) || idBase.includes(idsMine[mi])) return;
    const b = result.findIndex(isBase);
    result.splice(b >= 0 ? b : result.length, 0, m); idOf.set(m, idsMine[mi]);
  });
  const myOrderChanged = !same(idsMine.filter((x) => idBase.includes(x)), idBase.filter((x) => idsMine.includes(x)));
  const theirOrderChanged = !same(idTheirs.filter((x) => idBase.includes(x)), idBase.filter((x) => idTheirs.includes(x)));
  const orderConflict = myOrderChanged && theirOrderChanged && resolutions['order'] === undefined;
  if (myOrderChanged && (!theirOrderChanged || resolutions['order'] === 'mine')) {
    // My order for the policies I know about; ids in theirs equal ids in base for those.
    const rank = (p: RawPolicy) => { const r = idsMine.indexOf(idOf.get(p)!); return r < 0 ? 1e6 : r; };
    result.sort((a, b) => rank(a) - rank(b));
  }
  return { result, ids: result.map((p) => idOf.get(p)!), conflicts, orderConflict };
}
