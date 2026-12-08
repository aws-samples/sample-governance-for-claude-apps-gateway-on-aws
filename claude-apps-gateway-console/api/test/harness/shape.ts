// Shape normalisation shared by the fixture recorder and the L1 contract tests.
// keyPaths() reduces a response body to its sorted set of key paths so two bodies with the same
// structure (but different values) compare equal.

/** Parent keys whose children are dynamic maps (keyed by model / upstream / usage type / service). */
const DYNAMIC_MAP_PARENTS = new Set(['byModel', 'cells', 'newestVersions', 'byUsageType', 'byService', 'upstreamModel']);
/** Keys that look like model ids or HTTP status codes: an object made only of these is a dynamic map too. */
const DYNAMIC_KEY = /^claude-|^\d{3}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function walk(v: unknown, path: string, parentKey: string | null, out: string[]): void {
  if (Array.isArray(v)) { out.push(`${path}[]`); return; }
  if (!isPlainObject(v)) { out.push(path); return; }
  const keys = Object.keys(v);
  if ((parentKey !== null && DYNAMIC_MAP_PARENTS.has(parentKey)) || (keys.length > 0 && keys.every((k) => DYNAMIC_KEY.test(k)))) { out.push(`${path}{*}`); return; }
  if (keys.length === 0) { out.push(path); return; }
  for (const k of keys) walk(v[k], path ? `${path}.${k}` : k, k, out);
}

/**
 * Sorted key paths of a JSON value. Objects recurse with dotted paths; arrays become `path[]` without
 * descending; an object collapses to `path{*}` when its parent key names a dynamic map or all its keys
 * look like model ids / status codes. Root arrays yield `['[]']`.
 */
export function keyPaths(v: unknown): string[] {
  const out: string[] = [];
  walk(v, '', null, out);
  return [...new Set(out)].sort();
}

/** Copy of `body` without the per-request volatile keys (queries, generatedAt, range, prior.range). */
export function stripVolatile<T>(body: T): T {
  if (!isPlainObject(body)) return body;
  const b: Record<string, unknown> = { ...body };
  delete b.queries; delete b.generatedAt; delete b.range;
  if (isPlainObject(b.prior)) { const p = { ...b.prior }; delete p.range; b.prior = p; }
  return b as T;
}
