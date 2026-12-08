import { ACCESS_LABEL, type Access } from '@shared/access';
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { X, ChevronLeft, Copy, Check, AlertTriangle, Inbox, Database, Info, Lock, BarChart3, Table2, type LucideIcon } from 'lucide-react';
import type { Enforcement, Propagation, Severity } from '@shared/types';
import type { RecordedQuery } from '@/lib/api';
import { strHash } from '@/lib/colors';
import { useInPane } from '@/lib/useFillHeight';
import { useFillActive } from './layout';
import { confirmDiscard, useFocusTrap, useLayer } from './feedback';
import { FloatingPortal, useFloating } from '@/lib/floating';

/** Vite dev mode (no vite/client types in this tsconfig). Length guards below only warn in dev. */
const DEV = (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true;

export function cn(...xs: Array<string | false | null | undefined>) { return xs.filter(Boolean).join(' '); }

/* ---------- Icon tile (28px accent-soft square with a 16px lucide icon) ---------- */
export function IconTile({ icon: Icon, className }: { icon: LucideIcon; className?: string }) {
  return <span className={cn('icon-tile', className)} aria-hidden><Icon size={16} /></span>;
}

/* ---------- Panel ---------- */
export interface PanelProps {
  title?: ReactNode; kicker?: ReactNode; right?: ReactNode; children: ReactNode; className?: string; pad?: boolean; fit?: boolean; queries?: RecordedQuery[];
  /** Lucide icon rendered in a 28px tile left of the title. */
  icon?: LucideIcon;
  /** 12px grey line under the title. */
  subtitle?: ReactNode;
  /** Where the data comes from (e.g. "CloudWatch Logs Insights · gateway log group"). Default variant: shown inside the header (i) Provenance popover. Hero variant: one short footer line. */
  source?: ReactNode;
  /** Short explanatory paragraph about the data/metric. Always lives in the header (i) Provenance popover. */
  note?: ReactNode;
  /** 'hero' = navy gradient surface with scoped token overrides (see .hero-surface). */
  variant?: 'default' | 'hero';
}
export function Panel({ title, kicker, right, children, className, pad = true, fit, queries, icon: Icon, subtitle, source, note, variant = 'default' }: PanelProps) {
  if (DEV && typeof subtitle === 'string' && subtitle.length > 60) console.warn(`[Panel] subtitle > 60 chars: ${subtitle}`);
  const hasQueries = !!queries && queries.length > 0;
  const hero = variant === 'hero';
  // Inside a contained-scroll <Fill>, the panel flexes so a <Scroll> in its body can take the leftover height.
  const inFill = useFillActive();
  // Default panels put source + note + queries behind the header (i); heroes keep the source as a footer line and only note/queries go behind the (i).
  const provenance = hero
    ? (note || hasQueries ? <Provenance note={note} queries={queries} /> : null)
    : (source || note || hasQueries ? <Provenance source={source} note={note} queries={queries} /> : null);
  const footer = hero && source ? (
    <div className="mt-3 flex items-center gap-1.5 text-xs text-fg-3 min-w-0">
      <Database size={12} className="shrink-0" aria-hidden /><span className="truncate">{source}</span>
    </div>
  ) : null;
  return (
    <section className={cn('panel flex flex-col min-w-0', inFill && 'min-h-0', hero && 'hero-surface panel-hero', fit && 'self-start', className)}>
      {(title || kicker || right || Icon || subtitle || provenance) && (
        <header className="relative flex items-center justify-between gap-3 px-5 pt-4 pb-3">
          <div className="min-w-0 flex items-center gap-2.5">
            {Icon && <IconTile icon={Icon} />}
            <div className="min-w-0">
              {kicker && <div className="kicker">{kicker}</div>}
              {title && <h2 className="text-md font-semibold text-fg truncate">{title}</h2>}
              {subtitle && <div className="mt-0.5 text-sm text-fg-3 truncate" title={typeof subtitle === 'string' ? subtitle : undefined}>{subtitle}</div>}
            </div>
          </div>
          {(right || provenance) && <div className="text-xs text-fg-3 shrink-0 flex items-center gap-2">{right}{provenance}</div>}
        </header>
      )}
      <div className={cn('min-w-0 flex-1', pad ? 'px-5 pb-5' : 'flex flex-col min-h-0', pad && inFill && 'flex flex-col min-h-0')}>{children}{pad && footer}</div>
      {!pad && footer && <div className="px-5 pb-4">{footer}</div>}
    </section>
  );
}

/** ⓘ popovers stay under 60 % of the window height and scroll inside past that. */
const popMax = () => Math.round(window.innerHeight * 0.6);

/**
 * Shared (i) button + popover. Closes on outside click and Escape (focus returns to the trigger). Swallows its own
 * clicks/keys so it can sit inside clickable tiles. The popover is a floating layer (lib/floating.ts): it opens toward
 * the side with room and stays inside the window, whatever box the (i) sits in.
 */
function InfoPopover({ label, align = 'right', widthCls = 'w-[420px]', btnCls = 'h-6 w-6', iconSize = 13, children, className }: {
  label: string; align?: 'left' | 'right'; widthCls?: string; btnCls?: string; iconSize?: number; children: ReactNode; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const { style } = useFloating(open, btn, pop, { align: align === 'left' ? 'start' : 'end', maxHeight: popMax });
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { const t = e.target as Node; if (!ref.current?.contains(t) && !pop.current?.contains(t)) setOpen(false); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); btn.current?.focus(); } };
    window.addEventListener('mousedown', h); window.addEventListener('keydown', k);
    return () => { window.removeEventListener('mousedown', h); window.removeEventListener('keydown', k); };
  }, [open]);
  return (
    <span ref={ref} className={cn('relative inline-flex shrink-0', className)}>
      <button ref={btn} type="button" aria-label={label} aria-haspopup="dialog" aria-expanded={open} title={label}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
        className={cn(btnCls, 'grid place-items-center rounded-ctl text-fg-3 hover:text-fg hover:bg-panel-2')}>
        <Info size={iconSize} aria-hidden />
      </button>
      {open && (
        <FloatingPortal>
          <div ref={pop} role="dialog" aria-label={label} onClick={(e) => e.stopPropagation()} style={style}
            className={cn('fixed z-[65] max-w-[calc(100vw-16px)] overflow-auto overscroll-contain rounded-ctl bg-panel border border-line-strong shadow-pop p-3 text-sm text-left space-y-2 normal-case tracking-normal font-normal', widthCls)}>
            {children}
          </div>
        </FloatingPortal>
      )}
    </span>
  );
}

/** Header (i) button that opens a popover with the card's data source, an optional explanatory note and the recorded queries. Closes on outside click and Escape. */
export function Provenance({ source, note, queries, className }: { source?: ReactNode; note?: ReactNode; queries?: RecordedQuery[]; className?: string }) {
  const hasQueries = !!queries && queries.length > 0;
  return (
    <InfoPopover label="Data source and query" className={className}>
      {source && <div className="flex items-start gap-1.5 text-fg-2 min-w-0"><Database size={12} className="shrink-0 mt-0.5" aria-hidden /><span className="min-w-0 break-words">{source}</span></div>}
      {note && <p className="text-fg-2 leading-snug">{note}</p>}
      {hasQueries && <QueryFooter queries={queries!} flat />}
    </InfoPopover>
  );
}

/** (i) next to a setting label; the popover explains the setting. `label` names the setting for screen readers. */
export function SettingHint({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <InfoPopover label={`About ${label}`} align="left" widthCls="w-[340px]" btnCls="h-5 w-5" iconSize={12} className={className}>
      <div className="text-fg-2 leading-snug space-y-2">{children}</div>
    </InfoPopover>
  );
}

/** Small (i) next to a KPI kicker; the explanation (event names, formulas) lives in its popover. */
export function InfoHint({ children, className, align = 'left' }: { children: ReactNode; className?: string; /** 'right' when the (i) sits at the right edge of its container. */ align?: 'left' | 'right' }) {
  return (
    <InfoPopover label="About this metric" align={align} widthCls="w-[280px]" btnCls="h-5 w-5" iconSize={12} className={className}>
      <div className="text-fg-2 leading-snug space-y-1">{children}</div>
    </InfoPopover>
  );
}

/** Lists the Insights / PromQL queries an endpoint ran. Default: collapsible disclosure (`inline` keeps the summary on a footer row). `flat`: just the list, for use inside the Provenance popover. */
export function QueryFooter({ queries, inline, flat, className }: { queries: RecordedQuery[]; inline?: boolean; flat?: boolean; className?: string }) {
  const list = (
    <div className={cn('space-y-2', !flat && 'mt-2')}>
      {queries.map((q, i) => (
        <div key={i}>
          <div className="flex items-center gap-2 mb-1">
            <Badge sev="off" mono>{q.kind}</Badge>
            <span className="text-fg-3 truncate">{q.source}</span>
            <CopyBtn text={q.text} className="ml-auto" />
          </div>
          <pre className="font-mono text-xs whitespace-pre-wrap break-all rounded-ctl bg-panel-2 border border-line p-2 text-fg-2 text-left">{q.text}</pre>
        </div>
      ))}
    </div>
  );
  if (flat) return <div className={cn('text-sm', className)}>{list}</div>;
  return (
    <details className={cn('text-sm', !inline && 'mt-3', className)}>
      <summary className={cn('cursor-pointer text-fg-3 hover:text-fg whitespace-nowrap leading-4', inline && 'text-right')}>View query ({queries.length})</summary>
      {list}
    </details>
  );
}

/* ---------- Badges ---------- */
const sevCls: Record<Severity, string> = {
  ok: 'bg-ok/15 text-ok', warn: 'bg-warn/15 text-warn', bad: 'bg-bad/15 text-bad', info: 'bg-accent/15 text-accent', off: 'bg-fg-3/15 text-fg-3',
};
export function Badge({ sev = 'info', children, className, mono }: { sev?: Severity; children: ReactNode; className?: string; mono?: boolean }) {
  return <span className={cn('chip', sevCls[sev], mono && 'font-mono', className)}>{children}</span>;
}
export function EnforcementBadge({ e }: { e: Enforcement }) {
  const map: Record<Enforcement, [Severity, string, string]> = {
    server: ['ok', 'SERVER', 'Enforced by the gateway on every request; cannot be bypassed by a client'],
    bedrock: ['ok', 'BEDROCK', 'Enforced by Amazon Bedrock on every call to the models it lists, from anyone in the account; cannot be bypassed by a client'],
    device: ['info', 'DEVICE', 'Applied by Claude Code / Claude Desktop on the device; a modified client can ignore it'],
    mdm: ['off', 'MDM', 'Device-resident setting delivered by MDM or a local file; not visible to the gateway'],
    off: ['off', 'OFF', 'Not enabled in this deployment'],
    'n/a': ['off', 'N/A', ''],
  };
  const [sev, label, tip] = map[e];
  return <span title={tip}><Badge sev={sev} className="font-bold tracking-wide">{label}</Badge></span>;
}
export function StatusPill({ status }: { status: number | undefined | null }) {
  if (status == null) return <span className="text-fg-3">—</span>;
  const sev: Severity = status < 300 ? 'ok' : status === 429 ? 'warn' : status >= 500 ? 'bad' : status >= 400 ? 'warn' : 'info';
  return <Badge sev={sev} mono>{status}</Badge>;
}

/* ---------- StateChip: read-only rendering of a boolean / enforcement flag (never a toggle) ---------- */
export type ChipState = boolean | 'enforced' | 'default' | null | undefined;
/** true → green `onLabel`; false → grey `offLabel`; 'enforced' → green "Enforced by the gateway" with a lock; 'default' / null / undefined → grey "Default". */
export function StateChip({ state, onLabel = 'On', offLabel = 'Off', className }: { state: ChipState; onLabel?: string; offLabel?: string; className?: string }) {
  if (state === 'enforced') return <Badge sev="ok" className={className}><Lock size={10} aria-hidden /> Enforced by the gateway</Badge>;
  if (state === true) return <Badge sev="ok" className={className}>{onLabel}</Badge>;
  if (state === false) return <Badge sev="off" className={className}>{offLabel}</Badge>;
  return <Badge sev="off" className={className}>Default</Badge>;
}

/* ---------- User status pill (Cognito status + sign-in history) ---------- */
/**
 * By the API's access (@shared/access): red for anyone who can't sign in (Suspended, "Suspended · not finished",
 * "Sign-in off · requests not blocked"), amber for a suspension whose sign-in was turned back on outside the console;
 * otherwise blue "Never signed in" · green Active (CONFIRMED) · amber <status>. Without access (older API): Cognito alone.
 */
export function UserStatusPill({ enabled, neverSignedIn, status, access }: { enabled: boolean; neverSignedIn: boolean | null; status: string; access?: Access }) {
  if (access && access !== 'active' && access !== 'invited' && access !== 'unknown') {
    const { label, detail } = ACCESS_LABEL[access];
    return <span title={detail}><Badge sev={access === 'drift' ? 'warn' : access === 'removed' ? 'off' : 'bad'}>{label}</Badge></span>;
  }
  if (!access && !enabled) return <Badge sev="bad">Suspended</Badge>;
  if (neverSignedIn) return <Badge sev="info">Never signed in</Badge>;
  if (status === 'CONFIRMED') return <Badge sev="ok">Active</Badge>;
  return <Badge sev="warn">{status.toLowerCase().replace(/_/g, ' ')}</Badge>;
}

/* ---------- Propagation (how a config change reaches clients) ---------- */
const PROPAGATION_LEGEND: Record<Propagation, [string, string]> = {
  live: ['Live', 'Takes effect immediately via the gateway admin API'],
  redeploy: ['Redeploy', 'Requires rebuilding/redeploying the gateway image (gateway.yaml is baked in)'],
  'redeploy-cdk': ['Redeploy (CDK)', 'Requires a CDK deploy of the gateway stack'],
  mdm: ['MDM', 'Device-resident; delivered by MDM or a local file, not by the gateway'],
};
export function PropagationBadge({ p }: { p: Propagation }) {
  const [label, tip] = PROPAGATION_LEGEND[p] ?? PROPAGATION_LEGEND.redeploy;
  return <span title={tip}><Badge sev="off">{label}</Badge></span>;
}

/* ---------- Avatar (initials) ---------- */
function initials(name: string): string {
  const local = name.includes('@') ? name.slice(0, name.indexOf('@')) : name;
  const parts = local.split(/[._\-\s]+/).filter(Boolean);
  const s = parts.length >= 2 ? parts[0][0] + parts[1][0] : local.slice(0, 2);
  return s.toUpperCase() || '?';
}
export function Avatar({ name, size = 22, className }: { name: string; size?: number; className?: string }) {
  const hue = strHash(name) % 360;
  return (
    <span aria-hidden title={name} className={cn('inline-grid place-items-center rounded-full shrink-0 font-semibold select-none', className)}
      style={{ width: size, height: size, fontSize: Math.max(12, Math.round(size * 0.42)), background: `oklch(70% 0.12 ${hue})`, color: 'oklch(20% 0.03 ' + hue + ')' }}>
      {initials(name)}
    </span>
  );
}

/* ---------- Person cell (avatar + name/email, mono sub fallback) ---------- */
/** `hideSub`: directory rows keep the sub in a tooltip instead of a second mono line, so the row reads as a person. */
export function PersonCell({ email, sub, name, className, hideSub }: { email: string | null | undefined; sub?: string | null; name?: string | null; className?: string; hideSub?: boolean }) {
  const primary = name || email || (sub ? sub.slice(0, 8) + '…' : '—');
  const secondary = name ? email : null;
  if (hideSub) sub = null;
  return (
    <span className={cn('inline-flex items-center gap-2.5 min-w-0', className)}>
      <Avatar name={email || name || sub || '?'} size={28} />
      <span className="min-w-0 leading-tight">
        <span className="block text-sm font-medium text-fg truncate">{primary}</span>
        {secondary ? <span className="block text-xs text-fg-3 truncate">{secondary}</span>
          : sub ? <span className="block font-mono text-xs text-fg-3 truncate">{sub}</span> : null}
      </span>
    </span>
  );
}

/* ---------- Delta chip (vs. prior window) ---------- */
/**
 * `neutral`: for volume metrics (requests, users, tokens) a drop is not "bad", so the chip stays grey either way.
 * Use the default (green up / red down) or `invert` only where direction carries a judgement (errors, latency, spend).
 */
export function DeltaChip({ value, prev, label, format, invert, neutral }: { value: number; prev: number | null | undefined; label: string; format?: (n: number) => string; invert?: boolean; neutral?: boolean }) {
  if (prev == null) return null;
  const title = `${format ? format(prev) : prev} in the prior ${label}`;
  if (prev === 0) return value > 0 ? <span title={title}><Badge sev="info">new</Badge></span> : <span title={title}><Badge sev="off">— flat</Badge></span>;
  const pct = (value - prev) / prev;
  if (Math.abs(pct) < 0.005) return <span title={title}><Badge sev="off">— flat</Badge></span>;
  const up = pct > 0;
  const sev: Severity = neutral ? 'off' : up ? (invert ? 'bad' : 'ok') : invert ? 'ok' : 'bad';
  return <span title={title}><Badge sev={sev}>{up ? '▲' : '▼'} {Math.round(Math.abs(pct) * 100)}%</Badge></span>;
}

/* ---------- KPI ---------- */
function KpiSpark({ values }: { values: number[] }) {
  const w = 60, h = 18;
  if (values.length < 2) return null;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (w - 2) + 1).toFixed(1)},${(h - 1 - (v / max) * (h - 2)).toFixed(1)}`).join(' ');
  return <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden className="shrink-0 self-end"><polyline points={pts} fill="none" stroke="var(--accent)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" /></svg>;
}
export function Kpi({ kicker, value, unit, sub, hint, right, trend, spark, delta, icon: Icon, chip, active, className }: {
  kicker: string; value: ReactNode; unit?: string; sub?: ReactNode; right?: ReactNode; trend?: ReactNode; spark?: number[];
  /** Explanation (event names, formulas, caveats) shown behind a small (i) next to the kicker. Keep `sub` to ≤ 6 plain words. */
  hint?: ReactNode;
  delta?: { value: number; prev: number | null; label: string; format?: (n: number) => string; invert?: boolean; neutral?: boolean };
  /** Icon tile shown left of the kicker. */
  icon?: LucideIcon;
  /** Light-grey pill rendered next to the value (e.g. "match", "1/1 tasks"). */
  chip?: ReactNode;
  /** Selected state for tiles that act as filters: 2px accent top border + soft accent fill. */
  active?: boolean;
  className?: string;
}) {
  if (DEV && typeof sub === 'string' && sub.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length > 6) console.warn(`[Kpi] sub > 6 words (${kicker}): ${sub}`);
  return (
    <Panel className={cn(active && 'border-t-2 border-t-accent bg-accent-soft', className)}>
      <div className="flex items-start justify-between gap-2 pt-3.5">
        <div className="flex items-center gap-2 min-w-0">
          {Icon && <IconTile icon={Icon} />}
          <div className="flex items-center gap-1 min-w-0"><div className="kicker truncate">{kicker}</div>{hint && <InfoHint>{hint}</InfoHint>}</div>
        </div>
        {right}
      </div>
      <div className="mt-3 flex items-baseline gap-2 flex-wrap">
        <div className="text-3xl font-semibold leading-none tabular-nums tracking-[-0.01em]">{value}</div>
        {unit && <div className="text-sm text-fg-2">{unit}</div>}
        {chip && <span className="chip bg-panel-2 text-fg-2">{chip}</span>}
        {spark && <div className="ml-auto flex items-end"><KpiSpark values={spark} /></div>}
      </div>
      {delta && delta.prev != null && <div className="mt-2 text-sm"><DeltaChip value={delta.value} prev={delta.prev} label={delta.label} format={delta.format} invert={delta.invert} neutral={delta.neutral} /></div>}
      {sub && <div className="mt-2 text-sm text-fg-2" title={typeof sub === 'string' ? sub : undefined}>{sub}</div>}
      {trend && <div className="mt-2">{trend}</div>}
    </Panel>
  );
}

/** Animated count-up for numbers. Renders the final value immediately under reduced motion. */
export function CountUp({ value, format = (n: number) => new Intl.NumberFormat().format(Math.round(n)) }: { value: number; format?: (n: number) => string }) {
  const reduced = useReducedMotion();
  const [v, setV] = useState(value);
  useEffect(() => {
    if (reduced) { setV(value); return; }
    const from = v, to = value, t0 = performance.now(), d = 400;
    let raf = 0;
    const tick = (t: number) => { const k = Math.min(1, (t - t0) / d); const e = 1 - Math.pow(1 - k, 3); setV(from + (to - from) * e); if (k < 1) raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, reduced]);
  return <>{format(v)}</>;
}

/* ---------- Skeleton / Empty / Error ---------- */
export function Skeleton({ h = 16, w = '100%', className }: { h?: number; w?: string | number; className?: string }) {
  return <div className={cn('skel', className)} style={{ height: h, width: w }} aria-hidden />;
}
export function Rows({ n = 5 }: { n?: number }) { return <div className="space-y-2 py-2">{Array.from({ length: n }).map((_, i) => <Skeleton key={i} h={14} w={`${70 + ((i * 13) % 30)}%`} />)}</div>; }
export function Empty({ title, detail, action }: { title: string; detail?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5 rounded-ctl border border-dashed border-line-strong px-4 py-3 text-sm">
      <Inbox size={13} className="text-fg-3 shrink-0" aria-hidden />
      <span className="font-medium text-fg-2 shrink-0">{title}</span>
      {detail && <span className="text-fg-3 min-w-0">{detail}</span>}
      {action && <span className="ml-auto shrink-0">{action}</span>}
    </div>
  );
}

/* ---------- Copy ---------- */
export function CopyBtn({ text, className }: { text: string; className?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button type="button" className={cn('inline-flex items-center text-fg-3 hover:text-fg', className)} title="Copy" aria-label={ok ? 'Copied' : 'Copy'} onClick={() => { navigator.clipboard.writeText(text); setOk(true); setTimeout(() => setOk(false), 1200); }}>
      {ok ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}
export function Mono({ children, copy, className }: { children: string; copy?: boolean; className?: string }) {
  return <span className={cn('font-mono text-xs inline-flex items-center gap-1', className)}>{children}{copy && <CopyBtn text={children} />}</span>;
}

/* ---------- Side sheet ---------- */
/**
 * Side panel. Escape closes only the top-most open layer. `busy`: a write is in flight, so
 * ✕, Escape and the scrim do nothing (the panel can't lose the result). `dirty`: unsent input; closing asks first in
 * the console's dialog (the string says what would be lost). Focus moves in on open, stays inside, and returns to
 * the opener. 768–1023 px: at most 480 px wide, over the page. Below 768 px it opens full screen with a back button;
 * `footer` stays pinned at the bottom. `dirtyTitle` / `keepLabel` name what closing would discard ("Discard this cap?").
 */
export function Sheet({ open, onClose, title, children, width = 560, busy, dirty, dirtyTitle = 'Discard what you entered?', keepLabel = 'Keep editing', footer, backLabel }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; width?: number; busy?: boolean; dirty?: string | false | null; dirtyTitle?: string; keepLabel?: string; footer?: ReactNode; backLabel?: string }) {
  const ref = useRef<HTMLElement>(null);
  const tryClose = useCallback(async () => {
    if (busy) return;
    if (dirty && !(await confirmDiscard(dirty, dirtyTitle, keepLabel))) return;
    onClose();
  }, [busy, dirty, dirtyTitle, keepLabel, onClose]);
  useLayer(open, () => { void tryClose(); }, !!busy);
  useFocusTrap(open, ref);
  return (
    <AnimatePresence>
      {open && (
        <>
          {/* !m-0: a Sheet often renders inside a space-y-* stack, whose sibling margin would push the fixed scrim and
              panel down (the footer ended up 24 px below the viewport). */}
          <motion.div className="fixed inset-0 !m-0 bg-black/50 z-40" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => { void tryClose(); }} aria-hidden />
          <motion.aside ref={ref} role="dialog" aria-modal aria-busy={busy || undefined} aria-label={typeof title === 'string' ? title : undefined} className="fixed right-0 top-0 !m-0 h-full z-50 bg-panel border-l border-line shadow-pop flex flex-col w-[min(var(--sheet-w),100vw)] belowlg:w-[min(var(--sheet-w),480px,100vw)] phone:!w-screen" style={{ ['--sheet-w' as string]: `${width}px` }}
            initial={{ x: 40, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: 40, opacity: 0 }} transition={{ type: 'spring', stiffness: 380, damping: 34 }}>
            <header className="flex items-center justify-between gap-2 px-4 h-12 border-b border-line shrink-0">
              <button type="button" onClick={() => { void tryClose(); }} disabled={busy} className="md:hidden -ml-1 inline-flex items-center gap-1 text-sm text-accent disabled:opacity-40" aria-label={backLabel ? `Back to ${backLabel}` : 'Back'}><ChevronLeft size={16} aria-hidden />{backLabel ?? 'Back'}</button>
              <div className="text-sm font-semibold truncate phone:flex-1">{title}</div>
              <button type="button" onClick={() => { void tryClose(); }} disabled={busy} title={busy ? 'Saving… it closes when the gateway answers' : undefined} className="phone:hidden text-fg-3 hover:text-fg disabled:opacity-35" aria-label="Close"><X size={16} /></button>
            </header>
            <div className="flex-1 overflow-y-auto p-4">{children}</div>
            {footer && <footer className="shrink-0 border-t border-line bg-panel px-4 py-3">{footer}</footer>}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

/* ---------- Pills: segmented pill tabs with optional counts (filter chips, period pickers) ---------- */
export function Pills<T extends string>({ options, value, onChange, ariaLabel, className }: { options: Array<{ id: T; label: string; count?: number }>; value: T; onChange: (v: T) => void; ariaLabel: string; className?: string }) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cn('inline-flex items-center gap-1 flex-wrap text-sm', className)}>
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={active} onClick={() => onChange(o.id)} className={cn('inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border font-medium whitespace-nowrap transition-colors', active ? 'bg-accent-soft text-accent border-accent/30' : 'bg-panel border-line text-fg-2 hover:text-fg hover:border-line-strong')}>
            {o.label}{o.count != null && <span className={cn('tabular-nums', active ? 'text-accent/80' : 'text-fg-3')}>{o.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Legend dots: click-to-hide series legend (aria-pressed buttons) ---------- */
export function LegendDots({ items, hidden = [], onToggle, className }: { items: Array<{ key: string; label: string; color: string }>; hidden?: string[]; onToggle?: (key: string) => void; className?: string }) {
  return (
    <div className={cn('flex items-center gap-x-3 gap-y-1 flex-wrap text-sm', className)}>
      {items.map((it) => {
        const off = hidden.includes(it.key);
        return (
          <button key={it.key} type="button" aria-pressed={!off} disabled={!onToggle} onClick={() => onToggle?.(it.key)} title={onToggle ? (off ? `Show ${it.label}` : `Hide ${it.label}`) : undefined}
            className={cn('inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 -mx-1', onToggle && 'hover:bg-panel-2', off ? 'text-fg-3 line-through opacity-70' : 'text-fg-2')}>
            <span className="h-2 w-2 rounded-full shrink-0" style={{ background: off ? 'var(--fg-3)' : it.color }} aria-hidden />
            <span className="tabular-nums">{it.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Key/value grid ---------- */
export function KV({ rows }: { rows: Array<[ReactNode, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[minmax(120px,max-content)_1fr] gap-x-4 gap-y-1.5 text-sm">
      {rows.map(([k, v], i) => (<Fragment key={i}><dt className="text-fg-3">{k}</dt><dd className="text-fg min-w-0 break-words">{v ?? <span className="text-fg-3">—</span>}</dd></Fragment>))}
    </dl>
  );
}

/* ---------- JSON viewer ---------- */
export function Json({ value, maxH = 480 }: { value: unknown; maxH?: number }) {
  const text = JSON.stringify(value, null, 2);
  // Inside a contained scroll pane the pane scrolls, not the block.
  const inPane = useInPane();
  return (
    <div className="relative rounded-ctl bg-panel-2 border border-line">
      <CopyBtn text={text} className="absolute right-2 top-2" />
      <pre className="font-mono text-xs leading-[1.5] p-3 overflow-auto text-fg-2" style={{ maxHeight: inPane ? undefined : maxH }}>{text}</pre>
    </div>
  );
}
export function Code({ text, maxH = 560 }: { text: string; maxH?: number }) {
  const inPane = useInPane();
  return (
    <div className="relative rounded-ctl bg-panel-2 border border-line">
      <CopyBtn text={text} className="absolute right-2 top-2" />
      <pre className="font-mono text-xs leading-[1.5] p-3 overflow-auto text-fg-2" style={{ maxHeight: inPane ? undefined : maxH }}>{text}</pre>
    </div>
  );
}

/* ---------- Source badge ---------- */
export function Source({ children }: { children: ReactNode }) { return <span className="text-xs text-fg-3">{children}</span>; }

/* ---------- Utilization bar ---------- */
/** Spend/quota utilization (0..1+). `null` means no cap → renders "unlimited". */
/** `neutral`: a plain accent bar for relative comparison (share of the top spender) where red/amber would wrongly imply a breach. */
export function UtilBar({ value, label, className, width = 'w-24', neutral }: { value: number | null | undefined; label: string; className?: string; width?: string; neutral?: boolean }) {
  const reduced = useReducedMotion();
  if (value == null) return <span className="text-fg-3 text-xs">unlimited</span>;
  const pct = `${Math.min(100, value * 100)}%`;
  const fill = neutral ? 'bg-accent' : value >= 0.95 ? 'bg-bad' : value >= 0.75 ? 'bg-warn' : 'bg-ok';
  return (
    <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(Math.min(1, value) * 100)} aria-label={label} className={cn('inline-flex items-center gap-2', className)}>
      <div className={cn('h-1.5 rounded-full bg-panel-2 overflow-hidden', width)}>
        <motion.div className={cn('h-full rounded-full', fill)} initial={reduced ? false : { width: 0 }} animate={{ width: pct }} transition={{ duration: 0.5, ease: 'easeOut' }} />
      </div>
      {!neutral && <span className={cn('tabular-nums text-sm', value >= 1 ? 'text-bad' : 'text-fg-2')}>{Math.round(value * 100)}%</span>}
    </div>
  );
}

/* ---------- Segmented toggle (same look as page.RangePicker) ---------- */
export function Seg<T extends string>({ options, value, onChange, ariaLabel }: { options: Array<{ id: T; label: string }>; value: T; onChange: (v: T) => void; ariaLabel: string }) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex items-center h-8 rounded-ctl bg-panel-2 border border-line p-0.5 text-sm">
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={active} onClick={() => onChange(o.id)} className={cn('px-2 h-7 rounded-[6px] font-medium', active ? 'bg-panel text-fg shadow-sm' : 'text-fg-3 hover:text-fg')}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Config integrity ring (match = full green ring + check, drift = red, unknown = partial grey) ---------- */
export function IntegrityRing({ status, size = 44 }: { status: 'match' | 'drift' | 'unknown'; size?: number }) {
  const reduced = useReducedMotion();
  const color = status === 'match' ? 'var(--ok)' : status === 'drift' ? 'var(--bad)' : 'var(--fg-3)';
  const target = status === 'unknown' ? 0.35 : 1;
  return (
    <svg width={size} height={size} viewBox="0 0 44 44" aria-label={`config ${status}`} role="img">
      <circle cx={22} cy={22} r={18} fill="none" stroke="var(--line)" strokeWidth={4} />
      <motion.circle cx={22} cy={22} r={18} fill="none" stroke={color} strokeWidth={4} strokeLinecap="round" transform="rotate(-90 22 22)"
        initial={reduced ? { pathLength: target } : { pathLength: 0 }} animate={{ pathLength: target }} transition={{ duration: 0.9, ease: 'easeOut' }} />
      {status === 'match' && <path d="M15 22.5l4.5 4.5L29 17.5" fill="none" stroke={color} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

/* ---------- KPI strip: one card, 4 cells separated by hairlines ---------- */
export interface KpiCell { label: string; value: ReactNode; sub?: ReactNode; hint?: ReactNode }
export function KpiStrip({ cells, className }: { cells: KpiCell[]; className?: string }) {
  return (
    <div className={cn('panel grid grid-cols-2 xl:grid-cols-4 divide-x divide-line', className)}>
      {cells.map((c) => (
        <div key={c.label} className="px-5 py-4 min-w-0">
          <div className="flex items-center gap-1 min-w-0"><div className="kicker truncate">{c.label}</div>{c.hint && <InfoHint>{c.hint}</InfoHint>}</div>
          <div className="mt-2 text-3xl font-semibold leading-none tabular-nums tracking-[-0.01em] text-fg">{c.value}</div>
          {c.sub && <div className="mt-2 text-sm text-fg-2 truncate" title={typeof c.sub === 'string' ? c.sub : undefined}>{c.sub}</div>}
        </div>
      ))}
    </div>
  );
}

/* ---------- Legend pills: click-to-hide series legend (aria-pressed buttons) ---------- */
export function LegendPills({ items, hidden, onToggle, className }: { items: Array<{ key: string; label: string; color: string }>; hidden: string[]; onToggle: (key: string) => void; className?: string }) {
  return (
    <div className={cn('flex items-center gap-1.5 flex-wrap', className)}>
      {items.map((it) => {
        const off = hidden.includes(it.key);
        return (
          <button key={it.key} type="button" aria-pressed={!off} onClick={() => onToggle(it.key)} title={off ? `Show ${it.label}` : `Hide ${it.label}`}
            className={cn('inline-flex items-center gap-1.5 h-6 px-2 rounded-full border border-line text-sm font-medium whitespace-nowrap transition-colors hover:border-line-strong', off ? 'text-fg-3 line-through opacity-70' : 'text-fg-2')}>
            <span className="h-2 w-2 rounded-full shrink-0" style={{ background: off ? 'var(--fg-3)' : it.color }} aria-hidden />
            <span className="truncate max-w-[160px]">{it.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Chart | Table view toggle (Seg-style radio pair) ---------- */
export type ViewMode = 'chart' | 'table';
export function ViewToggle({ value, onChange, ariaLabel = 'View' }: { value: ViewMode; onChange: (v: ViewMode) => void; ariaLabel?: string }) {
  const opts: Array<{ id: ViewMode; label: string; icon: LucideIcon }> = [{ id: 'chart', label: 'Chart', icon: BarChart3 }, { id: 'table', label: 'Table', icon: Table2 }];
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex items-center h-7 rounded-ctl bg-panel-2 border border-line p-0.5 text-sm">
      {opts.map((o) => {
        const active = o.id === value;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={active} onClick={() => onChange(o.id)} className={cn('inline-flex items-center gap-1 px-2 h-6 rounded-[6px] font-medium', active ? 'bg-panel text-fg shadow-sm' : 'text-fg-3 hover:text-fg')}>
            <o.icon size={12} aria-hidden />{o.label}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Facet marker: 12px square (checked = accent + white check) ---------- */

/* ---------- Live pill: green chip with a pulsing dot ---------- */
export function LivePill({ className }: { className?: string }) {
  const reduced = useReducedMotion();
  return (
    <span className={cn('chip bg-ok/15 text-ok', className)}>
      <span aria-hidden className="relative inline-grid h-2 w-2 place-items-center">
        {!reduced && <span className="absolute inset-0 rounded-full bg-ok/60 animate-ping" />}
        <span className="absolute inset-0 rounded-full bg-ok" />
      </span>
      Live
    </span>
  );
}

/* ---------- Series table: time × series, compact ---------- */
export function SeriesTable({ data, keys, labelFor, format, timeFmt, className }: {
  data: Array<Record<string, number | string>>; keys: string[]; labelFor?: (key: string) => string; format: (n: number) => string; timeFmt: (t: string) => string; className?: string;
}) {
  return (
    <div className={cn('overflow-auto max-h-[260px] rounded-ctl border border-line', className)}>
      <table className="tbl dense" aria-label="Series table">
        <thead><tr><th>Time</th>{keys.map((k) => <th key={k} className="text-right">{labelFor ? labelFor(k) : k}</th>)}</tr></thead>
        <tbody>
          {data.map((row, i) => (
            <tr key={`${String(row.t)}-${i}`}>
              <td className="font-mono text-fg-2 whitespace-nowrap">{timeFmt(String(row.t))}</td>
              {keys.map((k) => { const v = row[k]; return <td key={k} className="text-right tabular-nums text-fg">{typeof v === 'number' ? format(v) : v == null ? '—' : String(v)}</td>; })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ---------- Top people bars: ranked horizontal bars (spend / usage) ---------- */
export interface TopPersonRow { sub: string | null; email: string | null; name?: string | null; amount: number; utilization?: number | null }
export function TopPeopleBars({ rows, max = 10, format, allHref, className }: { rows: TopPersonRow[]; max?: number; format: (n: number) => string; allHref: string; className?: string }) {
  const top = rows.slice(0, max);
  const maxAmount = Math.max(1e-9, ...top.map((r) => r.amount));
  return (
    <div className={cn('min-w-0', className)}>
      <ol className="divide-y divide-line">
        {top.map((r, i) => {
          const who = r.email || r.name || r.sub || '?';
          const primary = r.name || r.email || (r.sub ? r.sub.slice(0, 8) + '…' : '—');
          const secondary = r.name ? r.email : r.email ? null : r.sub;
          const u = r.utilization;
          const fill = u != null && u >= 1 ? 'bg-bad' : u != null && u >= 0.75 ? 'bg-warn' : 'bg-accent';
          const nameEl = <span className="block text-sm font-medium text-fg truncate">{primary}</span>;
          return (
            <li key={r.sub ?? r.email ?? i} className="grid grid-cols-[20px_28px_minmax(120px,1fr)_minmax(80px,2fr)_72px] items-center gap-3 h-10">
              <span className="text-xs text-fg-3 tabular-nums text-right">{i + 1}</span>
              <Avatar name={who} size={24} />
              <span className="min-w-0 leading-tight">
                {r.sub ? <Link to={`/access/people/${encodeURIComponent(r.sub)}`} className="block min-w-0 hover:text-accent">{nameEl}</Link> : nameEl}
                {secondary && <span className="block text-xs text-fg-3 truncate">{secondary}</span>}
              </span>
              <span className="h-2 rounded-full bg-panel-2 overflow-hidden" aria-hidden><span className={cn('block h-full rounded-full', fill)} style={{ width: `${Math.max(0, Math.min(100, (100 * r.amount) / maxAmount))}%` }} /></span>
              <span className="text-right text-sm font-semibold tabular-nums font-sans text-fg">{format(r.amount)}</span>
            </li>
          );
        })}
      </ol>
      <div className="pt-2 text-right"><Link to={allHref} className="text-accent text-sm hover:underline">All people →</Link></div>
    </div>
  );
}

/* ---------- Unavailable state ---------- */
/** Amber "data unavailable" panel that explains why (reason code + message + hint). */
export function Unavailable({ title, message, hint, reason, action }: { title: string; message?: ReactNode; hint?: ReactNode; reason?: string; action?: ReactNode }) {
  return (
    <div className="rounded-card border border-line border-l-[3px] border-l-warn bg-panel px-4 py-3">
      <div className="flex items-center gap-2">
        <AlertTriangle size={14} className="text-warn shrink-0" aria-hidden />
        <div className="text-sm font-medium text-fg">{title}</div>
        {reason && <Badge sev="warn" mono>{reason}</Badge>}
      </div>
      {message && <div className="mt-1.5 text-sm text-fg-2">{message}</div>}
      {hint && <div className="mt-1 text-xs text-fg-3">{hint}</div>}
      {action && <div className="mt-2 text-sm">{action}</div>}
    </div>
  );
}
