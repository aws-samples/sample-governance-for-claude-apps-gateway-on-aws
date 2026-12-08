import { Skeleton, Empty, cn } from '@/components/ui';
import type { Probe, ProbeStatus } from '@/lib/api';

export const PROBE_DOT: Record<ProbeStatus, string> = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad', unknown: 'bg-fg-3' };
export const PROBE_STATUS_TEXT: Record<ProbeStatus, string> = { ok: 'ok', warn: 'degraded', bad: 'failing', unknown: 'unknown' };
const DOT = PROBE_DOT;
const STATUS_TEXT = PROBE_STATUS_TEXT;

/** One probe tile: status dot, label, detail (truncated, full text on hover), latency and 24 h uptime when present. */
export function ProbeTile({ probe, className }: { probe: Probe; className?: string }) {
  const meta = [probe.ms != null ? `${probe.ms} ms` : null, typeof probe.uptime24h === 'number' ? `${Math.round(probe.uptime24h * 100)}% 24h` : null].filter(Boolean);
  return (
    <div className={cn('panel px-3 py-2.5 min-w-0', className)} title={`${probe.label}: ${STATUS_TEXT[probe.status]} — ${probe.detail}`}>
      <div className="flex items-center gap-2 min-w-0">
        <span className={cn('h-2 w-2 rounded-full shrink-0', DOT[probe.status])} role="img" aria-label={STATUS_TEXT[probe.status]} />
        <span className="text-sm font-medium text-fg truncate">{probe.label}</span>
        {meta.length > 0 && <span className="ml-auto text-xs tabular-nums text-fg-3 shrink-0">{meta.join(' · ')}</span>}
      </div>
      <div className="mt-1 text-xs text-fg-3 truncate" title={probe.detail}>{probe.detail}</div>
    </div>
  );
}

/**
 * Six-tile strip for /monitoring/probes (healthz, readyz, oidc, postgres, adot, upstream).
 * Pass `only` to render a subset (e.g. ['adot'] on Telemetry). Loading → skeleton tiles; error → a single Empty.
 */
export function ProbeStrip({ probes, loading, error, only, className }: { probes: Probe[] | undefined; loading: boolean; error?: unknown; only?: Array<Probe['id']>; className?: string }) {
  const n = only?.length ?? 6;
  // Static class strings so Tailwind can see them.
  const cols = n >= 6 ? 'grid-cols-2 md:grid-cols-3 xl:grid-cols-6' : n >= 3 ? 'grid-cols-1 md:grid-cols-3' : n === 2 ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1';
  const grid = cn('grid gap-3', cols, className);
  if (!probes && loading) return <div className={grid}>{Array.from({ length: n }).map((_, i) => <div key={i} className="panel px-3 py-2.5 space-y-2"><Skeleton h={12} w="60%" /><Skeleton h={10} w="85%" /></div>)}</div>;
  if (!probes) return <Empty title="Probes unavailable" detail={error ? 'The probe endpoint did not answer; it retries every minute.' : undefined} />;
  const list = only ? probes.filter((p) => only.includes(p.id)) : probes;
  return <div className={grid}>{list.map((p) => <ProbeTile key={p.id} probe={p} />)}</div>;
}
