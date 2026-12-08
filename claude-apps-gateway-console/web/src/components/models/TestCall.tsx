// Test call: a 5-token Bedrock Converse call, only on demand. Idle states its token
// cost; busy ignores a second click; a live result reads "Reachable · ms · time"; a result kept from earlier in the
// session (or the API's 10-minute cache) reads "Result from HH:MM", never passed off as new. "Run again" and "Retry"
// always make a fresh call (?fresh=1). A failure shows Bedrock's message word for word. Viewers see it disabled, and
// the API refuses them (403) too.
import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Zap } from 'lucide-react';
import { useIsAdmin } from '@/lib/access';
import { runModelProbe, type ProbeResp } from '@/lib/catalog';
import { errorText } from '@/components/feedback';
import { fmtInt } from '@/lib/format';
import { cn } from '@/components/ui';

/** HH:MM UTC, like every other time on Models & spend (caps, history, refresh banners). */
export const hhmm = (iso: string | number) => `${new Date(iso).toISOString().slice(11, 16)} UTC`;
const BTN = 'inline-flex items-center gap-1.5 h-8 px-3 rounded-ctl border border-line bg-panel-2 text-sm font-medium text-fg hover:border-line-strong disabled:opacity-60';
/** Kept per model in the query cache, so reopening the panel shows the earlier result with its time. */
interface Kept { r: ProbeResp | null; error: string | null; receivedAt: number }
/** A result counts as live when it arrived while this view was open and Bedrock answered it just now. */
const isLive = (k: Kept, mountedAt: number) => k.receivedAt >= mountedAt && (!k.r || Math.abs(k.receivedAt - Date.parse(k.r.at)) < 60_000);

export function TestCall({ id, compact }: { id: string; compact?: boolean }) {
  const qc = useQueryClient();
  const admin = useIsAdmin();
  const mounted = useRef(Date.now());
  const [busy, setBusy] = useState(false);
  const [, bump] = useState(0);
  const key = ['probe', id];
  const kept = qc.getQueryData<Kept>(key) ?? null;
  const run = async (fresh: boolean) => {
    if (busy) return;
    setBusy(true);
    let next: Kept;
    try { next = { r: await runModelProbe(id, fresh), error: null, receivedAt: Date.now() }; }
    catch (e) { next = { r: null, error: errorText(e), receivedAt: Date.now() }; }
    qc.setQueryData(key, next);
    setBusy(false); bump((n) => n + 1);
  };
  if (!admin) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2 text-sm">
        <button type="button" disabled className={BTN} title="Admins only · it spends tokens"><Zap size={12} aria-hidden /> Send a test call</button>
        <span className="text-xs text-fg-3">Admins only · it spends tokens</span>
      </span>
    );
  }
  const failed = kept && (kept.error || (kept.r && !kept.r.ok));
  const live = kept ? isLive(kept, mounted.current) : false;
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-2 text-sm', compact && 'text-xs')}>
      {!kept && !busy && <><button type="button" className={BTN} onClick={() => run(false)}><Zap size={12} aria-hidden /> Send a test call</button><span className="text-xs text-fg-3">5 tokens to Bedrock</span></>}
      {busy && <button type="button" className={BTN} disabled aria-busy><Zap size={12} aria-hidden /> Calling Bedrock…</button>}
      {kept && !busy && (
        <span aria-live="polite" className="inline-flex flex-wrap items-center gap-2">
          {failed
            ? <span role="alert" className="min-w-0"><span className="font-medium text-bad">Failed</span> <span className="text-fg-2">· <span className="font-mono text-xs break-all">{kept.error ?? kept.r!.error ?? 'no answer'}</span></span>{!live && kept.r ? <span className="text-fg-3"> · {hhmm(kept.r.at)}</span> : null}</span>
            : live
              ? <span><span className="font-medium text-fg">Reachable</span> <span className="text-fg-2">· {fmtInt(kept.r!.ms)} ms · {hhmm(kept.r!.at)}</span></span>
              : <span><span className="font-medium text-fg">Result from {hhmm(kept.r!.at)}</span> <span className="text-fg-2">· reachable · {fmtInt(kept.r!.ms)} ms</span></span>}
          <button type="button" className={BTN} onClick={() => run(true)}>{failed ? 'Retry' : 'Run again'}</button>
        </span>
      )}
    </span>
  );
}
