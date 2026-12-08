// The strip above the request path: requests reaching the gateway per bin for the
// whole range, stacked: model calls (green) under refusals at sign-in (orange), the same hues as the map. Ticks sit on
// round clock times with the date at each UTC midnight. Click a bin to look at just that bin; click it again, or
// "Whole range", to go back. Keyboard: each bin is a button.
import { cn } from '@/components/ui';
import { fmtInt } from '@/lib/format';
import { binText, binWords, isMidnight, tickLabel, timeTicks, type Focus, type TimelineResp } from '@/lib/network';

export function Timeline({ t, focus, onFocus }: { t: TimelineResp; focus: Focus | null; onFocus: (f: Focus | null) => void }) {
  const n = t.bins.length;
  const max = Math.max(1, ...t.bins.map((b) => b.model + b.refused));
  const ticks = new Set(timeTicks(t.bins.map((b) => b.t), t.binMs, 10));
  const multiDay = Date.parse(t.range.to) - Date.parse(t.range.from) > 86400e3 + 60e3;
  const short = (iso: string) => (multiDay && t.binMs < 86400e3 && !isMidnight(iso) ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : tickLabel(iso));
  const busiest = t.bins.filter((b) => b.refused > b.model).sort((a, b) => b.refused - a.refused).slice(0, 3);
  const word = binWords(t.bin);
  return (
    <div>
      <div className={cn('flex h-10 items-end', n > 100 ? 'gap-px' : 'gap-[2px]')} role="group" aria-label={`Requests per ${word} reaching the gateway`}>
        {t.bins.map((b) => {
          const total = b.model + b.refused, on = focus?.from === b.t;
          const end = new Date(Date.parse(b.t) + t.binMs).toISOString();
          const text = `${binText(b.t, t.binMs)}: ${fmtInt(b.model)} model calls, ${fmtInt(b.refused)} refused${b.capped ? `, ${b.capped} over cap` : ''}`;
          return (
            <button key={b.t} type="button" aria-pressed={on} onClick={() => onFocus(on ? null : { from: b.t, to: end })} title={text} aria-label={text}
              className={cn('flex min-w-0 flex-1 flex-col-reverse overflow-hidden rounded-[2px] outline-none ring-offset-1 ring-offset-panel focus-visible:ring-2 focus-visible:ring-accent',
                !total && 'bg-net-track', on && 'ring-2 ring-accent', focus && !on && 'opacity-40')}
              style={{ height: `${total ? Math.max(8, (100 * total) / max) : 6}%` }}>
              {total > 0 && <>
                <span className="block w-full bg-net-served" style={{ height: `${(100 * b.model) / total}%` }} />
                <span className="block w-full bg-net-missing" style={{ height: `${(100 * b.refused) / total}%` }} />
              </>}
            </button>
          );
        })}
      </div>
      {/* Axis: a tick and label at each round time; labels start at their tick (the last one ends at it). */}
      <div className="relative mt-0.5 h-6 border-t border-line" aria-hidden>
        {t.bins.map((b, i) => {
          if (!ticks.has(b.t)) return null;
          const left = (100 * i) / n, end = left > 92;
          return (
            <span key={b.t} className="absolute top-0" style={{ left: `${left}%` }}>
              <span className="absolute left-0 top-0 h-1.5 w-px bg-line-strong" />
              <span className={cn('absolute top-1.5 whitespace-nowrap text-xs tabular-nums', end && '-translate-x-full', isMidnight(b.t) ? 'font-semibold text-fg-2' : 'text-fg-3')}>{tickLabel(b.t)}</span>
            </span>
          );
        })}
      </div>
      <p className="mt-1 text-xs text-fg-3">
        Requests per {word} reaching the gateway (UTC) · <span className="inline-block h-2 w-2 rounded-sm bg-net-served align-middle" aria-hidden /> model calls · <span className="inline-block h-2 w-2 rounded-sm bg-net-missing align-middle" aria-hidden /> refused at sign-in
        {busiest.length ? <> · busiest refusals {busiest.map((b) => short(b.t)).join(', ')}</> : null} · click a bar to look at just that {word}
        {focus && <> · <button type="button" className="text-accent" onClick={() => onFocus(null)}>Whole range</button></>}
      </p>
    </div>
  );
}
