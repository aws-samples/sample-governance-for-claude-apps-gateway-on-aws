// One way to handle writes, for every action and every state. Each action declares what it refreshes
// and how it reports; this hook supplies the rest:
//   - busy state and a double-submit guard (a second call while pending returns the same promise),
//   - errors are kept and shown (never `.catch(() => undefined)`), and the promise still rejects so callers can stay open,
//   - only the declared queries are invalidated, after success AND after failure (a partial write may have landed),
//   - a notification on success/failure when `notify` is given, so a write that finishes after its panel closed still reports.
import { useCallback, useRef, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { errorText, notify } from '@/components/feedback';

export interface WriteOpts<A extends unknown[], R> {
  run: (...args: A) => Promise<R>;
  /** First query-key segments to refresh, e.g. ['/quotas', '/quotas/effective']. Prefix match on string keys. */
  refresh: string[];
  /** Notification on success; return null to stay silent. */
  success?: (r: R, ...args: A) => { title: string; detail?: string; action?: { label: string; onClick: () => void } } | null;
  /** Notification on failure (the error text is appended word for word). */
  failure?: (...args: A) => string;
}

export function refreshes(keys: string[]) {
  return (k: QueryKey) => { const head = String(k[0] ?? ''); return keys.some((p) => head === p || head.startsWith(p + '/') || head.startsWith(p + '?')); };
}

export function useWrite<A extends unknown[], R>(o: WriteOpts<A, R>) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef<Promise<R> | null>(null);
  const opts = useRef(o); opts.current = o;
  const run = useCallback((...args: A): Promise<R> => {
    if (inflight.current) return inflight.current;
    setBusy(true); setError(null);
    const p = (async () => {
      try {
        const r = await opts.current.run(...args);
        const s = opts.current.success?.(r, ...args);
        if (s) notify({ tone: 'ok', ...s });
        return r;
      } catch (e) {
        const msg = errorText(e);
        setError(msg);
        const f = opts.current.failure?.(...args);
        if (f) notify({ tone: 'bad', title: f, detail: msg });
        throw e;
      } finally {
        await qc.invalidateQueries({ predicate: (q) => refreshes(opts.current.refresh)(q.queryKey) });
        inflight.current = null; setBusy(false);
      }
    })();
    inflight.current = p;
    return p;
  }, [qc]);
  return { run, busy, error, reset: () => setError(null) };
}
