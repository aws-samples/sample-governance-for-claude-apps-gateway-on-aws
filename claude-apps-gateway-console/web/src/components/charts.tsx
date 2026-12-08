import { type ReactNode, useCallback, useId, useRef, useState } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Line, LineChart, Pie, PieChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis, ComposedChart } from 'recharts';
import { useReducedMotion } from 'framer-motion';
import { Database, type LucideIcon } from 'lucide-react';
import { fmtCompact, fmtMs } from '@/lib/format';
import { modelColor, TOKEN_FALLBACK } from '@/lib/colors';
import type { RecordedQuery } from '@/lib/api';
import { Empty, LegendPills, Panel, SeriesTable, ViewToggle, cn } from '@/components/ui';

// SVG presentation attributes (fill/stroke/stopColor) do not resolve CSS variables, so every
// color is read from the CSS tokens at render time (AppShell remounts page content on theme change
// so charts re-read them). `el` scopes the read to a surface with token overrides (.hero-surface);
// the default is the document root. Fallbacks live in lib/colors.ts (TOKEN_FALLBACK) so this file
// holds no literal hex.
const cssVar = (n: string, el?: Element | null) => {
  const fb = TOKEN_FALLBACK[n] ?? '';
  if (typeof window === 'undefined') return fb;
  return getComputedStyle(el ?? document.documentElement).getPropertyValue(n).trim() || fb;
};
export const C = {
  get ok() { return cssVar('--chart-ok'); },
  get warn() { return cssVar('--chart-warn'); },
  get bad() { return cssVar('--chart-bad'); },
  get c429() { return cssVar('--chart-429'); },
  get s401() { return cssVar('--chart-401'); },
  get s403() { return cssVar('--chart-403'); },
  get series() { return [1, 2, 3, 4, 5].map((i) => cssVar(`--chart-series-${i}`)); },
  get line() { return cssVar('--chart-grid'); },
  get fg3() { return cssVar('--chart-tick'); },
  get fg2() { return cssVar('--fg-2'); },
  get accent() { return cssVar('--chart-accent'); },
  get tooltipBg() { return cssVar('--panel'); },
  get tooltipBorder() { return cssVar('--line'); },
};

/**
 * Token reader scoped to a chart's own wrapper element. Charts placed inside `.hero-surface` must
 * read the hero overrides (grid, accent, error, tooltip) rather than the document root. Attach `ref`
 * to the wrapper `<div>`; `t(name)` falls back to the root tokens until the element is mounted.
 */
export function useChartTokens(): { ref: (el: HTMLElement | null) => void; t: (name: string) => string } {
  const elRef = useRef<HTMLElement | null>(null);
  const [, bump] = useState(0);
  const ref = useCallback((el: HTMLElement | null) => { if (el && el !== elRef.current) { elRef.current = el; bump((n) => n + 1); } else elRef.current = el; }, []);
  const t = useCallback((name: string) => cssVar(name, elRef.current), []);
  return { ref, t };
}

/** Insights returns "YYYY-MM-DD HH:MM:SS.000" in UTC. */
const parseTs = (t: string) => new Date(t.includes('T') ? t : t.replace(' ', 'T') + 'Z');
export const tsLabel = (t: string) => parseTs(t).toISOString().slice(11, 16);

/**
 * Round-hour / midnight x-axis ticks for a time series whose `t` values are Insights/ISO timestamps.
 * Returns the `t` values that fall on the grid plus a label formatter; when fewer than 2 match the
 * grid, `ticks` is undefined so Recharts falls back to its automatic ticks.
 */
export function xTicks(data: Array<{ t: string }>, hours: number): { ticks: string[]; fmt: (t: string) => string } {
  const daily = hours > 24;
  const dayFmt = (t: string) => parseTs(t).toISOString().slice(5, 10);
  const dayTimeFmt = (t: string) => parseTs(t).toISOString().slice(5, 16).replace('T', ' ');
  const onGrid = (d: Date) => {
    if (d.getUTCMinutes() !== 0 || d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0) return false;
    const h = d.getUTCHours();
    if (hours <= 6) return true;
    if (hours <= 24) return h % 3 === 0;
    if (h !== 0) return false;
    if (hours <= 24 * 14) return true;
    return Math.floor(d.getTime() / 86_400_000) % 2 === 0;
  };
  const pick = (pred: (d: Date) => boolean) => data.filter((p) => { const d = parseTs(p.t); return !Number.isNaN(d.getTime()) && pred(d); }).map((p) => p.t);
  const ticks = pick(onGrid);
  if (!daily) return { ticks, fmt: tsLabel };
  if (ticks.length >= 2) return { ticks, fmt: dayFmt };
  // Multi-day range whose data spans < 2 midnights (e.g. 7d with one day of traffic): fall back to a
  // 6-hour grid labelled "MM-DD HH:MM" so ticks are distinguishable instead of repeating one date.
  return { ticks: pick((d) => d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCHours() % 6 === 0), fmt: dayTimeFmt };
}

/**
 * Insights `bin()` only emits non-empty buckets, so a quiet period collapses into a line drawn across
 * the gap and the hour grid finds no points to snap to. Infer the bin from the smallest step between
 * consecutive points and insert the missing buckets between the first and last point. Numeric `keys`
 * are filled with 0 (counts); keys not listed stay undefined so line charts break instead of inventing
 * a value (latency). No-op when fewer than 3 points, when the bin cannot be inferred, or when it would
 * add more than 5,000 points.
 */
export function fillGaps<T extends { t: string }>(data: T[], keys: string[]): T[] {
  if (data.length < 3) return data;
  const pts = data.map((p) => ({ p, ms: parseTs(p.t).getTime() })).filter((x) => !Number.isNaN(x.ms)).sort((a, b) => a.ms - b.ms);
  if (pts.length < 3) return data;
  let bin = Infinity;
  for (let i = 1; i < pts.length; i++) { const d = pts[i].ms - pts[i - 1].ms; if (d > 0 && d < bin) bin = d; }
  if (!Number.isFinite(bin) || bin < 60_000) return data;
  const span = (pts[pts.length - 1].ms - pts[0].ms) / bin;
  if (span - pts.length > 5000) return data;
  const iso = data[0].t.includes('T');
  const label = (ms: number) => { const s = new Date(ms).toISOString(); return iso ? s : s.slice(0, 23).replace('T', ' '); };
  const zeros = Object.fromEntries(keys.map((k) => [k, 0]));
  const out: T[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) {
      for (let ms = pts[i - 1].ms + bin; ms < pts[i].ms - bin / 2; ms += bin) out.push({ t: label(ms), ...zeros } as unknown as T);
    }
    out.push(pts[i].p);
  }
  return out;
}
/** Sub-daily series: fill gaps when `hours` is set, otherwise return the data unchanged (current behaviour). */
function prepared<T extends { t: string }>(data: T[], hours: number | undefined, keys: string[]): T[] {
  return hours ? fillGaps(data, keys) : data;
}
/** XAxis props derived from `hours`; empty object (= current behaviour) when hours is absent. Fewer than 2 grid hits → Recharts auto ticks. */
function tickProps(data: Array<{ t: string }>, hours?: number) {
  if (!hours) return {};
  const { ticks, fmt } = xTicks(data, hours);
  return ticks.length >= 2 ? { ticks, tickFormatter: fmt, interval: 0 as const } : { tickFormatter: fmt };
}
const tipLabel = (hours?: number) => (l: unknown) => (hours && hours > 24 ? parseTs(String(l)).toISOString().slice(5, 16).replace('T', ' ') : tsLabel(String(l))) + ' UTC';

const tip = { contentStyle: { background: 'var(--tooltip-bg)', border: '1px solid var(--tooltip-border)', borderRadius: 8, fontSize: 12, boxShadow: '0 6px 20px rgba(20,30,60,.12)' }, labelStyle: { color: 'var(--fg-2)' }, itemStyle: { padding: 0 } };
/** Axis props are built per render so the tick color follows the current theme. */
const axisProps = () => ({ stroke: C.fg3, fontSize: 12, tickLine: false, axisLine: false }) as const;
/** Count-type Y axis: round integer ticks from zero. */
const countAxis = { allowDecimals: false, domain: [0, 'auto'] as [number, 'auto'], tickCount: 5 } as const;
const visible = (hidden: string[] | undefined, k: string) => !hidden || !hidden.includes(k);



export type Threshold = { value: number; label: string };
const thresholdLine = (th?: Threshold) => (th ? <ReferenceLine y={th.value} stroke={C.bad} strokeDasharray="5 4" label={{ value: th.label, fill: C.bad, fontSize: 12, position: 'insideTopRight' }} /> : null);

/* ---------- Requests per minute (live hero chart) ---------- */
export type RpmPoint = { t: string; requests: number; errors: number };

export function LatencyBand({ data: raw, height = 220, syncId, hours, threshold }: { data: Array<{ t: string; p50: number; p95: number; p99: number }>; height?: number; syncId?: string; hours?: number; threshold?: Threshold }) {
  const anim = !useReducedMotion();
  const axis = axisProps();
  const data = prepared(raw, hours, []);
  const d = data.map((x) => ({ ...x, band: typeof x.p50 === 'number' ? [x.p50, x.p99] : undefined }));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={d} syncId={syncId} margin={{ top: 8, right: 8, left: -10, bottom: 0 }}>
        <CartesianGrid stroke={C.line} strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="t" tickFormatter={tsLabel} {...axis} minTickGap={40} {...tickProps(data, hours)} />
        <YAxis {...axis} tickFormatter={(v) => (v >= 1000 ? `${(v / 1000).toFixed(0)}s` : `${v}`)} />
        <Tooltip {...tip} labelFormatter={tipLabel(hours)} formatter={(v: number | number[], n) => [Array.isArray(v) ? `${fmtMs(v[0])} – ${fmtMs(v[1])}` : fmtMs(v), n]} />
        {thresholdLine(threshold)}
        {/* Gap buckets (see fillGaps) carry no latency; connectNulls keeps the pre-existing continuous look. */}
        <Area isAnimationActive={anim} type="monotone" dataKey="band" name="p50–p99" stroke="none" fill={C.accent} fillOpacity={0.14} connectNulls />
        <Line isAnimationActive={anim} type="monotone" dataKey="p95" name="p95" stroke={C.accent} strokeOpacity={0.55} strokeDasharray="4 3" dot={false} strokeWidth={1.2} strokeLinecap="round" connectNulls />
        <Line isAnimationActive={anim} type="monotone" dataKey="p50" name="p50" stroke={C.accent} dot={false} strokeWidth={2} strokeLinecap="round" connectNulls />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

export function MiniLine({ data, dataKey = 'v', color = C.accent, height = 64, format }: { data: Array<Record<string, number | string>>; dataKey?: string; color?: string; height?: number; format?: (v: number) => string }) {
  const anim = !useReducedMotion();
  if (!data.length) return <div className="h-[64px] grid place-items-center text-xs text-fg-3">No datapoints</div>;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
        <defs><linearGradient id={`ml-${dataKey}-${String(color).length}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity={0.4} /><stop offset="100%" stopColor={color} stopOpacity={0} /></linearGradient></defs>
        <Tooltip {...tip} labelFormatter={(l) => tsLabel(String(data[Number(l)]?.t ?? l))} formatter={(v: number) => [format ? format(v) : v.toFixed(1), '']} />
        <Area isAnimationActive={anim} type="monotone" dataKey={dataKey} stroke={color} strokeWidth={1.5} strokeLinecap="round" fill={`url(#ml-${dataKey}-${String(color).length})`} dot={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}



export function LineSeries({ data: raw, keys, height = 200, hours, threshold, hidden }: { data: Array<Record<string, number | string>>; keys: Array<{ k: string; name: string; color?: string }>; height?: number; hours?: number; threshold?: Threshold; hidden?: string[] }) {
  const axis = axisProps();
  const data = prepared(raw as Array<{ t: string } & Record<string, number | string>>, hours, keys.map((k) => k.k));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 8, left: -14, bottom: 0 }}>
        <CartesianGrid stroke={C.line} strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="t" tickFormatter={tsLabel} {...axis} minTickGap={40} {...tickProps(data as Array<{ t: string }>, hours)} />
        <YAxis {...axis} {...countAxis} />
        <Tooltip {...tip} labelFormatter={tipLabel(hours)} />
        {thresholdLine(threshold)}
        {keys.map((x, i) => visible(hidden, x.k) && <Line key={x.k} type="monotone" dataKey={x.k} name={x.name} stroke={x.color ?? C.series[i]} dot={false} strokeWidth={1.6} strokeLinecap="round" />)}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Ensure every series key exists on every bucket (Recharts stacks `undefined` poorly); sorted by `t`. */
export function zeroFill(points: Array<{ t: string } & Record<string, number | string>>, keys: string[]): Array<Record<string, number | string>> {
  return [...points]
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
    .map((p) => { const row: Record<string, number | string> = { ...p }; for (const k of keys) if (typeof row[k] !== 'number') row[k] = 0; return row; });
}

/** Generic stacked bars by series key (cost / tokens over time). `step` in seconds picks the tick label granularity. */
export function StackedBars({ data: raw, keys, height = 220, format, step, hours, colorFor, hidden }: { data: Array<Record<string, number | string>>; keys: string[]; height?: number; format?: (v: number) => string; step?: number; hours?: number; colorFor?: (key: string, i: number) => string; hidden?: string[] }) {
  const anim = !useReducedMotion();
  const axis = axisProps();
  const shown = keys.filter((k) => visible(hidden, k));
  if (!raw.length) return <div className="grid place-items-center text-xs text-fg-3" style={{ height }}>No datapoints</div>;
  const daily = !!step && step >= 86400;
  const data = daily ? raw : prepared(raw as Array<{ t: string } & Record<string, number | string>>, hours, keys);
  const tickFmt = daily ? (t: unknown) => String(t).slice(5, 10) : (t: unknown) => tsLabel(String(t));
  // Daily buckets are already one-per-day: the hour grid would only thin them out, so it applies to sub-daily steps only.
  const ticks = daily ? {} : tickProps(data as Array<{ t: string }>, hours);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: -14, bottom: 0 }}>
        <CartesianGrid stroke={C.line} strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="t" tickFormatter={tickFmt} {...axis} minTickGap={30} {...ticks} />
        <YAxis {...axis} tickFormatter={format} />
        <Tooltip {...tip} cursor={{ fill: 'rgba(120,130,150,0.12)' }} labelFormatter={(l) => (daily ? String(l).slice(0, 10) : tipLabel(hours)(l))} formatter={(v: number, n) => [format ? format(v) : String(v), n]} />
        {shown.map((k, j) => { const i = keys.indexOf(k); return <Bar key={k} isAnimationActive={anim} stackId="s" dataKey={k} name={k} fill={colorFor ? colorFor(k, i) : C.series[i % C.series.length]} radius={j === shown.length - 1 ? [3, 3, 0, 0] : 0} />; })}
      </BarChart>
    </ResponsiveContainer>
  );
}

/* ---------- Responses by HTTP status (F7) ---------- */
export const STATUS_LEGEND: Array<{ key: string; label: string; color: string }> = [
  { key: 's2xx', label: '2xx/3xx', get color() { return C.accent; } },
  { key: 's400', label: '400', get color() { return C.warn; } },
  { key: 's401', label: '401', get color() { return C.s401; } },
  { key: 's403', label: '403', get color() { return C.s403; } },
  { key: 's429', label: '429', get color() { return C.c429; } },
  { key: 's4xxOther', label: 'other 4xx', get color() { return C.fg3; } },
  { key: 's5xx', label: '5xx', get color() { return C.bad; } },
];
export type StatusPoint = { t: string; s2xx: number; s400: number; s401: number; s403: number; s429: number; s4xxOther: number; s5xx: number };
export function StackedStatus({ data: raw, height = 220, hours, hidden }: { data: StatusPoint[]; height?: number; hours?: number; hidden?: string[] }) {
  const anim = !useReducedMotion();
  const axis = axisProps();
  const shown = STATUS_LEGEND.filter((s) => visible(hidden, s.key));
  if (!raw.length) return <div className="grid place-items-center text-xs text-fg-3" style={{ height }}>No datapoints</div>;
  const data = prepared(raw, hours, STATUS_LEGEND.map((s) => s.key));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: -14, bottom: 0 }}>
        <CartesianGrid stroke={C.line} strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="t" tickFormatter={tsLabel} {...axis} minTickGap={40} {...tickProps(data, hours)} />
        <YAxis {...axis} {...countAxis} />
        <Tooltip {...tip} cursor={{ fill: 'rgba(120,130,150,0.12)' }} labelFormatter={tipLabel(hours)} />
        {shown.map((s, i) => <Bar key={s.key} isAnimationActive={anim} stackId="s" dataKey={s.key} name={s.label} fill={s.color} radius={i === shown.length - 1 ? [2, 2, 0, 0] : 0} />)}
      </BarChart>
    </ResponsiveContainer>
  );
}

/* ---------- Donut with centered total (F8) ---------- */
export function Donut({ data, size = 120, format }: { data: Array<{ name: string; value: number; color: string }>; size?: number; format?: (n: number) => string }) {
  const anim = !useReducedMotion();
  const total = data.reduce((a, d) => a + d.value, 0);
  const label = format ? format(total) : new Intl.NumberFormat().format(total);
  if (!total) return <div className="grid place-items-center text-xs text-fg-3" style={{ width: size, height: size }}>No data</div>;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <PieChart width={size} height={size}>
        <Pie data={data} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={size * 0.34} outerRadius={size * 0.47} stroke="none" paddingAngle={data.length > 1 ? 2 : 0} isAnimationActive={anim}>
          {data.map((d) => <Cell key={d.name} fill={d.color} />)}
        </Pie>
        <Tooltip {...tip} formatter={(v: number, n) => [format ? format(v) : String(v), n]} />
      </PieChart>
      <div className="absolute inset-0 grid place-items-center pointer-events-none">
        <span className="text-sm font-semibold tabular-nums text-fg">{label}</span>
      </div>
    </div>
  );
}

/* ---------- Share ring: one arc on a track (W2) ---------- */
/** The % is written beside the ring, not inside it: at 12 px (the type-scale floor) "100%" is wider than the hole. */
export function ShareRing({ value, color, size = 44, label }: { value: number; color: string; size?: number; label?: string }) {
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const pct = Math.round(v * 100);
  const sw = Math.max(3, Math.round(size * 0.09));
  const r = (size - sw) / 2;
  const circ = 2 * Math.PI * r;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${label ?? 'share'} ${pct}%`} className="shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line)" strokeWidth={sw} />
      {v > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeDasharray={`${(v * circ).toFixed(2)} ${circ.toFixed(2)}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />}
    </svg>
  );
}

/* ---------- Model mix donut: ring + centred total + legend (W1) ---------- */
export type MixItem = { id: string; label: string; value: number };
export function ModelMixDonut({ items, caption, size = 'lg', legend, highlight, format, className }: {
  items: MixItem[]; caption: string; size?: 'lg' | 'sm' | number; legend?: boolean; highlight?: string; format?: (n: number) => string; className?: string;
}) {
  const anim = !useReducedMotion();
  const px = size === 'lg' ? 180 : size === 'sm' ? 96 : size;
  const large = px >= 140;
  const showLegend = legend ?? large;
  const fmt = format ?? fmtCompact;
  const total = items.reduce((a, d) => a + d.value, 0);
  const center = highlight ? items.find((d) => d.id === highlight)?.value ?? 0 : total;
  const pct = (v: number) => (total ? Math.round((100 * v) / total) : 0);
  const aria = `${caption}: ${items.map((d) => `${d.label} ${pct(d.value)}%`).join(', ')}`;
  if (!total) return <div className={`grid place-items-center text-xs text-fg-3 rounded-ctl border border-dashed border-line-strong ${className ?? ''}`} style={{ width: px, height: px }}>No data</div>;
  const sorted = [...items].sort((a, b) => b.value - a.value);
  const many = sorted.length > 6;
  return (
    <div role="img" aria-label={aria} className={`flex items-center gap-5 min-w-0 ${className ?? ''}`}>
      <div className="relative shrink-0" style={{ width: px, height: px }}>
        <PieChart width={px} height={px}>
          <Pie data={items} dataKey="value" nameKey="label" cx="50%" cy="50%" innerRadius={px * 0.36} outerRadius={px * 0.5} stroke="none" paddingAngle={items.length > 1 ? 3 : 0} cornerRadius={2} isAnimationActive={anim}>
            {items.map((d) => <Cell key={d.id} fill={modelColor(d.id)} fillOpacity={highlight && d.id !== highlight ? 0.25 : 1} />)}
          </Pie>
          <Tooltip {...tip} formatter={(v: number, n) => [`${fmt(v)} · ${pct(v)}%`, n]} />
        </PieChart>
        <div className="absolute inset-0 grid place-items-center pointer-events-none">
          <div className="text-center leading-tight" style={{ maxWidth: px * 0.68 }}>
            <div className={`font-semibold tabular-nums text-fg ${large ? 'text-xl' : 'text-md'}`}>{fmt(center)}</div>
            <div className={large ? 'text-xs text-fg-3' : 'text-xs leading-[1.15] text-fg-3'}>{caption}</div>
          </div>
        </div>
      </div>
      {showLegend && (
        <ul className="min-w-0 flex-1 space-y-1.5 text-sm">
          {sorted.map((d) => (
            <li key={d.id} className="flex items-center gap-2 min-w-0">
              {many ? <ShareRing value={total ? d.value / total : 0} color={modelColor(d.id)} size={20} label={d.label} /> : <span className="h-2 w-2 rounded-full shrink-0" style={{ background: modelColor(d.id) }} aria-hidden />}
              <span className="truncate text-fg-2 min-w-0 flex-1" title={d.label}>{d.label}</span>
              <span className="font-semibold tabular-nums text-fg text-right w-10">{pct(d.value)}%</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ---------- Gauge: 270° arc with ticks, needle and target marker (W3) ---------- */
const polar = (cx: number, cy: number, r: number, deg: number) => { const a = (deg * Math.PI) / 180; return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as const; };
const arcPath = (cx: number, cy: number, r: number, from: number, to: number) => {
  const [x1, y1] = polar(cx, cy, r, from); const [x2, y2] = polar(cx, cy, r, to);
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
};
export function Gauge({ value, min, max, target, unit, label, sub, invert, format = (n) => String(Math.round(n)) }: {
  value: number | null; min: number; max: number; target: number; unit: string; label: string; sub: string; invert?: boolean; format?: (n: number) => string;
}) {
  const gid = `gauge-${useId().replace(/:/g, '')}`;
  const cx = 100, cy = 78, r = 60, start = 135, sweep = 270;
  const span = Math.max(1e-9, max - min);
  const frac = (n: number) => Math.max(0, Math.min(1, (n - min) / span));
  const v = value ?? 0;
  const vf = frac(v);
  const tf = frac(target);
  const arcLen = (Math.PI * r * sweep) / 180;
  const [nx, ny] = polar(cx, cy, r - 10, start + vf * sweep);
  const tAng = start + tf * sweep;
  const [tx1, ty1] = polar(cx, cy, r - 7, tAng);
  const [tx2, ty2] = polar(cx, cy, r + 7, tAng);
  const [lx, ly] = polar(cx, cy, r + 16, tAng);
  // Gradient runs along the sweep; `invert` = lower is better (ok → warn → bad), else reversed.
  const stops = invert ? ['--ok', '--warn', '--bad'] : ['--bad', '--warn', '--ok'];
  const shown = `${format(v)}${unit}`;
  // The "target" label is HTML over the SVG, anchored just past the marker's outer end (viewBox point → %), so it
  // stays 12 px however far the SVG scales down (as SVG text it rendered at 5–10 px). The box is pushed outward along
  // the marker's direction: left of it on the left, above it at the top, right of it on the right.
  const VB = { x: -24, w: 248, h: 130 };
  const dir = (tAng * Math.PI) / 180;
  const shift = `translate(${(-50 + 50 * Math.cos(dir)).toFixed(1)}%, ${(-50 + 50 * Math.sin(dir)).toFixed(1)}%)`;
  return (
    <div role="img" aria-label={`${label} ${shown}, target ${format(target)}${unit}`} className="min-w-0">
      <div className="relative mx-auto max-w-[240px]">
        <svg viewBox={`${VB.x} 0 ${VB.w} ${VB.h}`} width="100%" className="block" aria-hidden>
          <defs>
            <linearGradient id={gid} x1="0" y1="1" x2="1" y2="1">
              {stops.map((s, i) => <stop key={s} offset={`${i * 50}%`} stopColor={`var(${s})`} stopOpacity={0.85} />)}
            </linearGradient>
          </defs>
          {Array.from({ length: 27 }, (_, i) => { const a = start + (i * sweep) / 26; const [x1, y1] = polar(cx, cy, r + 9, a); const [x2, y2] = polar(cx, cy, r + (i % 13 === 0 ? 14 : 12), a); return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--line-strong)" strokeWidth={1} />; })}
          <path d={arcPath(cx, cy, r, start, start + sweep)} fill="none" stroke="var(--panel-2)" strokeWidth={10} strokeLinecap="round" />
          {vf > 0 && <path d={arcPath(cx, cy, r, start, start + sweep)} fill="none" stroke={`url(#${gid})`} strokeWidth={10} strokeLinecap="round" strokeDasharray={`${(vf * arcLen).toFixed(2)} ${(arcLen * 2).toFixed(2)}`} />}
          <line x1={tx1} y1={ty1} x2={tx2} y2={ty2} stroke="var(--bad)" strokeWidth={3} strokeLinecap="round" />
          <line x1={cx} y1={cy} x2={nx} y2={ny} stroke="var(--fg)" strokeWidth={2} strokeLinecap="round" />
          <circle cx={cx} cy={cy} r={5} fill="var(--fg)" />
        </svg>
        <span data-gauge-target aria-hidden className="pointer-events-none absolute whitespace-nowrap text-xs leading-none text-bad"
          style={{ left: `${((lx - VB.x) / VB.w) * 100}%`, top: `${(ly / VB.h) * 100}%`, transform: shift }}>target</span>
      </div>
      <div className="text-center -mt-1">
        <div className="text-lg font-semibold tabular-nums leading-none text-fg">{shown}</div>
        <div className="mt-1 text-sm text-fg-2">{label}</div>
        <div className="text-xs text-fg-3">{value == null ? 'No requests in range' : sub}</div>
      </div>
    </div>
  );
}

/* ---------- Hero requests chart: area + error line on the navy surface (W4) ---------- */
export type HeroPoint = { t: string; requests: number; errors: number };
export function HeroRequests({ data: raw, bin: _bin, hours, height = 200 }: { data: HeroPoint[]; bin: string; hours: number; height?: number }) {
  const anim = !useReducedMotion();
  const { ref, t } = useChartTokens();
  const data = prepared(raw, hours, ['requests', 'errors']);
  const accent = t('--chart-accent');
  const err = t('--chart-bad');
  const muted = t('--hero-muted');
  const grid = t('--chart-grid');
  const axis = { stroke: muted, fontSize: 12, tickLine: false, axisLine: false } as const;
  return (
    <div ref={ref} className="min-w-0" data-bin={_bin}>
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={data} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
          <defs>
            <linearGradient id="g-hero-req" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={accent} stopOpacity={0.35} /><stop offset="100%" stopColor={accent} stopOpacity={0.02} /></linearGradient>
          </defs>
          <CartesianGrid stroke={grid} strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="t" tickFormatter={tsLabel} {...axis} minTickGap={40} {...tickProps(data, hours)} />
          <YAxis {...axis} {...countAxis} />
          <Tooltip contentStyle={{ background: 'var(--hero-tooltip-bg)', border: '1px solid var(--hero-tooltip-border)', borderRadius: 8, fontSize: 12, color: 'var(--hero-text)' }} labelStyle={{ color: 'var(--hero-muted)' }} itemStyle={{ padding: 0, color: 'var(--hero-text)' }}
            labelFormatter={tipLabel(hours)} itemSorter={(it) => (it.dataKey === 'errors' ? 0 : 1)} cursor={{ stroke: muted, strokeDasharray: '3 3' }} />
          <Area isAnimationActive={anim} type="monotone" dataKey="requests" name="Requests" stroke={accent} fill="url(#g-hero-req)" strokeWidth={2} strokeLinecap="round" style={{ filter: `drop-shadow(0 0 6px ${accent})` }} />
          <Line isAnimationActive={anim} type="monotone" dataKey="errors" name="Errors" stroke={err} strokeWidth={1.5} dot={false} strokeLinecap="round" />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
/** "— Requests  — Errors" legend for the hero chart (colored 12px dashes). */
export const HERO_LEGEND = (
  <span className="inline-flex items-center gap-3 text-sm text-fg-2">
    <span className="inline-flex items-center gap-1.5"><span aria-hidden className="inline-block w-3 h-0.5 rounded-full" style={{ background: 'var(--hero-line)' }} />Requests</span>
    <span className="inline-flex items-center gap-1.5"><span aria-hidden className="inline-block w-3 h-0.5 rounded-full" style={{ background: 'var(--hero-err)' }} />Errors</span>
  </span>
);

/* ---------- Stacked areas by series key (hourly token series, W5) ---------- */
export function StackedAreaSeries({ data: raw, keys, height = 220, hours, colorFor, hidden, format }: { data: Array<Record<string, number | string>>; keys: string[]; height?: number; hours?: number; colorFor?: (key: string, i: number) => string; hidden?: string[]; format?: (v: number) => string }) {
  const anim = !useReducedMotion();
  const axis = axisProps();
  const shown = keys.filter((k) => visible(hidden, k));
  if (!raw.length) return <div className="grid place-items-center text-xs text-fg-3" style={{ height }}>No datapoints</div>;
  const data = prepared(raw as Array<{ t: string } & Record<string, number | string>>, hours, keys);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 8, right: 8, left: -14, bottom: 0 }}>
        <CartesianGrid stroke={C.line} strokeDasharray="1 3" vertical={false} />
        <XAxis dataKey="t" tickFormatter={tsLabel} {...axis} minTickGap={40} {...tickProps(data as Array<{ t: string }>, hours)} />
        <YAxis {...axis} tickFormatter={format} />
        <Tooltip {...tip} labelFormatter={tipLabel(hours)} formatter={(v: number, n) => [format ? format(v) : String(v), n]} />
        {shown.map((k) => { const i = keys.indexOf(k); const c = colorFor ? colorFor(k, i) : C.series[i % C.series.length]; return <Area key={k} isAnimationActive={anim} type="monotone" stackId="s" dataKey={k} name={k} stroke={c} strokeWidth={1.5} strokeLinecap="round" fill={c} fillOpacity={0.55} />; })}
      </AreaChart>
    </ResponsiveContainer>
  );
}

/* ---------- Stacked tokens panel: legend pills + Chart|Table toggle around StackedBars / StackedAreaSeries (W5) ---------- */
const seriesTimeFmt = (step: number, hours: number) => (t: string) => (step >= 86400 ? t.slice(0, 10) : hours > 24 ? parseTs(t).toISOString().slice(5, 16).replace('T', ' ') : tsLabel(t));
export function StackedTokens({ title, subtitle, icon, data, keys, step, hours, format, colorFor, source, queries, note, height = 220, emptyTitle = 'No token data', emptyDetail, className, legendPlacement = 'header' }: {
  title: ReactNode; subtitle?: ReactNode; icon: LucideIcon; data: Array<Record<string, number | string>>; keys: string[]; step: number; hours: number; format: (v: number) => string; colorFor: (key: string, i: number) => string;
  source: ReactNode; queries?: RecordedQuery[]; note?: ReactNode; height?: number; emptyTitle?: string; emptyDetail?: ReactNode; className?: string;
  /** 'toolbar' moves the legend pills to a row above the chart (for half-width panels where the header cannot hold them without hiding the title). */ legendPlacement?: 'header' | 'toolbar';
}) {
  const [hidden, setHidden] = useState<string[]>([]);
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const toggle = (k: string) => setHidden((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]));
  const items = keys.map((k, i) => ({ key: k, label: k, color: colorFor(k, i) }));
  const shownKeys = keys.filter((k) => !hidden.includes(k));
  const empty = !keys.length || !data.length;
  const pills = <LegendPills items={items} hidden={hidden} onToggle={toggle} />;
  const right = empty ? null : <>{legendPlacement === 'header' && pills}<ViewToggle value={view} onChange={setView} ariaLabel={`${typeof title === 'string' ? title : 'Series'} view`} /></>;
  return (
    <Panel icon={icon} title={title} subtitle={subtitle ?? 'Stacked. Click a model to hide it.'} source={source} queries={queries} note={note} right={right} className={className}>
      {!empty && legendPlacement === 'toolbar' && <div className="mb-2">{pills}</div>}
      {empty ? <Empty title={emptyTitle} detail={emptyDetail} />
        : view === 'table' ? <SeriesTable data={data} keys={shownKeys} format={format} timeFmt={seriesTimeFmt(step, hours)} />
        : step >= 86400 ? <StackedBars data={data} keys={keys} step={step} hours={hours} format={format} colorFor={colorFor} hidden={hidden} height={height} />
        : <StackedAreaSeries data={data} keys={keys} hours={hours} format={format} colorFor={colorFor} hidden={hidden} height={height} />}
      <div className="mt-3 flex items-center gap-1.5 text-xs text-fg-3 min-w-0"><Database size={12} className="shrink-0" aria-hidden /><span className="truncate">{source}</span></div>
    </Panel>
  );
}

/* ---------- Inline SVG sparkline (cheap enough for table cells) ---------- */
export function Spark({ values, color = C.accent, width = 80, height = 20 }: { values: number[]; color?: string; width?: number; height?: number }) {
  if (values.length < 2) return <span className="text-fg-3 text-xs">—</span>;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (width - 2) + 1).toFixed(1)},${(height - 1 - (v / max) * (height - 2)).toFixed(1)}`).join(' ');
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden className="inline-block align-middle">
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Five-step sequential blue ramp (tokens --heat-1..5); bins on a square-root scale so quiet hours still show. */
export const HEAT_STEPS = 5;
export function heatLevel(n: number, max: number) { return n <= 0 || max <= 0 ? 0 : Math.max(1, Math.min(HEAT_STEPS, Math.ceil(HEAT_STEPS * Math.sqrt(n / max)))); }
/** Upper bound (requests) of each level, for the legend. */
const heatBound = (k: number, max: number) => Math.ceil(max * (k / HEAT_STEPS) ** 2);

/** Hour × day-of-week heatmap (UTC): stepped blue ramp, row and column totals, peak marked, legend with counts. */
export function Heatmap({ cells }: { cells: Array<{ dow: number; hour: number; n: number }> }) {
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
  for (const c of cells) grid[c.dow][c.hour] += c.n;
  const flat = grid.flat();
  const max = Math.max(0, ...flat);
  const total = flat.reduce((a, b) => a + b, 0);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const rowTotal = grid.map((r) => r.reduce((a, b) => a + b, 0));
  const colTotal = Array.from({ length: 24 }, (_, h) => grid.reduce((a, r) => a + r[h], 0));
  const colMax = Math.max(1, ...colTotal);
  const peakIdx = flat.indexOf(max);
  const peak = max > 0 ? { d: Math.floor(peakIdx / 24), h: peakIdx % 24 } : null;
  const busiestDay = rowTotal.indexOf(Math.max(...rowTotal));
  const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
  if (!total) return <p className="text-sm text-fg-3">No requests in the last 7 days.</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
        <span><span className="text-fg-3">Peak </span><span className="font-medium text-fg">{peak ? `${days[peak.d]} ${hh(peak.h)}` : '—'}</span> <span className="tabular-nums text-fg-2">· {max.toLocaleString()} requests</span></span>
        <span><span className="text-fg-3">Busiest day </span><span className="font-medium text-fg">{days[busiestDay]}</span> <span className="tabular-nums text-fg-2">· {rowTotal[busiestDay].toLocaleString()}</span></span>
        <span><span className="text-fg-3">Total </span><span className="font-medium tabular-nums text-fg">{total.toLocaleString()}</span></span>
      </div>
      <div className="overflow-x-auto">
        <div role="img" aria-label={`Requests by hour, last 7 days. Peak ${peak ? `${days[peak.d]} ${hh(peak.h)} with ${max} requests` : 'none'}.`}
          className="inline-grid min-w-full gap-[3px]" style={{ gridTemplateColumns: '36px repeat(24, minmax(16px, 1fr)) 56px' }}>
          <div />
          {Array.from({ length: 24 }, (_, h) => <div key={h} className="text-center text-xs text-fg-3 tabular-nums">{h % 3 === 0 ? String(h).padStart(2, '0') : ''}</div>)}
          <div className="text-right text-xs text-fg-3">Total</div>
          {grid.map((row, d) => [
            <div key={`d${d}`} className="text-xs leading-[22px] text-fg-2">{days[d]}</div>,
            ...row.map((n, h) => {
              const lvl = heatLevel(n, max);
              const isPeak = !!peak && peak.d === d && peak.h === h;
              return <div key={`${d}-${h}`} title={`${days[d]} ${hh(h)}–${hh((h + 1) % 24)} UTC · ${n.toLocaleString()} request${n === 1 ? '' : 's'}`}
                className={cn('h-[22px] rounded-[4px]', isPeak && 'ring-2 ring-offset-1 ring-[var(--heat-5)] ring-offset-[var(--panel)]')}
                style={{ background: `var(--heat-${lvl})` }} />;
            }),
            <div key={`t${d}`} className={cn('text-right text-xs leading-[22px] tabular-nums', rowTotal[d] ? 'text-fg' : 'text-fg-3')}>{rowTotal[d].toLocaleString()}</div>,
          ])}
          {/* Column totals as small bars: the daily rhythm at a glance. */}
          <div className="text-xs leading-[22px] text-fg-3">All</div>
          {colTotal.map((n, h) => (
            <div key={`c${h}`} className="flex h-[22px] items-end" title={`${hh(h)} UTC · ${n.toLocaleString()} requests across the week`}>
              <div className="w-full rounded-t-[3px]" style={{ height: `${n ? Math.max(8, (100 * n) / colMax) : 0}%`, background: 'var(--heat-3)' }} />
            </div>
          ))}
          <div />
        </div>
      </div>
      <div className="flex items-center gap-2 text-xs text-fg-3">
        <span>Fewer</span>
        {Array.from({ length: HEAT_STEPS }, (_, i) => i + 1).map((k) => (
          <span key={k} className="inline-flex items-center gap-1" title={`${k === 1 ? 1 : heatBound(k - 1, max) + 1}–${heatBound(k, max)} requests an hour`}>
            <span className="h-3 w-5 rounded-[3px]" style={{ background: `var(--heat-${k})` }} aria-hidden />
          </span>
        ))}
        <span>More</span>
        <span className="ml-2 tabular-nums">1–{max.toLocaleString()} requests an hour · UTC</span>
      </div>
    </div>
  );
}

/** Funnel as proportional bars. */
export function Funnel({ steps }: { steps: Array<{ label: string; n: number }> }) {
  const max = Math.max(1, ...steps.map((s) => s.n));
  return (
    <div className="space-y-2">
      {steps.map((s) => (
        <div key={s.label} className="grid grid-cols-[140px_1fr_48px] items-center gap-3 text-sm">
          <span className="text-fg-2 truncate font-mono">{s.label}</span>
          <div className="h-5 rounded-[4px] bg-panel-2 overflow-hidden"><div className="h-full rounded-[4px] bg-accent/70 transition-[width] duration-500" style={{ width: `${(100 * s.n) / max}%` }} /></div>
          <span className="text-right tabular-nums text-fg">{s.n}</span>
        </div>
      ))}
    </div>
  );
}
