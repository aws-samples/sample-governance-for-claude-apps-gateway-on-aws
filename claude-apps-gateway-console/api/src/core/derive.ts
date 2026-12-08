// Derived views of a policy: what Claude Desktop would receive from /user/bootstrap, what Claude
// Code receives at /managed/settings, and the flattened allow/deny/ask/lock table. All computed
// from the saved config per the gateway documentation; the UI labels them "derived".
import type { NormalizedConfig, Policy, AccessListRow } from '../shared/types.js';
import { versionAtLeast } from '../shared/policyEdit.js';
import { BUILTIN_MODELS, type BuiltinModel } from './builtinModels.js';

type Dict = Record<string, unknown>;
const arr = <T = string>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const dict = (v: unknown): Dict => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : {});

/**
 * Bare tool names in permissions.deny (no parenthesised scope) flow to Desktop as disabledBuiltinTools. The gateway
 * leaves out mcp__ rules (an MCP tool isn't a built-in tool).
 */
export function bareDenies(cli: Dict): string[] {
  return arr<string>(dict(cli.permissions).deny).filter((r) => !/\(/.test(r) && !r.startsWith('mcp__'));
}

/* ---------- which models a policy serves (gateway 2.1.299+ also applies deniedModels / availableModelsMatch) ---------- */

/** The gateway's served model list: the models: catalog, plus its built-ins when auto_include_builtin_models is on. */
function servedModels(cfg: NormalizedConfig): Array<{ id: string; label: string }> {
  const out = new Map<string, { id: string; label: string }>();
  for (const m of cfg.models) out.set(m.id, { id: m.id, label: m.label ?? m.id });
  if (cfg.autoIncludeBuiltinModels) for (const b of BUILTIN_MODELS) if (!out.has(b.firstParty) && servable(cfg, b)) out.set(b.firstParty, { id: b.firstParty, label: b.firstParty });
  return [...out.values()];
}
/** A built-in a configured upstream can serve (it has that provider's id, or the upstream is the Anthropic API). */
function servable(cfg: NormalizedConfig, b: BuiltinModel): boolean {
  return cfg.upstreams.some((u) => u.provider === 'anthropic' || !!(b as unknown as Record<string, string | undefined>)[String(u.provider)]);
}
/**
 * Does a policy's allow/deny rules let it request `id`? Exact ids only: an entry that names the model's id. The
 * gateway's own matcher (2.1.309) also folds family aliases (`opus`), dated and provider spellings, version prefixes
 * and wildcards; the console doesn't reimplement that, it flags the preview as approximate instead (modelRulesExact).
 * deniedModels applies from 2.1.299 (earlier gateways refuse the key at boot).
 */
export function policyAllowsModel(cli: Dict, id: string, gatewayVersion: string | null): boolean {
  const lower = id.toLowerCase();
  const allow = Array.isArray(cli.availableModels) ? arr<string>(cli.availableModels).map((x) => x.trim().toLowerCase()) : null;
  if (allow && !allow.includes(lower)) return false;
  if (versionAtLeast(gatewayVersion, '2.1.299') !== false && arr<string>(cli.deniedModels).some((x) => x.trim().toLowerCase() === lower)) return false;
  return true;
}
/**
 * True when every availableModels / deniedModels entry is the exact id of a model the gateway serves and no match mode
 * is set, so policyAllowsModel gives the gateway's own answer. Otherwise the model list in a preview is approximate.
 */
export function modelRulesExact(cfg: NormalizedConfig, cli: Dict): boolean {
  const ids = new Set(servedModels(cfg).map((m) => m.id.toLowerCase()));
  const lists = [...arr<string>(cli.availableModels), ...arr<string>(cli.deniedModels)];
  return cli.availableModelsMatch === undefined && lists.every((x) => ids.has(x.trim().toLowerCase()));
}
/** 1M context for Desktop (gateway 2.1.284+): the model's catalog entry supports the 1M window. */
function supports1m(cfg: NormalizedConfig, id: string): boolean {
  const b = builtinOf(id);
  return !!b?.supports1m && !cfg.models.some((m) => m.id === id && Object.values(m.upstreamModel).some((u) => { const x = builtinOf(u); return x !== null && !x.supports1m; }));
}

/* ---------- what the gateway changes in a desktop: overlay before serving it (read from claude 2.1.309 / 2.1.284) ---------- */

const SCOPE_ONLY = ['scope', 'appendOfflineAccess', 'scopes', 'additionalRedirectReferrerHosts'];
/** How Claude Desktop finds the authorization server of a "byo" or "hosted" client. */
function asSelectionOf(o: Dict): Dict {
  if (o.tenantId) return { via: 'tenant', tenantId: o.tenantId };
  if (Array.isArray(o.authorizationServer) && o.authorizationServer.length > 0) return { via: 'issuer', authorizationServer: o.authorizationServer };
  if (o.authorizationUrl && o.tokenUrl) return { via: 'explicit', authorizationUrl: o.authorizationUrl, tokenUrl: o.tokenUrl };
  return { via: 'prm' };
}
/**
 * managedMcpServers[].oauth as the gateway serves it: its bundled Claude Desktop schema reads the value and adds `mode`
 * and `asSelection`. `true`, or only empty scope settings: dynamic client registration ({ mode: "dcr" }). A clientId,
 * or only scope / appendOfflineAccess / additionalRedirectReferrerHosts: bring your own client ("byo"). An explicit
 * mode is kept. byo and hosted get asSelection (tenantId, else authorizationServer, else authorizationUrl + tokenUrl,
 * else the server's protected-resource metadata "prm"). Null entries, a written asSelection and an empty scope are
 * dropped; false or null drops the key. Live on 2.1.274 and 2.1.309 for this deployment's web-search server. A shape
 * the schema refuses is shown as written (the gateway check reports it); keys the schema doesn't know aren't stripped.
 */
export function desktopMcpOauth(v: unknown): unknown {
  if (v === true) return { mode: 'dcr' };
  if (v === false || v === null || v === undefined) return undefined;
  if (!isDict(v)) return v;
  const t: Dict = {};
  for (const [k, x] of Object.entries(v)) if (x !== null && x !== undefined) t[k] = x;
  delete t.asSelection;
  if (typeof t.scope === 'string' && t.scope.trim() === '') delete t.scope;
  if (typeof t.additionalRedirectReferrerHosts === 'string' && t.additionalRedirectReferrerHosts.trim() === '') delete t.additionalRedirectReferrerHosts;
  let o: Dict;
  if (t.mode !== undefined) o = t;
  else if (Object.keys(t).every((k) => SCOPE_ONLY.includes(k))) o = t.scope !== undefined || t.appendOfflineAccess !== undefined || t.additionalRedirectReferrerHosts !== undefined ? { ...t, mode: 'byo' } : { mode: 'dcr' };
  else if (typeof t.clientId === 'string' && t.clientId.trim() !== '') o = { ...t, clientId: t.clientId.trim(), mode: 'byo' };
  else return t;
  return o.mode === 'dcr' ? o : { ...o, asSelection: asSelectionOf(o) };
}
function desktopMcpServers(v: unknown): unknown {
  if (!Array.isArray(v)) return v;
  return v.map((s) => {
    if (!isDict(s) || !('oauth' in s)) return s;
    const oauth = desktopMcpOauth(s.oauth);
    if (oauth !== undefined) return { ...s, oauth };
    const { oauth: _dropped, ...rest } = s;
    return rest;
  });
}
const isDict = (v: unknown): v is Dict => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * otlpResourceAttributes in the bootstrap: telemetry.resource_attributes, then the signed-in person's identity:
 * enduser.id (their email, else their sub), user.email, user.groups (comma-joined, only when the sign-in carries
 * groups), enduser.sub. The gateway refuses resource_attributes under enduser., user. or identity., so the two never overlap.
 */
function otlpResourceAttributes(cfg: NormalizedConfig): Dict {
  return { ...(cfg.telemetry.resource_attributes ?? {}), 'enduser.id': '<from session>', 'user.email': '<from session>', 'user.groups': '<from session, when it carries groups>', 'enduser.sub': '<from session>' };
}

export function desktopPreview(cfg: NormalizedConfig, p: Policy, gatewayVersion: string | null = null): Dict | null {
  if (!p.effective.desktop) return null; // gateway returns 404 for this policy
  const cli = p.effective.cli;
  const d = p.effective.desktop;
  const egress = (d.coworkEgressAllowedHosts as string[] | undefined) ?? arr<string>(dict(dict(cli.sandbox).network).allowedDomains);
  const disabled = [...new Set([...bareDenies(cli), ...arr<string>(d.disabledBuiltinTools)])];
  const telemetryOn = cfg.telemetry.forward_to.length > 0 && !!cfg.listen.public_url;
  // The gateway builds Desktop's list from the models it serves that the policy may request, one entry per model
  // ({ name, labelOverride when the label differs, supports1m on 2.1.284+ unless the policy turns 1M off }).
  const no1m = (() => { const v = dict(cli.env).CLAUDE_CODE_DISABLE_1M_CONTEXT; return v === true || v === 1 || (typeof v === 'string' && /^(1|true|yes|on)$/i.test(v)); })();
  const with1m = versionAtLeast(gatewayVersion, '2.1.284') === true && !no1m;
  const inferenceModels = servedModels(cfg).filter((m) => policyAllowsModel(cli, m.id, gatewayVersion)).map((m) => ({
    name: m.id, ...(m.label !== m.id ? { labelOverride: m.label } : {}), ...(with1m && supports1m(cfg, m.id) ? { supports1m: true } : {}),
  }));
  // Keys in the gateway's order (2.1.309): connection, telemetry, models, what the Claude Code settings imply, the overlay.
  const out: Dict = {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: cfg.listen.public_url,
    inferenceCredentialKind: 'interactive',
    ...(telemetryOn ? { otlpEndpoint: cfg.listen.public_url, otlpProtocol: 'http/protobuf', otlpResourceAttributes: otlpResourceAttributes(cfg) } : {}),
    inferenceModels,
    ...(disabled.length ? { disabledBuiltinTools: disabled } : {}),
    ...(egress.length ? { coworkEgressAllowedHosts: egress } : {}),
  };
  for (const [k, v] of Object.entries(d)) if (!(k in out) && k !== 'coworkEgressAllowedHosts' && k !== 'disabledBuiltinTools') out[k] = k === 'managedMcpServers' ? desktopMcpServers(v) : v;
  if (d.coworkEgressAllowedHosts) out.coworkEgressAllowedHosts = d.coworkEgressAllowedHosts;
  return out;
}

/* ---------- modelPricing the gateway pushes to Claude Code (pricing: block) ---------- */

/** The gateway's built-in model a name refers to: any provider id, compared case-insensitively. */
function builtinOf(name: string): BuiltinModel | null {
  const n = name.toLowerCase();
  return BUILTIN_MODELS.find((m) => PROVIDER_KEYS.some((k) => m[k]?.toLowerCase() === n)) ?? null;
}
const PROVIDER_KEYS = ['firstParty', 'bedrock', 'vertex', 'foundry', 'anthropicAws', 'anthropicGoogleCloud', 'mantle', 'gateway'] as const;
/** Same model, ignoring a region/`anthropic.` prefix, a `-vN[:M]` suffix and `@date`: the family fallback when no row names the model exactly. */
function canonicalBuiltin(name: string): string | null {
  const strip = (s: string) => s.toLowerCase().replace(/^(?:[a-z-]+\.)?anthropic\./, '').replace(/-v\d+(?::\d+)?$/, '').replace(/@/, '-');
  const want = strip(name);
  return BUILTIN_MODELS.find((m) => PROVIDER_KEYS.some((k) => m[k] && strip(m[k]!) === want))?.id ?? null;
}
/** One identity per model: the built-in model when it is one, else the name itself. */
const modelKey = (name: string) => { const b = builtinOf(name); return b ? `builtin:${b.id}` : `string:${name.toLowerCase()}`; };

/**
 * What the gateway sends as `modelPricing` (claude 2.1.274): one entry per model named by a pricing.overrides row or
 * the models: catalog (override rows by their first-party id when they name a built-in model), priced by the row for
 * the first upstream that serves the model, matched on the upstream model id, then the name, then the same built-in
 * model; plus `multiplier` when it isn't 1. Null when there's nothing to push.
 */
export function pushedModelPricing(cfg: NormalizedConfig): Dict | null {
  const pr = cfg.pricing;
  if (!pr) return null;
  const rows = arr<Dict>(pr.overrides).filter((r) => r && typeof r === 'object').map((r) => ({ ...r, upstream: String(r.upstream ?? ''), model: String(r.model ?? '') }) as Dict & { upstream: string; model: string });
  const multiplier = typeof pr.multiplier === 'number' ? pr.multiplier : 1;
  const seen = new Set<string>(), names: string[] = [];
  for (const n of [...rows.map((r) => builtinOf(r.model)?.firstParty ?? r.model), ...cfg.models.map((m) => m.id)]) {
    const k = modelKey(n);
    if (!seen.has(k)) { seen.add(k); names.push(n); }
  }
  const resolve = (name: string): { upstream: string; model: string } | null => {
    const b = builtinOf(name);
    const entry = cfg.models.find((m) => m.id.toLowerCase() === name.toLowerCase() || (b !== null && builtinOf(m.id) === b));
    for (const u of cfg.upstreams) {
      const uname = String(u.name ?? u.provider ?? ''), provider = String(u.provider ?? '');
      const direct = entry?.upstreamModel[uname];
      if (direct) return { upstream: uname, model: direct };
      if (b && (cfg.autoIncludeBuiltinModels || entry)) {
        const id = provider === 'anthropic' ? b.firstParty : (b as unknown as Record<string, string | undefined>)[provider];
        if (id) return { upstream: uname, model: id };
      }
    }
    return null;
  };
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const overrides: Array<[string, Dict]> = [];
  for (const name of names) {
    const at = resolve(name);
    if (!at) continue;
    const mine = rows.filter((r) => r.upstream === at.upstream);
    const family = canonicalBuiltin(at.model) ?? canonicalBuiltin(name);
    const row = mine.find((r) => same(r.model, at.model)) ?? mine.find((r) => same(r.model, name)) ?? (family ? mine.find((r) => canonicalBuiltin(r.model) === family) : undefined);
    if (row) overrides.push([name, { input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write }]);
  }
  if (!overrides.length && multiplier === 1) return null;
  return { ...(multiplier !== 1 ? { multiplier } : {}), ...(overrides.length ? { overrides: Object.fromEntries(overrides) } : {}) };
}

/**
 * Whether /managed/settings serves this policy to Claude Desktop sessions (user agent
 * `claude-cli/<v> (…, local-agent | claude-desktop | claude-desktop-3p, …)`: Cowork and the other sessions Desktop
 * hosts). Up to 2.1.308 every signed-in client got it. From 2.1.309 those sessions get `404 not served to Claude
 * Desktop sessions` unless the file writes the block under `code` or the policy sets (or inherits)
 * `serve_to_desktop: true`.
 *
 * Desktop's Code tab is separate: it applies managed Claude Code settings only when the bootstrap marks them
 * gateway-managed, which the gateway does only for a `code:` file (2.1.309 boot warning, and the binary sets
 * `inferenceGatewayManagedClaudeCode` only when the policy is under `code:`). `serve_to_desktop` doesn't change that,
 * so this says Cowork, not the Code tab.
 */
export interface DesktopSessions { served: boolean; reason: 'all_clients' | 'serve_to_desktop' | 'code_block' | 'withheld' | 'opted_out'; gatewayVersion: string | null }
export function desktopSessions(p: Policy, gatewayVersion: string | null): DesktopSessions {
  if (versionAtLeast(gatewayVersion, '2.1.309') !== true) return { served: true, reason: 'all_clients', gatewayVersion };
  if (p.underCode) return { served: Object.keys(p.effective.cli).length > 0, reason: 'code_block', gatewayVersion };
  if (p.serveToDesktop === true) return { served: true, reason: 'serve_to_desktop', gatewayVersion };
  return { served: false, reason: p.serveToDesktop === false ? 'opted_out' : 'withheld', gatewayVersion };
}

export function claudeCodePreview(cfg: NormalizedConfig, p: Policy): Dict {
  const out: Dict = { ...p.effective.cli };
  // The gateway fills modelPricing from pricing: unless the policy sets its own multiplier or overrides
  // (or sets it to {}); other keys a policy sets stay alongside.
  const pushed = pushedModelPricing(cfg);
  const own = out.modelPricing;
  if (pushed && (own === undefined || (own && typeof own === 'object' && !Array.isArray(own) && Object.keys(own).length > 0 && (own as Dict).multiplier === undefined && (own as Dict).overrides === undefined))) {
    out.modelPricing = { ...dict(own), ...pushed };
  }
  if (cfg.telemetry.forward_to.length && cfg.listen.public_url) {
    const sig = (k: 'metrics' | 'logs' | 'traces') => (cfg.telemetry.forward_to.some((d) => d[k]) ? 'otlp' : 'none');
    out.env = {
      ...dict(out.env),
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_METRICS_EXPORTER: sig('metrics'), OTEL_LOGS_EXPORTER: sig('logs'), OTEL_TRACES_EXPORTER: sig('traces'),
      OTEL_EXPORTER_OTLP_ENDPOINT: cfg.listen.public_url, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    };
  }
  return out;
}

const list = (v: unknown) => arr<string>(v);
const kv = (o: unknown, want: string) => Object.entries(dict(o)).filter(([, v]) => v === want).map(([k]) => k);

export function accessLists(cfg: NormalizedConfig, p: Policy): AccessListRow[] {
  const cli = p.effective.cli, d = p.effective.desktop ?? {};
  const perms = dict(cli.permissions), sb = dict(cli.sandbox), net = dict(sb.network), fs = dict(sb.filesystem);
  const lock = (key: string, v: unknown) => ({ key, on: v === true });
  const rows: AccessListRow[] = [
    { dimension: 'Identity', allow: [...list(cfg.oidc.allowed_email_domains).map((x) => `domain:${x}`), ...list(cfg.oidc.allowed_groups).map((x) => `group:${x}`)], deny: [], ask: [], lock: null, enforcement: 'server', appliesTo: 'sign-in', definedIn: ['oidc.allowed_email_domains', 'oidc.allowed_groups'] },
    { dimension: 'Inbound network', allow: cfg.accessControl.allow_cidrs, deny: cfg.accessControl.deny_cidrs, ask: [], lock: null, enforcement: 'server', appliesTo: 'gateway', note: 'Also enforced by the load balancer security group (ALB ingress changes are Redeploy via CDK)', definedIn: ['access_control'] },
    { dimension: 'Models', allow: list(cli.availableModels), deny: ['everything else → 400'], ask: [], lock: lock('enforceAvailableModels', cli.enforceAvailableModels), enforcement: 'server', appliesTo: 'Code · Desktop', definedIn: ['managed.policies[].cli.availableModels'] },
    { dimension: 'Tools', allow: [...list(perms.allow), ...kv(d.builtinToolPolicy, 'allow').map((t) => `desktop:${t}`)], deny: [...list(perms.deny), ...list(d.disabledBuiltinTools).map((t) => `desktop:${t}`)], ask: [...list(perms.ask), ...kv(d.builtinToolPolicy, 'ask').map((t) => `desktop:${t}`)], lock: lock('allowManagedPermissionRulesOnly', cli.allowManagedPermissionRulesOnly), enforcement: 'device', appliesTo: 'Code · Desktop', definedIn: ['cli.permissions', 'desktop.disabledBuiltinTools', 'desktop.builtinToolPolicy'] },
    { dimension: 'Egress (tools)', allow: [...list(net.allowedDomains), ...list(d.coworkEgressAllowedHosts).map((h) => `desktop:${h}`), ...list(d.builtinBrowserAllowedDomains).map((h) => `browser:${h}`)], deny: list(d.builtinBrowserBlockedDomains).map((h) => `browser:${h}`), ask: [], lock: lock('allowManagedNetworkDomainsOnly', cli.allowManagedNetworkDomainsOnly), enforcement: 'device', appliesTo: 'Code sandbox · Cowork · browser', note: list(net.allowedDomains).length + list(d.coworkEgressAllowedHosts).length === 0 ? 'Empty: sandboxed tools reach the gateway host only' : undefined, definedIn: ['cli.sandbox.network.allowedDomains', 'desktop.coworkEgressAllowedHosts'] },
    { dimension: 'Files', allow: [...list(fs.allowRead), ...list(perms.additionalDirectories), ...arr<Dict>(d.allowedWorkspaceFolders).map((f) => `${f.path}${f.mode === 'ro' ? ' (ro)' : ''}`)], deny: [...list(fs.denyRead), ...(perms.blockReadsOutsideWorkingDirectories === true || d.blockReadsOutsideWorkingDirectories === true ? ['reads outside working directories'] : [])], ask: [], lock: lock('allowManagedReadPathsOnly', cli.allowManagedReadPathsOnly), enforcement: 'device', appliesTo: 'Code · Cowork', definedIn: ['cli.sandbox.filesystem', 'desktop.allowedWorkspaceFolders'] },
    { dimension: 'MCP servers', allow: [...Object.keys(dict(cli.managedMcpServers)).map((n) => `managed:${n}`), ...arr<Dict>(d.managedMcpServers).map((s) => `desktop-managed:${s.name}`), ...arr<Dict>(cli.allowedMcpServers).map((s) => String(s.serverName ?? s.serverUrl ?? s.serverCommand)), ...arr<Dict>(d.allowedPluginMcpServers).map((s) => `plugin:${s.serverUrl}`)], deny: [...arr<Dict>(cli.deniedMcpServers).map((s) => String(s.serverName ?? s.serverUrl ?? s.serverCommand)), ...arr<Dict>(d.deniedPluginMcpServers).map((s) => `plugin:${s.serverUrl}`), ...(d.isLocalDevMcpEnabled === false ? ['user-added local servers'] : []), ...(cli.disableClaudeAiConnectors === true ? ['claude.ai connectors'] : [])], ask: arr<Dict>(d.managedMcpServers).flatMap((s) => kv(s.toolPolicy, 'ask').map((t) => `${s.name}/${t}`)), lock: lock('allowManagedMcpServersOnly', cli.allowManagedMcpServersOnly), enforcement: 'device', appliesTo: 'Code · Desktop', definedIn: ['cli.managedMcpServers', 'cli.allowedMcpServers', 'cli.deniedMcpServers', 'desktop.managedMcpServers', 'desktop.isLocalDevMcpEnabled'] },
    { dimension: 'Plugins & marketplaces', allow: [...list(cli.strictKnownMarketplaces), ...arr<Dict>(d.allowedPluginMarketplaces).map((m) => String(m.repo ?? m.url))], deny: [...(d.userPluginMarketplacesEnabled === false ? ['user-added marketplaces'] : []), ...(d.userPluginUploadsEnabled === false ? ['user plugin uploads'] : [])], ask: arr<Dict>(d.orgPluginSettings).flatMap((s) => arr<Dict>(s.tools).filter((t) => t.permission === 'ask').map((t) => `${s.serverName}/${t.toolName}`)), lock: cli.strictKnownMarketplaces ? { key: 'strictKnownMarketplaces', on: true } : { key: 'strictKnownMarketplaces', on: false }, enforcement: 'device', appliesTo: 'Code · Desktop', definedIn: ['cli.strictKnownMarketplaces', 'desktop.allowedPluginMarketplaces', 'desktop.orgPluginSettings'] },
    { dimension: 'Hooks', allow: Object.keys(dict(cli.hooks)).map((h) => `managed:${h}`), deny: [], ask: [], lock: lock('allowManagedHooksOnly', cli.allowManagedHooksOnly), enforcement: 'device', appliesTo: 'Code', note: 'Pushed hooks require a one-time user approval', definedIn: ['cli.hooks'] },
    { dimension: 'Desktop extensions', allow: d.isDesktopExtensionEnabled === true ? ['enabled'] : d.isDesktopExtensionEnabled === false ? [] : ['default (off)'], deny: d.isDesktopExtensionEnabled === false ? ['all extensions'] : [], ask: [], lock: lock('isDesktopExtensionSignatureRequired', d.isDesktopExtensionSignatureRequired), enforcement: 'device', appliesTo: 'Desktop', definedIn: ['desktop.isDesktopExtensionEnabled', 'desktop.isDesktopExtensionSignatureRequired'] },
    { dimension: 'SSH hosts', allow: list(d.sshHostAllowlist), deny: [], ask: [], lock: null, enforcement: 'device', appliesTo: 'Desktop Code tab', definedIn: ['desktop.sshHostAllowlist'] },
    { dimension: 'Providers', allow: [], deny: [], ask: [], lock: null, enforcement: 'mdm', appliesTo: 'device-resident', note: 'allowedProviders / forceLogin* are MDM-only keys; not deliverable by the gateway', definedIn: ['managed-settings.json (device)'] },
  ];
  // Everything in gateway.yaml needs an image rebuild; the Providers row is device-resident (MDM).
  for (const r of rows) r.propagation = r.dimension === 'Providers' ? 'mdm' : 'redeploy';
  return rows;
}
