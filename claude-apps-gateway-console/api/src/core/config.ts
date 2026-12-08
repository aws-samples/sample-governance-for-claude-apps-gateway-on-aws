// Loads the stamped gateway.yaml (S3 config bucket in the deployed stack, a file in local dev), normalizes it
// for the UI, redacts anything secret-shaped, and computes the SHA-256 the gateway logs in its
// `config.load` audit event so the console can prove "running == saved".
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import yaml from 'js-yaml';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { Aws } from './aws.js';
import type { Settings } from './env.js';
import { cached, TTL } from './cache.js';
import type { NormalizedConfig, Policy, ModelEntry } from '../shared/types.js';
import { readEditable } from './gatewayYaml.js';
import { cliKeyOf } from '../shared/policyEdit.js';
import { editMode } from './http.js';
import { redactPolicies, redactYaml, SENSITIVE_ENV } from './secrets.js';
import type { RawPolicy } from '../shared/policyEdit.js';

type Dict = Record<string, unknown>;
const asDict = (v: unknown): Dict => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : {});
const asArr = <T = unknown>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

export async function loadRawConfig(aws: Aws, s: Settings): Promise<{ text: string; source: 's3' | 'file' | 'none' }> {
  return cached('config:raw', TTL.medium, async () => {
    // Managed edit mode saves to S3, so S3 is what's saved even when a local file is configured (for Import).
    if (s.configFile && editMode() !== 'managed') {
      try { return { text: await readFile(s.configFile, 'utf8'), source: 'file' as const }; } catch { /* fall through */ }
    }
    if (s.configS3Uri) {
      const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(s.configS3Uri);
      if (m) {
        try {
          const r = await aws.s3.send(new GetObjectCommand({ Bucket: m[1], Key: m[2] }));
          const text = await r.Body?.transformToString('utf-8');
          if (text) return { text, source: 's3' as const };
        } catch { /* fall through */ }
      }
    }
    return { text: '', source: 'none' as const };
  });
}

export function sha256(text: string): string { return createHash('sha256').update(text).digest('hex'); }

// Secret handling lives in core/secrets.ts; these names stay importable from here.
export { redactYaml, SENSITIVE_ENV } from './secrets.js';
function redactEnv(env: unknown): Dict {
  const out: Dict = {};
  for (const [k, v] of Object.entries(asDict(env))) out[k] = SENSITIVE_ENV.test(k) ? '<redacted>' : v;
  return out;
}

/* ---------- a role policy over the catch-all base, the way the gateway merges them ---------- */
// Read from the gateway in the claude 2.1.309 and 2.1.284 binaries (2026-10-30), the same in both:
// - cli: the role's keys replace the base's, except env, modelOverrides and skillOverrides, which merge key by key when
//   both are maps; disabledMcpjsonServers, deniedMcpServers, blockedMarketplaces and deniedModels, which are the union
//   of both lists; permissions, merged key by key with deny and ask the union of both lists; and hooks, merged by event
//   with each event's list the union. A list neither side sets stays unset: no empty list is added.
// - desktop: the role's keys replace the base's; disabledBuiltinTools is the union when both are lists of strings;
//   builtinToolPolicy merges tool by tool when both are maps, and a base value other than "allow" wins.
const MERGE_MAPS = ['env', 'modelOverrides', 'skillOverrides'];
const UNION_LISTS = ['disabledMcpjsonServers', 'deniedMcpServers', 'blockedMarketplaces', 'deniedModels'];
const isMap = (v: unknown): v is Dict => v !== null && typeof v === 'object' && !Array.isArray(v);
const dropUndefined = (o: Dict): Dict => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };
/** Base then role entries, each once (compared as JSON). Unset when neither is a list; [] when both lists are empty. */
function unionLists(a: unknown, b: unknown): unknown[] | undefined {
  const x = Array.isArray(a) ? a : [], y = Array.isArray(b) ? b : [];
  if (!x.length && !y.length) return Array.isArray(a) || Array.isArray(b) ? [] : undefined;
  const seen = new Set<string>(), out: unknown[] = [];
  for (const v of [...x, ...y]) { const k = JSON.stringify(v); if (!seen.has(k)) { seen.add(k); out.push(v); } }
  return out;
}
/** Two maps merged key by key, with `lists` (every key when omitted) as unions. Unset when neither side is a map. */
function mergeMap(a: unknown, b: unknown, lists?: string[]): Dict | undefined {
  const x = isMap(a) ? a : undefined, y = isMap(b) ? b : undefined;
  if (!x && !y) return undefined;
  const out: Dict = { ...x, ...y };
  for (const k of lists ?? Object.keys(out)) out[k] = unionLists(x?.[k], y?.[k]);
  return dropUndefined(out);
}
export function mergePolicy(base: Dict, role: Dict): Dict {
  const out: Dict = { ...base, ...role };
  for (const k of MERGE_MAPS) if (isMap(base[k]) && isMap(role[k])) out[k] = { ...(base[k] as Dict), ...(role[k] as Dict) };
  for (const k of UNION_LISTS) out[k] = unionLists(base[k], role[k]);
  out.permissions = mergeMap(base.permissions, role.permissions, ['deny', 'ask']);
  out.hooks = mergeMap(base.hooks, role.hooks);
  return dropUndefined(out);
}
export function mergeDesktop(base: Dict | null, role: Dict | null): Dict | null {
  if (!base && !role) return null;
  const b = base ?? {}, r = role ?? {};
  const out: Dict = { ...b, ...r };
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (strings(b.disabledBuiltinTools) && strings(r.disabledBuiltinTools)) out.disabledBuiltinTools = [...new Set([...b.disabledBuiltinTools, ...r.disabledBuiltinTools])];
  if (isMap(b.builtinToolPolicy) && isMap(r.builtinToolPolicy)) {
    const merged: Dict = {};
    for (const [k, v] of Object.entries(b.builtinToolPolicy)) if (typeof v === 'string') merged[k] = v;
    for (const [k, v] of Object.entries(r.builtinToolPolicy)) if (typeof v === 'string') merged[k] = v;
    for (const [k, v] of Object.entries(b.builtinToolPolicy)) if (typeof v === 'string' && v !== 'allow') merged[k] = v; // the base's restriction wins
    out.builtinToolPolicy = merged;
  }
  return out;
}

export function normalize(text: string, source: NormalizedConfig['source']): NormalizedConfig {
  const doc = asDict(text ? yaml.load(text) : {});
  const listen = asDict(doc.listen);
  const oidc = { ...asDict(doc.oidc) }; delete oidc.client_secret;
  const session = asDict(doc.session);
  const store = asDict(doc.store);
  const pg = String(store.postgres_url ?? '');
  const pgm = /postgres(?:ql)?:\/\/(?:[^@]*@)?([^:/?]+)(?::\d+)?\/([^?]+)(?:\?(.*))?/.exec(pg);
  const managed = asDict(doc.managed);
  const rawPolicies = asArr<Dict>(managed.policies).map(asDict);
  const baseIdx = rawPolicies.findIndex((p) => Object.keys(asDict(p.match)).length === 0);
  const base = baseIdx >= 0 ? rawPolicies[baseIdx] : null;
  const blockOf = (p: Record<string, unknown> | null) => { const k = p ? cliKeyOf(p) : null; return asDict(k ? p![k] : undefined); };
  // Every policy's Claude Code and Desktop blocks are redacted BEFORE the role/base merge: the merge copies the base's
  // env and MCP servers into each role policy's effective settings, so redacting only the role's own block isn't enough.
  const redacted = (p: Dict | null): { cli: Dict; desktop: Dict | null } => {
    if (!p) return { cli: {}, desktop: null };
    const r = redactPolicies([{ match: {}, cli: blockOf(p), ...(p.desktop ? { desktop: asDict(p.desktop) } : {}) } as RawPolicy])[0];
    const cli = { ...(r.cli ?? {}) };
    if (cli.env) cli.env = redactEnv(cli.env);
    return { cli, desktop: p.desktop ? asDict(r.desktop) : null };
  };
  const { cli: baseCli, desktop: baseDesk } = redacted(base);
  // serve_to_desktop inherits from the base like the gateway merges it (2.1.309: own ?? base).
  const baseServe = typeof base?.serve_to_desktop === 'boolean' ? base.serve_to_desktop : undefined;
  const underCode = rawPolicies.some((p) => cliKeyOf(p) === 'code');

  let names: Array<string | undefined> = [];
  try { names = text ? readEditable(text).policies.map((p) => p.name) : []; } catch { /* names are cosmetic */ }
  const policies: Policy[] = rawPolicies.map((p, index) => {
    const { cli, desktop } = redacted(p);
    const isCatchAll = index === baseIdx;
    const own = typeof p.serve_to_desktop === 'boolean' ? p.serve_to_desktop : undefined;
    const serveToDesktop = isCatchAll ? own : own ?? baseServe;
    return {
      index,
      ...(names[index] && !isCatchAll ? { name: names[index] } : {}),
      match: asDict(p.match) as Policy['match'],
      isCatchAll,
      cli,
      desktop,
      ...(serveToDesktop !== undefined ? { serveToDesktop } : {}),
      ...(own !== undefined ? { serveToDesktopOwn: own } : {}),
      ...(underCode ? { underCode: true } : {}),
      effective: isCatchAll
        ? { cli, desktop }
        : { cli: mergePolicy(baseCli, cli), desktop: mergeDesktop(baseDesk, desktop) },
    };
  });

  const models: ModelEntry[] = asArr<Dict>(doc.models).map(asDict).map((m) => {
    const id = String(m.id);
    const up = asDict(m.upstream_model) as Record<string, string>;
    const first = Object.values(up)[0] ?? '';
    const scope: ModelEntry['profileScope'] = first.startsWith('global.') ? 'global' : first.startsWith('us.') ? 'us' : first.startsWith('eu.') ? 'eu' : first.startsWith('apac.') || first.startsWith('jp.') || first.startsWith('au.') ? 'apac' : 'other';
    const exposed = policies.filter((p) => asArr<string>(asDict(p.effective.cli).availableModels).includes(id)).map((p) => p.index);
    const isDefault = policies.filter((p) => asArr<string>(asDict(p.effective.cli).availableModels)[0] === id).map((p) => p.index);
    return { id, label: (m.label as string) ?? null, upstreamModel: up, exposedByPolicies: exposed, isDefaultFor: isDefault, profileScope: scope };
  });
  // Claude Desktop's default per policy: the first catalog model the policy lists (the gateway keeps catalog order).
  for (const p of policies) {
    if (!p.effective.desktop) continue;
    const allowed = asArr<string>(asDict(p.effective.cli).availableModels);
    const first = models.find((m) => allowed.length === 0 || allowed.includes(m.id));
    if (first) (first.isDesktopDefaultFor ??= []).push(p.index);
  }
  for (const m of models) m.isDesktopDefaultFor ??= [];

  const admin = asDict(doc.admin);
  const tele = asDict(doc.telemetry);
  const ac = asDict(doc.access_control);

  return {
    sha256: text ? sha256(text) : null,
    source,
    listen: { public_url: listen.public_url as string, port: listen.port as number, trusted_proxies: asArr<string>(listen.trusted_proxies) },
    oidc,
    session: { ttl_hours: session.ttl_hours as number, jwt_secret_entries: Array.isArray(session.jwt_secret) ? session.jwt_secret.length : session.jwt_secret ? 1 : 0 },
    store: { host: pgm?.[1], database: pgm?.[2], max_connections: store.max_connections as number, sslmode: /sslmode=([a-z-]+)/.exec(pgm?.[3] ?? '')?.[1] },
    upstreams: asArr<Dict>(doc.upstreams).map((u) => {
      const x = { ...asDict(u) };
      const auth = asDict(x.auth);
      x.auth = Object.keys(auth).length === 0 ? 'default-credential-chain' : auth.api_key ? 'api_key' : auth.aws_access_key_id ? 'static-keys' : auth.aws_bearer_token ? 'bearer' : 'other';
      if (x.headers) x.headers = Object.keys(asDict(x.headers));
      return x;
    }),
    models,
    autoIncludeBuiltinModels: doc.auto_include_builtin_models !== false,
    policies,
    telemetry: {
      forward_to: asArr<Dict>(tele.forward_to).map(asDict).map((d) => ({ url: String(d.url), metrics: d.metrics !== false, logs: d.logs === true, traces: d.traces === true })),
      resource_attributes: tele.resource_attributes as Record<string, string> | undefined,
    },
    accessControl: { allow_cidrs: asArr<string>(ac.allow_cidrs), deny_cidrs: asArr<string>(ac.deny_cidrs) },
    limits: asDict(doc.limits),
    timeouts: asDict(doc.timeouts),
    rateLimits: asDict(doc.rate_limits),
    admin: {
      enabled: Object.keys(admin).length > 0,
      writeKeyIds: asArr<Dict>(admin.write_keys).map((k) => String(asDict(k).id)),
      readKeyIds: asArr<Dict>(admin.read_keys).map((k) => String(asDict(k).id)),
      adminGroups: asArr<string>(admin.admin_groups),
      blockedMessage: admin.blocked_message as string | undefined,
      groupLimitMode: (admin.group_limit_mode as string) ?? 'min',
      retention: { audit_retention_days: admin.audit_retention_days as number, spend_retention_months: admin.spend_retention_months as number, identity_retention_days: admin.identity_retention_days as number },
    },
    enforcement: { fail_closed_on_error: asDict(doc.enforcement).fail_closed_on_error === true },
    pricing: doc.pricing ? asDict(doc.pricing) : null,
    loadTestMode: asDict(doc.load_test_mode).enabled === true,
    rawRedactedYaml: redactYaml(text),
  };
}

export async function loadConfig(aws: Aws, s: Settings): Promise<NormalizedConfig> {
  const { text, source } = await loadRawConfig(aws, s);
  return normalize(text, source);
}
