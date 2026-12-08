// Tiny in-memory TTL cache. Lives for the Lambda container / dev-server process; good enough to
// keep Logs Insights and Cost Explorer calls well under their concurrency and cost limits.
const store = new Map<string, { exp: number; v: Promise<unknown> }>();

let lastSweep = 0;
export function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  // Keys can carry a version (e.g. the newest cap change), so old entries are never read again: drop expired ones
  // at most once a minute so a long-lived container doesn't keep them.
  if (now - lastSweep > 60_000) { lastSweep = now; for (const [k, e] of store) if (e.exp <= now) store.delete(k); }
  const hit = store.get(key);
  if (hit && hit.exp > now) return hit.v as Promise<T>;
  const v = fn().catch((e) => { store.delete(key); throw e; });
  store.set(key, { exp: now + ttlMs, v });
  return v;
}

/** A cached value if one is live, without starting the work. */
export function peek<T>(key: string): Promise<T> | undefined { const hit = store.get(key); return hit && hit.exp > Date.now() ? (hit.v as Promise<T>) : undefined; }
/** Drop cached entries whose key starts with `prefix` (local publish rewrites the config file). */
export function invalidate(prefix: string): void { for (const k of [...store.keys()]) if (k.startsWith(prefix)) store.delete(k); }

/** Test-only: drop every cached entry so error-path tests start from a cold cache. */
export function __clearCacheForTests(): void { store.clear(); }

export const TTL = { short: 15_000, medium: 60_000, long: 10 * 60_000, day: 6 * 60 * 60_000 };
