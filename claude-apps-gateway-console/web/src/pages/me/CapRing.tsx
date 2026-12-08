// My spend's cap ring: the share of the cap used, the notice thresholds as ticks outside the
// ring, and a marker for how far through the month it is (an arc past the marker = spending faster than the month).
// Drawn for the navy hero surface (hero tokens). It's the page's progressbar for assistive tech.
import type { ReactNode } from 'react';
import { motion, useReducedMotion } from 'framer-motion';

export type RingTone = 'ok' | 'warn' | 'bad';
const TONE: Record<RingTone, string> = { ok: 'var(--hero-ok)', warn: 'var(--hero-warn)', bad: 'var(--hero-err)' };

export function CapRing({ value, tone, thresholds, monthShare, size = 184, children }: {
  value: number; tone: RingTone; thresholds: number[]; monthShare: number | null; size?: number; children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const sw = 14, pad = 12;
  const r = (size - sw) / 2 - pad;
  const c = size / 2;
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const at = (frac: number, rr: number) => { const a = (frac * 360 - 90) * (Math.PI / 180); return [c + rr * Math.cos(a), c + rr * Math.sin(a)] as const; };
  const pct = Math.round(Math.min(1, v) * 100);
  return (
    <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Share of your cap used" className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden className="block">
        <circle cx={c} cy={c} r={r} fill="none" stroke="var(--line)" strokeWidth={sw} />
        {v > 0 && (
          <motion.circle cx={c} cy={c} r={r} fill="none" stroke={TONE[tone]} strokeWidth={sw} strokeLinecap="round" transform={`rotate(-90 ${c} ${c})`}
            initial={reduced ? { pathLength: v } : { pathLength: 0 }} animate={{ pathLength: v }} transition={{ duration: 0.9, ease: 'easeOut' }} />
        )}
        {thresholds.map((t) => { const [x1, y1] = at(t / 100, r + sw / 2 + 2); const [x2, y2] = at(t / 100, r + sw / 2 + 8); return <line key={t} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--fg-3)" strokeWidth={1.5} strokeLinecap="round" />; })}
        {monthShare != null && (() => { const [x, y] = at(Math.max(0, Math.min(1, monthShare)), r); return <circle cx={x} cy={y} r={3.5} fill="var(--hero-from)" stroke="var(--hero-text)" strokeWidth={1.5} />; })()}
      </svg>
      <div className="absolute inset-0 grid place-items-center text-center">{children}</div>
    </div>
  );
}
