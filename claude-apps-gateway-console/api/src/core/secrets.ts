// Secrets in gateway.yaml stay on the server. Two shapes reach the browser, and both are redacted here:
// - Policies (drafts, review changes, rebase conflicts, /policies): secretSlots lists every place a policy can hold a
//   secret. Drafts carry <redacted> there; on save the server puts the stored value back (restoreRedacted).
// - The whole file (the YAML view, version diffs): redactYaml parses the YAML and replaces only the secret scalars in
//   the original text, so comments, order and line numbers read as saved.
// ${VAR} references aren't secrets and stay visible everywhere.
import { parseDocument, isMap, isScalar, isSeq, type Scalar } from 'yaml';
import { flatten, unflatten, type RawPolicy } from '../shared/policyEdit.js';

export const REDACTED = '<redacted>';
/** Environment variable names whose values are treated as secret (Claude Code env, MCP server env). */
export const SENSITIVE_ENV = /^(HTTPS?_PROXY|ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|OTEL_EXPORTER_OTLP_HEADERS.*|.*(SECRET|TOKEN|PASSWORD|KEY)$)/i;
/** A whole-value reference the gateway resolves at boot (${ENV_VAR} or ${file:/path}). */
export const isRef = (v: unknown) => typeof v === 'string' && /^\$\{[^}]+\}$/.test(v.trim());

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);

/* ---------- policies ---------- */

interface Slot {
  /** Identity of the slot within its policy. MCP servers are named by server name, so a reorder keeps the match. */
  key: string;
  /** Desktop MCP servers only: the slot by list position, used when the server was renamed. */
  alt?: string;
  /** Desktop MCP servers only: the server's name in this policy (lowercased). */
  server?: string;
  get: () => unknown;
  set: (v: unknown) => void;
}
/**
 * Every place in a policy that can hold a secret: sensitive Claude Code env names, Claude Code managed MCP server
 * headers, and Claude Desktop managed MCP server headers and sensitive env names.
 */
function secretSlots(p: RawPolicy): Slot[] {
  const slots: Slot[] = [];
  const add = (m: Dict, k: string, key: string, extra: Partial<Slot> = {}) => slots.push({ key, get: () => m[k], set: (v) => { m[k] = v; }, ...extra });
  const cli = isObj(p.cli) ? p.cli : null;
  if (cli && isObj(cli.env)) for (const k of Object.keys(cli.env)) if (SENSITIVE_ENV.test(k)) add(cli.env, k, `env.${k}`);
  // Claude Code takes its managed servers as an object keyed by server name.
  if (cli && isObj(cli.managedMcpServers)) {
    for (const [name, s] of Object.entries(cli.managedMcpServers)) if (isObj(s) && isObj(s.headers)) for (const h of Object.keys(s.headers)) add(s.headers, h, `code-mcp.${name}.headers.${h}`);
  }
  // Claude Desktop takes a list; server names are unique (the lint refuses two with the same name).
  const servers = Array.isArray(p.desktop?.managedMcpServers) ? (p.desktop!.managedMcpServers as unknown[]) : [];
  servers.forEach((s, i) => {
    if (!isObj(s)) return;
    const server = typeof s.name === 'string' ? s.name.trim().toLowerCase() : '';
    for (const part of ['headers', 'env'] as const) {
      const m = s[part];
      if (!isObj(m)) continue;
      for (const k of Object.keys(m)) if (part === 'headers' || SENSITIVE_ENV.test(k)) add(m, k, `mcp.${server || `#${i}`}.${part}.${k}`, { alt: `mcp#${i}.${part}.${k}`, server });
    }
  });
  return slots;
}
const literal = (v: unknown) => typeof v === 'string' && v !== '' && !isRef(v);

/** Copy of the policies with literal secret values replaced by <redacted>. ${VAR} references stay visible. */
export function redactPolicies(ps: RawPolicy[]): RawPolicy[] {
  const out = structuredClone(ps);
  for (const p of out) for (const s of secretSlots(p)) if (literal(s.get())) s.set(REDACTED);
  return out;
}
/**
 * One value from a flattened policy (a diffPolicies or rebase key such as cli.env.MY_TOKEN or
 * desktop.managedMcpServers), with its secret slots redacted.
 */
export function redactFlatValue(key: string | null, value: unknown): unknown {
  if (!key || value === undefined || value === null || !/^(cli|desktop)\./.test(key)) return value;
  const red = flatten(redactPolicies([unflatten({ [key]: value })])[0]);
  return key in red ? red[key] : value;
}
/** Review changes ({ key, before, after }) with secret values redacted. A changed secret still shows as changed. */
export function redactChanges<T extends { key: string | null; before?: unknown; after?: unknown }>(cs: T[]): T[] {
  return cs.map((c) => ({ ...c, ...('before' in c ? { before: redactFlatValue(c.key, c.before) } : {}), ...('after' in c ? { after: redactFlatValue(c.key, c.after) } : {}) }));
}
/** Rebase conflicts (key "<policy id>|<flattened key>", or "<policy id>|*" for a whole policy) with secrets redacted. */
export function redactConflicts<T extends { key: string; base: unknown; mine: unknown; theirs: unknown }>(cs: T[]): T[] {
  return cs.map((c) => {
    const k = c.key.slice(c.key.lastIndexOf('|') + 1);
    const r = (v: unknown) => (isObj(v) && isObj(v.match) ? redactPolicies([v as unknown as RawPolicy])[0] : redactFlatValue(k, v));
    return { ...c, base: r(c.base), mine: r(c.mine), theirs: r(c.theirs) };
  });
}
export interface Unresolved { index: number; policy: RawPolicy; slot: string }
/**
 * Put stored secret values back wherever the client sent <redacted>. A policy is matched by its draft identity, or
 * through `copyOf` (a duplicate: new identity → the identity it was copied from). Within a policy, MCP servers match
 * by name, or by position when the server at that position was renamed. A slot the policy didn't have before takes
 * the base policy's value for the same slot ("Override for this group" starts from the base's value).
 * `unresolved` lists the <redacted> values that have no stored value to put back (a renamed env key, a policy
 * imported from an export): saving those would write the placeholder into gateway.yaml.
 */
export function restoreRedacted(incoming: RawPolicy[], incomingIds: string[], stored: RawPolicy[], storedIds: string[], copyOf: Record<string, string> = {}): { policies: RawPolicy[]; unresolved: Unresolved[] } {
  const out = structuredClone(incoming);
  const unresolved: Unresolved[] = [];
  const base = stored.find((p) => !p.match?.groups && !p.match?.email_domain);
  const fromBase = new Map(base ? secretSlots(base).map((s) => [s.key, s.get()]) : []);
  out.forEach((p, i) => {
    const id = incomingIds[i];
    let j = storedIds.indexOf(id);
    if (j < 0 && copyOf[id]) j = storedIds.indexOf(copyOf[id]);
    const prev = j >= 0 ? secretSlots(stored[j]) : [];
    const slots = secretSlots(p);
    const names = new Set(slots.map((s) => s.server).filter((x): x is string => x !== undefined));
    const byKey = new Map(prev.map((s) => [s.key, s.get()]));
    // By position only where the stored server's name is gone from this policy (renamed, not moved).
    const byAlt = new Map(prev.filter((s) => s.alt && s.server !== undefined && !names.has(s.server)).map((s) => [s.alt!, s.get()]));
    for (const s of slots) {
      if (s.get() !== REDACTED) continue;
      if (byKey.has(s.key)) s.set(byKey.get(s.key));
      else if (s.alt && byAlt.has(s.alt)) s.set(byAlt.get(s.alt));
      else if (fromBase.has(s.key) && fromBase.get(s.key) !== REDACTED) s.set(fromBase.get(s.key));
      else unresolved.push({ index: i, policy: p, slot: s.key });
    }
  });
  return { policies: out, unresolved };
}
/** Times the placeholder appears in a text (publish refuses a file that gains one). */
export const redactedCount = (text: string) => text.split(REDACTED).length - 1;

/* ---------- whole files ---------- */

/** Keys whose value is a secret wherever they appear (snake_case, kebab-case and camelCase spellings). */
const SECRET_KEY = /^(key|password|passwd|secret|token|api[_-]?key|client[_-]?secret|jwt[_-]?secrets?|private[_-]?key|aws_secret_access_key|aws_session_token|aws_bearer_token|oauth_token|access_token|refresh_token|bearer_token|auth_token)$|[_-](secret|token|password|api[_-]?key|private[_-]?key)$|[a-z](Secret|Token|Password|ApiKey|PrivateKey)$/i;
/** user:password@ in a URL (postgres_url, OTLP endpoints). */
const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^\s/@:'"]*:)([^\s@'"/]+)(@)/gi;
/** A value that is only references plus an auth scheme ("Bearer ${TOKEN}") shows as written. */
const refsOnly = (v: string) => v.includes('${') && /^(bearer|basic|token)?\s*$/i.test(v.replace(/\$\{[^}]+\}/g, '').trim());

/** Secret-shaped values in YAML text replaced by <redacted>; ${VAR} references stay visible. */
export function redactYaml(text: string): string {
  if (!text) return text;
  const doc = parseDocument(text);
  if (doc.errors.length) return redactYamlLines(text);
  const edits: Array<[number, number, string]> = [];
  const hide = (n: Scalar) => {
    const v = n.value;
    if (v === null || v === undefined || v === '' || typeof v === 'boolean' || !n.range) return;
    if (typeof v === 'string' && (isRef(v) || refsOnly(v))) return;
    const [start, end] = n.range;
    // Same number of lines, so a block scalar doesn't move the lines after it.
    edits.push([start, end, REDACTED + '\n'.repeat((text.slice(start, end).match(/\n/g) ?? []).length)]);
  };
  const urlPasswords = (n: Scalar) => {
    if (typeof n.value !== 'string' || !n.range) return;
    const [start, end] = n.range;
    for (const m of text.slice(start, end).matchAll(URL_PASSWORD)) {
      if (m[2].includes('${')) continue;
      const at = start + m.index! + m[1].length;
      edits.push([at, at + m[2].length, REDACTED]);
    }
  };
  // `container`: the key the current map or list sits under (headers, env, …); `secret`: everything below is secret.
  const walk = (node: unknown, container: string | null, secret: boolean) => {
    if (isMap(node)) {
      for (const pair of node.items) {
        const k = isScalar(pair.key) ? String(pair.key.value) : null;
        const s = secret || (k !== null && (SECRET_KEY.test(k) || container === 'headers' || (container === 'env' && SENSITIVE_ENV.test(k))));
        walk(pair.value, k, s);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) walk(item, container, secret);
    } else if (isScalar(node)) {
      if (secret) hide(node); else urlPasswords(node);
    }
  };
  walk(doc.contents, null, false);
  let out = text, last = Infinity;
  for (const [start, end, by] of edits.sort((a, b) => b[0] - a[0])) {
    if (end > last) continue; // inside one already replaced
    out = out.slice(0, start) + by + out.slice(end);
    last = start;
  }
  return out;
}
/** For text the YAML parser refuses: the keys that hold secrets, line by line, and passwords in URLs. */
function redactYamlLines(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const m = /^(\s*-?\s*(?:client_secret|jwt_secret|password|api_key|key|aws_secret_access_key|aws_session_token|oauth_token|aws_bearer_token)\s*:\s*)(.+)$/.exec(line);
      if (!m) return line.replace(URL_PASSWORD, (all, a: string, p: string, b: string) => (p.includes('${') ? all : `${a}${REDACTED}${b}`));
      const val = m[2].trim();
      if (isRef(val.replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '')) || val === '' || val.startsWith('#')) return line;
      return `${m[1]}${REDACTED}`;
    })
    .join('\n');
}
