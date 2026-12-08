// Read and rewrite the editable parts of gateway.yaml (managed.policies, models) without disturbing anything else.
//
// The `yaml` Document API keeps comments, but printing a whole document still reformats lines nobody touched
// (flow padding, comment spacing, where a trailing comment lands). So a write works per list entry: entries
// that didn't change keep their original lines byte for byte, edited and new entries take freshly printed lines,
// and the text outside the list is never touched.
import { parseDocument, isMap, isSeq, isScalar, type Document, type Node, type YAMLMap, type YAMLSeq, type Pair } from 'yaml';
import { cliKeyOf, extrasOf, matchKey, isBase, priceKey, POLICY_EXTRA_KEYS, RATE_KEYS, type CliKey, type RawPolicy, type RawModel, type RawPriceRow, type RawTelemetry, type RawDestination } from '../shared/policyEdit.js';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const STRINGIFY = { lineWidth: 0, flowCollectionPadding: true } as const;
const keyName = (p: Pair) => String((p.key as { value?: unknown } | null)?.value ?? p.key);

/* ---------- names ---------- */

/** A policy's display name lives in the comment line directly above it: `# name: Engineering`. */
const NAME_LINE = /(?:^|\n)[ \t]*name:[ \t]*(.+?)[ \t]*$/;
export function nameFromComment(c: string | null | undefined): string | undefined { return c ? NAME_LINE.exec(c)?.[1] : undefined; }
function withName(c: string | null | undefined, name: string | undefined): string | undefined {
  const rest = (c ?? '').replace(NAME_LINE, '');
  const out = name ? (rest ? `${rest}\n name: ${name}` : ` name: ${name}`) : rest;
  return out || undefined;
}

/* ---------- read ---------- */

export interface Editable { policies: RawPolicy[]; models: RawModel[]; pricing: RawPriceRow[]; autoInclude: boolean; upstreamNames: string[]; tracesDestination: boolean; bedrockUpstream: boolean; telemetry: RawTelemetry;
  /** The file writes Claude Code blocks under `code:` (gateway 2.1.296+). */
  underCode: boolean }

export function readEditable(text: string): Editable {
  const doc = parseDocument(text);
  const seq = doc.getIn(['managed', 'policies'], true);
  const items = isSeq(seq) ? (seq.items as Node[]) : [];
  const policies: RawPolicy[] = items.map((node, i) => {
    const v = (node.toJSON() ?? {}) as Dict;
    const p: RawPolicy = { match: isObj(v.match) ? (v.match as RawPolicy['match']) : {} };
    const name = nameFromComment(node.commentBefore ?? (i === 0 && isSeq(seq) ? seq.commentBefore : undefined));
    if (name && !isBase(p)) p.name = name;
    const ck = cliKeyOf(v);
    const cli = ck ? v[ck] : undefined;
    if (isObj(cli)) p.cli = cli;
    if (isObj(v.desktop)) p.desktop = v.desktop;
    const extra = extrasOf(v);
    if (extra) p.extra = extra;
    return p;
  });
  const json = (doc.toJSON() ?? {}) as Dict;
  const models = (Array.isArray(json.models) ? json.models : []).filter(isObj) as RawModel[];
  const pr = isObj(json.pricing) ? json.pricing : {};
  const pricing = (Array.isArray(pr.overrides) ? pr.overrides : []).filter(isObj).map((r) => ({ ...r, upstream: String(r.upstream ?? ''), model: String(r.model ?? '') })) as RawPriceRow[];
  // The gateway includes its built-in catalog unless this is false.
  const autoInclude = json.auto_include_builtin_models !== false;
  const upstreamNames = (Array.isArray(json.upstreams) ? json.upstreams : []).filter(isObj).map((u) => String(u.name ?? u.provider ?? '')).filter(Boolean);
  const tele = isObj(json.telemetry) ? json.telemetry : {};
  const tracesDestination = (Array.isArray(tele.forward_to) ? tele.forward_to : []).some((d) => isObj(d) && d.traces === true);
  const bedrockUpstream = (Array.isArray(json.upstreams) ? json.upstreams : []).some((u) => isObj(u) && u.provider === 'bedrock');
  const telemetry: RawTelemetry = {
    forward_to: (Array.isArray(tele.forward_to) ? tele.forward_to : []).filter(isObj).map((d) => {
      const out: RawDestination = { url: String(d.url ?? '') };
      for (const k of ['metrics', 'logs', 'traces'] as const) if (typeof d[k] === 'boolean') out[k] = d[k] as boolean;
      return out;
    }),
    ...(isObj(tele.resource_attributes) ? { resource_attributes: Object.fromEntries(Object.entries(tele.resource_attributes).map(([k, v]) => [k, String(v)])) } : {}),
  };
  const underCode = items.some((n) => cliKeyOf(((n.toJSON() ?? {}) as Dict)) === 'code');
  return { policies, models, pricing, autoInclude, upstreamNames, tracesDestination, bedrockUpstream, telemetry, underCode };
}

/* ---------- node editing ---------- */

/** How many comment lines directly above `key` in the source sit at the key's own column. */
function commentLinesAtKeyIndent(src: string, key: Node): number {
  const at = key.range?.[0];
  if (at === undefined) return 0;
  const lines = src.slice(0, at).split('\n');
  const col = lines.pop()!.length;
  let n = 0;
  for (let i = lines.length - 1; i >= 0; i--) { const m = /^( *)#/.exec(lines[i]); if (!m || m[1].length !== col) break; n++; }
  return n;
}

/** Make `node` hold `value`, keeping nodes (and their comments) wherever the value didn't change. */
function sync(doc: Document, node: unknown, value: unknown, key?: string, src = ''): Node {
  if (isMap(node) && isObj(value)) {
    for (const pair of [...node.items]) { const k = keyName(pair); if (value[k] === undefined || value[k] === null) node.delete(k); }
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null) continue;
      const pair = node.items.find((p) => keyName(p) === k);
      if (pair) pair.value = sync(doc, pair.value, v, k, src);
      else node.set(k, fresh(doc, v, k));
    }
    // A comment written above a key parses as the trailing comment of the collection before it, and would
    // print indented one level too deep. Move it onto the key it introduces.
    // Only when the source shows the comment at the key's own indent; deeper comments belong inside.
    node.items.forEach((p, i) => {
      const val = p.value as Node | null, next = node.items[i + 1];
      const nk = next?.key;
      const n = isScalar(nk) ? commentLinesAtKeyIndent(src, nk) : 0;
      if (n && isScalar(nk) && (isMap(val) || isSeq(val)) && val.comment) {
        const lines = val.comment.split('\n');
        const moved = lines.splice(Math.max(0, lines.length - n));
        nk.commentBefore = [moved.join('\n'), nk.commentBefore].filter(Boolean).join('\n');
        val.comment = lines.length ? lines.join('\n') : undefined;
      }
    });
    return node;
  }
  if (isSeq(node) && Array.isArray(value)) {
    if (same(node.toJSON(), value)) return node;
    const pool = [...(node.items as Node[])];
    node.items = value.map((v) => { const at = pool.findIndex((n) => isScalar(n) && same(n.value, v)); return at >= 0 ? pool.splice(at, 1)[0] : fresh(doc, v); });
    return node;
  }
  if (isScalar(node) && !isObj(value) && !Array.isArray(value)) { if (node.value !== value) node.value = value; return node; }
  const n = fresh(doc, value, key);
  if ((node as Node | undefined)?.comment) n.comment = (node as Node).comment;
  return n;
}
/** New node. The match rule and short string lists print as flow, the way the file writes them by hand. */
function fresh(doc: Document, v: unknown, key?: string): Node {
  const n = doc.createNode(v) as Node;
  if (key === 'match' && isMap(n)) (n as YAMLMap).flow = true;
  if (isMap(n)) for (const p of (n as YAMLMap).items) { const k = keyName(p as Pair); if (k === 'match' && isMap(p.value)) (p.value as YAMLMap).flow = true; }
  if (isSeq(n) && Array.isArray(v) && key !== 'availableModels' && v.every((x) => typeof x === 'string') && v.join(', ').length < 60) (n as YAMLSeq).flow = true;
  return n;
}

/* ---------- list splicing ---------- */

function lineStarts(text: string): number[] { const s = [0]; for (let i = 0; i < text.length; i++) if (text[i] === '\n') s.push(i + 1); return s; }
function lineOf(starts: number[], off: number): number { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= off) lo = m; else hi = m - 1; } return lo; }

type Path = ['managed', 'policies'] | ['models'] | ['pricing', 'overrides'];
/** The list node at `path` and the line its key sits on, in `text`. */
function locate(doc: Document, text: string, path: Path): { seq: YAMLSeq; keyLine: number } | null {
  let owner: unknown = doc.contents;
  for (const k of path.slice(0, -1)) { if (!isMap(owner)) return null; owner = owner.items.find((p) => keyName(p as Pair) === k)?.value; }
  if (!isMap(owner)) return null;
  const pair = owner.items.find((p) => keyName(p as Pair) === path[path.length - 1]) as Pair | undefined;
  if (!pair || !isSeq(pair.value)) return null;
  const r = (pair.key as Node).range;
  return r ? { seq: pair.value, keyLine: lineOf(lineStarts(text), r[0]) } : null;
}
/** Each entry's lines [start, end): from the line after the previous entry (or the key) through its last value line. */
function segments(text: string, seq: YAMLSeq, keyLine: number): Array<[number, number]> {
  const ls = lineStarts(text);
  const lines = text.split('\n');
  let prev = keyLine;
  return (seq.items as Node[]).map((n) => {
    const [s, valueEnd] = n.range ?? [0, 0];
    let last = lineOf(ls, Math.max(s, valueEnd - 1));
    // A flow entry's range can run past its line into the blank lines after the list; those belong to the file.
    const first = lineOf(ls, s);
    while (last > first && !lines[last].trim()) last--;
    const seg: [number, number] = [prev + 1, last + 1]; prev = last; return seg;
  });
}

/**
 * Edit the list at `path`. `keep[j]` is the old position whose lines new entry j can reuse unchanged, or null
 * when entry j is new or edited and takes the printed lines.
 */
function rewriteList(text: string, path: Path, mutate: (doc: Document, seq: YAMLSeq) => void, keep: Array<number | null>): string {
  const d0 = parseDocument(text);
  const l0 = locate(d0, text, path);
  const d1 = parseDocument(text);
  let l1 = locate(d1, text, path);
  if (!l1) { d1.setIn(path, d1.createNode([])); l1 = { seq: d1.getIn(path, true) as YAMLSeq, keyLine: -1 }; }
  mutate(d1, l1.seq);
  const out = d1.toString(STRINGIFY);
  const l2 = locate(parseDocument(out), out, path);
  if (!l0 || !l0.seq.items.length || !l2) return out; // nothing to preserve line by line
  const a = text.split('\n'), b = out.split('\n');
  const seg0 = segments(text, l0.seq, l0.keyLine), seg2 = segments(out, l2.seq, l2.keyLine);
  const body = keep.map((old, j) => (old !== null ? a.slice(...seg0[old]) : b.slice(...seg2[j]))).flat();
  return [...a.slice(0, seg0[0][0]), ...body, ...a.slice(seg0[seg0.length - 1][1])].join('\n');
}

/* ---------- writers ---------- */

/**
 * Rewrite managed.policies. `ids[i]` is the identity of policies[i] in the current file (its matchKey there),
 * or anything else for a new policy. Unchanged entries keep their exact text; edited ones keep their comments.
 */
export function writePolicies(text: string, policies: RawPolicy[], ids: string[]): string {
  const current = readEditable(text).policies;
  const curKeys = current.map(matchKey);
  const norm = (p: RawPolicy) => ({ ...p, name: isBase(p) ? undefined : p.name?.trim() || undefined });
  const keep = policies.map((p, i) => { const o = curKeys.indexOf(ids[i]); return o >= 0 && same(norm(current[o]), norm(p)) ? o : null; });
  return rewriteList(text, ['managed', 'policies'], (doc, seq) => {
    const items = seq.items as Node[];
    // The comment above the first entry parses onto the list; hand it to that entry so it moves with it.
    if (seq.commentBefore && items[0]) { items[0].commentBefore = [seq.commentBefore, items[0].commentBefore].filter(Boolean).join('\n'); seq.commentBefore = undefined; }
    const byKey = new Map(items.map((n) => [matchKey({ match: (((n.toJSON() as Dict)?.match) ?? {}) as RawPolicy['match'] }), n]));
    // The whole file spells the Claude Code block one way: the gateway refuses `code` beside `cli`/`settings`
    // (2.1.296+), so a new policy takes the spelling the file already uses.
    const fileKey: CliKey = items.some((n) => cliKeyOf((n.toJSON() ?? {}) as Dict) === 'code') ? 'code' : 'cli';
    seq.items = policies.map((p, i) => {
      const existing = byKey.get(ids[i]);
      const cur = existing ? ((existing.toJSON() ?? {}) as Dict) : {};
      const cliKey: CliKey = cliKeyOf(cur) ?? fileKey;
      const value: Dict = { ...cur, match: p.match ?? {}, [cliKey]: p.cli && Object.keys(p.cli).length ? p.cli : undefined, desktop: p.desktop ?? undefined };
      for (const k of ['cli', 'settings', 'code'] as const) if (k !== cliKey) delete value[k];
      // Policy-level extras follow the edited policy: set when it has them, removed when it no longer does.
      for (const k of POLICY_EXTRA_KEYS) value[k] = p.extra?.[k] ?? undefined;
      const order = ['match', ...POLICY_EXTRA_KEYS, cliKey, 'desktop'];
      const node = existing ? sync(doc, existing, value, undefined, text) : fresh(doc, Object.fromEntries(order.filter((k) => value[k] !== undefined).map((k) => [k, value[k]])));
      // sync appends a key the entry didn't have, i.e. after a long desktop: block; a policy-level key reads best
      // (and matches a new entry) right after match:.
      if (existing && isMap(node)) {
        const added = node.items.filter((pr) => (POLICY_EXTRA_KEYS as readonly string[]).includes(keyName(pr)) && cur[keyName(pr)] === undefined);
        const at = node.items.findIndex((pr) => keyName(pr) === 'match');
        if (added.length && at >= 0) { node.items = node.items.filter((pr) => !added.includes(pr)); node.items.splice(at + 1, 0, ...added); }
      }
      node.commentBefore = withName(node.commentBefore, isBase(p) ? undefined : p.name?.trim());
      return node;
    });
  }, keep);
}

/** Rewrite the top-level models catalog. Existing entries (by id) are edited in place. */
export function writeModels(text: string, models: RawModel[]): string {
  const current = readEditable(text).models;
  const keep = models.map((m) => { const o = current.findIndex((c) => c.id === m.id); return o >= 0 && same(current[o], m) ? o : null; });
  return rewriteList(text, ['models'], (doc, seq) => {
    const byId = new Map((seq.items as Node[]).map((n) => [String((n.toJSON() as Dict)?.id), n]));
    seq.items = models.map((m) => { const n = byId.get(m.id); return n ? sync(doc, n, m, undefined, text) : fresh(doc, m); });
  }, keep);
}

/** Rewrite pricing.overrides, one row per (upstream, model). Unchanged rows keep their text; new rows print as flow maps like the file's. */
export function writePricing(text: string, rows: RawPriceRow[]): string {
  const current = readEditable(text).pricing;
  if (!rows.length && !current.length) return text;
  if (!rows.length) {
    // An empty list prints as `overrides:` (null), which the gateway rejects. Drop the key, and the block if nothing else is in it.
    const doc = parseDocument(text);
    const pricing = doc.get('pricing', true);
    if (isMap(pricing)) { pricing.delete('overrides'); if (!pricing.items.length) doc.delete('pricing'); }
    const out = doc.toString(STRINGIFY);
    const a = text.split('\n'), b = out.split('\n');
    const ra = blockRange(a, 'pricing'), rb = blockRange(b, 'pricing');
    if (!ra) return out;
    return [...a.slice(0, ra[0]), ...(rb ? b.slice(rb[0], rb[1]) : []), ...a.slice(ra[1])].join('\n');
  }
  const norm = (r: RawPriceRow) => { const o: Record<string, unknown> = { upstream: r.upstream, model: r.model }; for (const k of RATE_KEYS) if (r[k] !== undefined) o[k] = r[k]; for (const [k, v] of Object.entries(r)) if (!(k in o) && v !== undefined) o[k] = v; return o; };
  const keep = rows.map((r) => { const o = current.findIndex((c) => priceKey(c) === priceKey(r)); return o >= 0 && same(norm(current[o]), norm(r)) ? o : null; });
  return rewriteList(text, ['pricing', 'overrides'], (doc, seq) => {
    const byKey = new Map((seq.items as Node[]).map((n) => { const v = (n.toJSON() ?? {}) as Dict; return [priceKey({ upstream: String(v.upstream), model: String(v.model) }), n]; }));
    seq.items = rows.map((r) => {
      const n = byKey.get(priceKey(r));
      if (n) return sync(doc, n, norm(r), undefined, text);
      const f = fresh(doc, norm(r)); if (isMap(f)) (f as YAMLMap).flow = true; return f;
    });
  }, keep);
}

/** Set auto_include_builtin_models. Rewrites only that line (its trailing comment kept); adds it above models: when absent. */
export function writeAutoInclude(text: string, on: boolean): string {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /^auto_include_builtin_models\s*:/.test(l));
  if (i >= 0) {
    const m = /^(auto_include_builtin_models\s*:\s*)(\S+)(.*)$/.exec(lines[i]);
    if (!m || m[2] === String(on)) return text;
    lines[i] = `${m[1]}${on}${m[3]}`;
    return lines.join('\n');
  }
  if (on) return text; // absent already means on
  const at = lines.findIndex((l) => /^models\s*:/.test(l));
  lines.splice(at >= 0 ? at : lines.length, 0, 'auto_include_builtin_models: false', ...(at >= 0 ? [''] : []));
  return lines.join('\n');
}

/** The keys of a telemetry destination the console edits; everything else on it is kept as written. */
const DEST_KEYS = ['url', 'metrics', 'logs', 'traces'];
const originOf = (url: string): string | null => { try { return new URL(url).origin; } catch { return null; } };
function destinationsOf(telemetry: unknown): Array<{ url: string; origin: string | null; extras: Dict }> {
  const seq = isMap(telemetry) ? telemetry.get('forward_to', true) : null;
  if (!isSeq(seq)) return [];
  return (seq.toJSON() as unknown[]).filter(isObj).map((d) => {
    const url = String(d.url ?? '');
    return { url, origin: originOf(url), extras: Object.fromEntries(Object.entries(d).filter(([k]) => !DEST_KEYS.includes(k))) };
  });
}
/** Per published destination, the names (never the values) of the keys the console doesn't edit, such as headers. */
export function telemetryExtraKeys(text: string): Array<{ url: string; keys: string[] }> {
  return destinationsOf(parseDocument(text).get('telemetry', true)).map((d) => ({ url: d.url, keys: Object.keys(d.extras) })).filter((d) => d.keys.length);
}
/**
 * Rewrite the top-level telemetry block. The map is edited in place (comments kept where values didn't change),
 * then only that block's lines are spliced into the original text, so nothing outside `telemetry:` moves.
 */
export function writeTelemetry(text: string, t: RawTelemetry): string {
  const doc = parseDocument(text);
  const existing = doc.get('telemetry', true);
  // A destination keeps the keys the console doesn't edit (headers, and any other key the gateway reads) when it's
  // still listed under the same URL, or under another URL with the same origin (a path fix). Headers often carry the
  // backend's credentials, so they never follow a destination to another host.
  const before = destinationsOf(existing);
  const taken = new Set<number>();
  const extrasFor = (url: string): Dict => {
    let i = before.findIndex((o, j) => !taken.has(j) && o.url === url);
    if (i < 0) { const same = before.map((_o, j) => j).filter((j) => !taken.has(j) && before[j].origin !== null && before[j].origin === originOf(url) && !t.forward_to.some((d) => d.url === before[j].url)); if (same.length === 1) i = same[0]; }
    if (i < 0) return {};
    taken.add(i);
    return before[i].extras;
  };
  const value: Dict = { forward_to: t.forward_to.map((d) => ({ url: d.url, ...(d.metrics !== undefined ? { metrics: d.metrics } : {}), ...(d.logs !== undefined ? { logs: d.logs } : {}), ...(d.traces !== undefined ? { traces: d.traces } : {}), ...extrasFor(d.url) })) };
  if (t.resource_attributes && Object.keys(t.resource_attributes).length) value.resource_attributes = t.resource_attributes;
  if (isMap(existing)) {
    // Keep other telemetry keys the console doesn't edit.
    const cur = (existing.toJSON() ?? {}) as Dict;
    for (const k of Object.keys(cur)) if (k !== 'forward_to' && k !== 'resource_attributes') value[k] = cur[k];
    // Destinations keep their node (and the comments inside it) when the same URL is still listed.
    const seq = existing.get('forward_to', true);
    if (isSeq(seq)) {
      const byUrl = new Map((seq.items as Node[]).map((n) => [String((n.toJSON() as Dict)?.url ?? ''), n]));
      const dests = value.forward_to as Dict[];
      seq.items = dests.map((d) => { const n = byUrl.get(String(d.url)); return n ? sync(doc, n, d, undefined, text) : fresh(doc, d); });
      value.forward_to = seq.toJSON(); // already in place; sync sees no change and keeps the nodes
    }
    sync(doc, existing, value, 'telemetry', text);
  } else doc.set('telemetry', fresh(doc, value, 'telemetry'));
  const out = doc.toString(STRINGIFY);
  const a = text.split('\n'), b = out.split('\n');
  const ra = blockRange(a, 'telemetry'), rb = blockRange(b, 'telemetry');
  if (!rb) return out;
  if (!ra) return [...a.filter((l, i) => i < a.length - 1 || l !== ''), '', ...b.slice(rb[0], rb[1]), ''].join('\n');
  return [...a.slice(0, ra[0]), ...b.slice(rb[0], rb[1]), ...a.slice(ra[1])].join('\n');
}

/* ---------- template ---------- */

/** Line range [start, end) of a top-level block, excluding comments/blank lines that lead into the next key. */
function blockRange(lines: string[], key: string): [number, number] | null {
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (start < 0) return null;
  let next = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^[A-Za-z_][\w-]*\s*:/.test(lines[i])) { next = i; break; }
  let end = next;
  while (end > start + 1 && (/^\s*$/.test(lines[end - 1]) || /^#/.test(lines[end - 1]))) end--;
  return [start, end];
}
export function topBlock(text: string, key: string): string | null {
  const lines = text.split('\n'); const r = blockRange(lines, key);
  return r ? lines.slice(r[0], r[1]).join('\n') : null;
}

/**
 * Carry a rewritten top-level block over to gateway.yaml.template (deploys stamp from the template). Only safe
 * when the template's block still equals the stamped file's block before the change; otherwise the template
 * holds edits that were never stamped, and overwriting would lose them.
 */
export function carryToTemplate(template: string, before: string, after: string, key: string): { ok: true; text: string } | { ok: false; reason: string } {
  const tl = template.split('\n'), tr = blockRange(tl, key);
  const tBlock = topBlock(template, key), bBlock = topBlock(before, key), aBlock = topBlock(after, key);
  if (!tr || tBlock === null) return { ok: false, reason: `The template has no top-level ${key}: block.` };
  if (tBlock !== bBlock) return { ok: false, reason: `The template's ${key}: block differs from the stamped gateway.yaml, so it has edits that were never stamped. Copy the block by hand.` };
  if (/@@[A-Z_]+@@/.test(tBlock)) return { ok: false, reason: `The template's ${key}: block contains @@TOKEN@@ placeholders.` };
  // The change removed the block: remove it from the template too.
  return { ok: true, text: [...tl.slice(0, tr[0]), ...(aBlock === null ? [] : aBlock.split('\n')), ...tl.slice(tr[1])].join('\n') };
}
/** Carry every listed top-level block that the change touched. Fails as a whole if any one can't be carried. */
export function carryBlocks(template: string, before: string, after: string, keys: string[]): { ok: true; text: string } | { ok: false; reason: string } {
  let t = template;
  const touched = keys.filter((k) => topBlock(before, k) !== topBlock(after, k));
  for (const k of touched) {
    const c = carryToTemplate(t, before, after, k);
    if (!c.ok) return c;
    t = c.text;
  }
  return { ok: true, text: t };
}
