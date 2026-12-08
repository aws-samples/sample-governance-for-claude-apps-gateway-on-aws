import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AnimatePresence, motion } from 'framer-motion';
import { Bar, BarChart, ReferenceArea, ResponsiveContainer, Tooltip, XAxis } from 'recharts';
import { ArrowDown, Download, PanelLeftClose, Pause, Play, Search, SlidersHorizontal, X } from 'lucide-react';
import { useApi, useLogFacets, useLogHistogram, type ConfigResp, type Facet, type LogFacetsResp, type LogFilterParams } from '@/lib/api';
import { Empty, Sheet, Skeleton, cn } from '@/components/ui';
import { Fill } from '@/components/layout';
import { EventSheet, levelOf, type Ev } from '@/components/EventList';
import { C, tsLabel } from '@/components/charts';
import { rangeHours, useRange, type Range } from '@/lib/range';
import { Page } from '@/components/page';
import { errorText, stillRunning, timedOut } from '@/components/feedback';
import { EdgeLog } from './EdgeLog';
import { toCsv } from '@shared/csv';
import { useIsAdmin } from '@/lib/access';

/* ---------- helpers ---------- */

function logsCsv(rows: Ev[]) {
  const cols = ['ts', 'evt', 'email', 'sub', 'client_ip', 'path', 'model', 'upstream', 'status', 'ms', 'reason', 'result', 'request_id'] as const;
  return toCsv(['level', ...cols], rows.map((r) => [levelOf(r), ...cols.map((c) => r[c])]));
}
/** Insights "YYYY-MM-DD HH:MM:SS.mmm" (UTC) → epoch ms. */
const tsMs = (t: string) => new Date(t.includes('T') ? t : t.replace(' ', 'T') + 'Z').getTime();
const isoOf = (ms: number) => new Date(ms).toISOString();
const binMs = (bin: string) => { const m = /^(\d+)([smh])$/.exec(bin); return m ? Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h'] : 300_000; };
const fmtWindow = (iso: string) => iso.replace('T', ' ').slice(0, 19);
const RANGE_TEXT: Record<Range, string> = { '1h': 'last hour', '6h': 'last 6 hours', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' };
/** Status colour on the dark surface: 2xx/3xx green, 4xx amber, 5xx red, none muted. */
const statusTone = (st?: number) => (st == null ? 'text-white/40' : st >= 500 ? 'text-[#FF8A80]' : st >= 400 ? 'text-[#F5B840]' : 'text-[#7EE2A8]');
const secs = (ms?: number) => (ms == null ? '' : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

/** One line per event, from fields the audit line actually carries (it has no token counts). */
function logMessage(e: Ev): string {
  switch (e.evt) {
    case 'inference': {
      const what = e.path === '/v1/messages/count_tokens' ? `count_tokens ${e.model ?? ''}`.trim() : e.model ?? '(no model)';
      return `${what}${e.upstream ? ` via ${e.upstream}` : ''}${e.ms != null ? ` in ${secs(e.ms)}` : ''}`;
    }
    case 'desktop_bootstrap.serve': return `Desktop config from policy #${e.policy_index ?? 0}`;
    case 'desktop_bootstrap.denied': return `Desktop config refused: ${e.reason ?? 'unknown reason'}`;
    case 'managed.serve': return `policy #${e.policy_index ?? 0} to Claude Code${e.status === 304 ? ' (not modified)' : ''}`;
    case 'session.mint': return `session issued${e.ttl_hours ? `, ${e.ttl_hours}h` : ''}`;
    case 'session.refresh': return `session renewed by refresh token${e.ttl_hours ? `, ${e.ttl_hours}h` : ''}`;
    case 'auth.denied': return `${e.reason ?? 'denied'}${e.path ? ` on ${e.path}` : ''}`;
    case 'access.denied': return `client IP ${e.client_ip ?? ''} outside the allow list`.replace('  ', ' ');
    case 'config.load': return `gateway.yaml loaded, sha256 ${String(e.sha256 ?? '').slice(0, 12)}…`;
    case 'spend.blocked': return `blocked by a spend cap${e.model ? ` (${e.model})` : ''}`;
    default: return [e.result, e.reason, e.path].filter(Boolean).join(' · ');
  }
}


/* ---------- search: free text plus key:value tokens ---------- */

const TOKENS = { level: 'level', status: 'status', user: 'user', rid: 'request_id', model: 'model', evt: 'evt', ip: 'ip' } as const;
type Filters = Record<'evt' | 'user' | 'ip' | 'status' | 'model' | 'q' | 'request_id' | 'from' | 'to' | 'level' | 'failover', string>;
/** "level:warn status:429 user:a@b timeout" → { level: 'warn', status: '429', user: 'a@b', q: 'timeout' }. */
export function parseSearch(text: string): Partial<Filters> {
  const out: Partial<Filters> = {}; const free: string[] = [];
  for (const tok of text.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(\w+):(.+)$/.exec(tok);
    const key = m ? TOKENS[m[1].toLowerCase() as keyof typeof TOKENS] : undefined;
    if (key) out[key] = m![2]; else free.push(tok);
  }
  // A bare email or sub searches by person, as before.
  if (free.length === 1 && !out.user && (free[0].includes('@') || /^[0-9a-f-]{36}$/.test(free[0]))) out.user = free[0];
  else if (free.length) out.q = free.join(' ');
  return out;
}
const toSearch = (f: Filters) => [
  f.level && `level:${f.level}`, f.status && `status:${f.status}`, f.user && `user:${f.user}`, f.request_id && `rid:${f.request_id}`,
  f.model && `model:${f.model}`, f.evt && `evt:${f.evt}`, f.ip && `ip:${f.ip}`, f.q,
].filter(Boolean).join(' ');

/* ---------- histogram: info and warn stacked, drag to zoom ---------- */

function Histogram({ series, bin, from, to, onSelect }: { series: Array<{ t: string; n: number; warn?: number }>; bin: string; from: number; to: number; onSelect: (from: string, to: string) => void }) {
  const [drag, setDrag] = useState<{ a: string; b: string } | null>(null);
  const width = binMs(bin);
  // Insights only returns non-empty bins. Lay out every bin of the selected window, so quiet hours show as
  // gaps in the right place, then merge to at most ~48 bars as in the design (the drag window widens to match).
  const all = useMemo(() => {
    const by = new Map(series.map((p) => [Math.floor(tsMs(p.t) / width) * width, p]));
    const out: Array<{ ms: number; n: number; warn: number }> = [];
    const start = Math.floor(from / width) * width;
    if (!Number.isFinite(start) || (to - start) / width > 5000) return series.map((p) => ({ ms: tsMs(p.t), n: p.n, warn: p.warn ?? 0 }));
    for (let ms = start; ms <= to; ms += width) { const p = by.get(ms); out.push({ ms, n: p?.n ?? 0, warn: p?.warn ?? 0 }); }
    return out;
  }, [series, width, from, to]);
  const factor = Math.max(1, Math.ceil(all.length / 48));
  const rows = useMemo(() => {
    const out: Array<{ t: string; info: number; warn: number }> = [];
    for (let i = 0; i < all.length; i += factor) {
      const chunk = all.slice(i, i + factor);
      const n = chunk.reduce((a, p) => a + p.n, 0), w = chunk.reduce((a, p) => a + p.warn, 0);
      out.push({ t: isoOf(chunk[0].ms), warn: w, info: Math.max(0, n - w) });
    }
    return out;
  }, [all, factor]);
  // Show the date on the axis when the window crosses a UTC midnight.
  const multiDay = rows.length > 1 && rows[0].t.slice(0, 10) !== rows[rows.length - 1].t.slice(0, 10);
  const tick = (t: string) => (multiDay ? `${t.slice(5, 10)} ${t.slice(11, 16)}` : tsLabel(t));
  const finish = () => {
    if (drag && drag.a !== drag.b) {
      const lo = Math.min(tsMs(drag.a), tsMs(drag.b)), hi = Math.max(tsMs(drag.a), tsMs(drag.b));
      onSelect(isoOf(lo), isoOf(hi + width * factor));
    }
    setDrag(null);
  };
  const label = (e: { activeLabel?: unknown }) => (typeof e?.activeLabel === 'string' ? e.activeLabel : null);
  return (
    <div className="h-[92px] select-none cursor-crosshair" aria-label="Events over time; drag across to zoom into a time range" role="img">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 4, right: 0, left: 0, bottom: 0 }} barCategoryGap="12%"
          onMouseDown={(e) => { const l = label(e); if (l) setDrag({ a: l, b: l }); }}
          onMouseMove={(e) => { const l = label(e); if (drag && l) setDrag({ a: drag.a, b: l }); }}
          onMouseUp={finish} onMouseLeave={() => setDrag(null)}>
          <defs>
            <linearGradient id="logs-info" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={C.accent} stopOpacity={0.75} /><stop offset="100%" stopColor={C.accent} stopOpacity={0.35} /></linearGradient>
          </defs>
          <XAxis dataKey="t" tickFormatter={tick} tick={{ fontSize: 12, fill: C.fg3 }} tickLine={false} axisLine={false} height={22} minTickGap={multiDay ? 88 : 56} interval="preserveStartEnd" />
          <Tooltip cursor={{ fill: 'color-mix(in srgb, var(--accent) 10%, transparent)' }} isAnimationActive={false} labelFormatter={(t) => `${String(t).slice(0, 16).replace('T', ' ')} UTC`}
            formatter={(v, name) => [String(v), name === 'warn' ? 'warn' : 'info']} contentStyle={{ fontSize: 12, padding: '4px 8px', background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 6 }} />
          <Bar dataKey="info" stackId="h" fill="url(#logs-info)" isAnimationActive={false} />
          <Bar dataKey="warn" stackId="h" fill={C.warn} isAnimationActive={false} radius={[1, 1, 0, 0]} />
          {drag && <ReferenceArea x1={drag.a} x2={drag.b} fill={C.accent} fillOpacity={0.2} strokeOpacity={0} />}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/* ---------- filters rail ---------- */

const LEVEL_SWATCH: Record<string, string> = { info: 'var(--chart-accent)', warn: 'var(--chart-warn)' };
function FacetGroup({ title, items, active, onClick, swatch, tip }: { title: string; items: Facet[] | undefined; active: (v: string) => boolean; onClick: (v: string) => void; swatch?: (v: string) => string; tip?: string }) {
  if (!items?.length) return null;
  return (
    <fieldset className="mt-4 min-w-0 first:mt-0">
      <legend className="mb-1.5 text-sm font-medium text-fg-2" title={tip}>{title}</legend>
      <ul className="space-y-0.5">
        {items.map((it) => {
          const on = active(it.v);
          return (
            <li key={it.v}>
              <label className={cn('flex h-7 cursor-pointer items-center gap-2 rounded-[6px] px-1 text-sm', on ? 'bg-accent-soft' : 'hover:bg-panel-2')} title={it.v}>
                <input type="checkbox" checked={on} onChange={() => onClick(it.v)} className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]" />
                {swatch && <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: swatch(it.v) }} aria-hidden />}
                <span className="min-w-0 flex-1 truncate font-mono text-fg">{it.v}</span>
                <span className="shrink-0 tabular-nums text-fg-3">{it.n.toLocaleString()}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

function FiltersRail({ data, loading, error, f, activeEvts, toggle, title = true, onCollapse }: { data: LogFacetsResp | undefined; loading: boolean; error: boolean; f: Filters; activeEvts: string[]; toggle: (key: keyof Filters, v: string) => void; title?: boolean; onCollapse?: () => void }) {
  return (
    <div className={title ? 'px-4 py-4' : ''}>
      {title && (
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-fg">Filters</h2>
          {onCollapse && <button type="button" onClick={onCollapse} title="Hide filters to give log lines more room" aria-label="Hide filters" className="grid h-7 w-7 place-items-center rounded-ctl text-fg-3 hover:bg-panel-2 hover:text-fg"><PanelLeftClose size={15} /></button>}
        </div>
      )}
      {error ? <p className="text-xs text-fg-3">Filters unavailable.</p>
        : !data && loading ? <div className="space-y-2">{Array.from({ length: 10 }).map((_, i) => <Skeleton key={i} h={14} w={`${60 + ((i * 17) % 35)}%`} />)}</div>
        : !data ? null : (
          <>
            <FacetGroup title="Level" items={data.level} active={(v) => f.level === v} onClick={(v) => toggle('level', v)} swatch={(v) => LEVEL_SWATCH[v]}
              tip="Derived: warn = a refusal (denied or blocked) or a response ≥ 400 other than count_tokens. Audit lines carry no level." />
            <FacetGroup title="Event" items={data.evt} active={(v) => activeEvts.includes(v)} onClick={(v) => toggle('evt', v)} />
            <FacetGroup title="Status" items={data.status} active={(v) => f.status === v} onClick={(v) => toggle('status', v)} />
            <FacetGroup title="Model" items={data.model} active={(v) => f.model === v} onClick={(v) => toggle('model', v)} />
            <FacetGroup title="Client IP" items={data.ip} active={(v) => f.ip === v} onClick={(v) => toggle('ip', v)} tip="Top 10 by events. The only identity on requests without a session (auth.denied, access.denied)." />
            <FacetGroup title="Upstream" items={data.upstream} active={(v) => f.q === v} onClick={(v) => toggle('q', v)} tip="Applies as a text search for the upstream name." />
            {!data.evt.length && <p className="text-xs text-fg-3">Nothing matches the current filters.</p>}
          </>
        )}
    </div>
  );
}

/**
 * An email in a narrow column: the part before @ stays in view and the domain (usually the
 * same for everyone) is cut first. Cutting the end hid what tells people apart ("ruby.ueda.3…" for .306 and .198).
 */
export function LogEmail({ email }: { email: string }) {
  const at = email.lastIndexOf('@');
  if (at <= 0) return <span className="block truncate">{email}</span>;
  return (
    <span className="flex min-w-0">
      <span className="min-w-0 shrink-0 max-w-full truncate">{email.slice(0, at)}</span>
      <span className="min-w-0 truncate text-white/40">{email.slice(at)}</span>
    </span>
  );
}

/* ---------- page ---------- */

const ROW = 26;
// Event and Person take a share of the width, so Message keeps most of it at 1024 px as in the design.
// Client IP gets its own column from 1280 px; below that, Person shows the IP when there's no session.
// Person 30 px wider from 1280 px (an address's part before @ of 19 characters fits whole),
// taken from Client IP, which needs room for an IPv4 address only.
const COLS = 'grid-cols-[124px_52px_48px_minmax(0,1fr)] sm:grid-cols-[128px_52px_minmax(110px,20%)_48px_minmax(0,1fr)] lg:grid-cols-[128px_52px_minmax(110px,15%)_minmax(140px,16%)_48px_minmax(0,1fr)] xl:grid-cols-[128px_52px_minmax(110px,13%)_minmax(180px,17%)_120px_48px_minmax(0,1fr)]';

/**
 * Logs has two sources of the same traffic: the gateway's audit events (who signed in, which model, which
 * policy) and the edge requests the WAF saw in front of it (who, from where, with which tool, and what the
 * WAF did). One switch, in the page actions, picks the source; filters don't carry across.
 */
export function Logs() {
  const [sp, setSp] = useSearchParams();
  const source = sp.get('source') === 'edge' ? 'edge' : 'gateway';
  const pick = (s: 'gateway' | 'edge') => {
    if (s === source) return;
    const n = new URLSearchParams(sp.get('range') ? { range: sp.get('range')! } : {});
    // Carry the client IP across: it's the one field both sources share.
    if (sp.get('ip')) n.set('ip', sp.get('ip')!);
    if (s === 'edge') n.set('source', 'edge');
    setSp(n, { replace: false });
  };
  const sw = (
    <div role="radiogroup" aria-label="Log source" className="inline-flex h-9 items-center rounded-ctl border border-line bg-panel-2/60 p-0.5">
      {([['gateway', 'Gateway events', 'Audit events from the gateway: sign-ins, models, policies, refusals'], ['edge', 'Edge requests', 'Every request the WAF saw: client IP, country, tool (user agent), and what the WAF did']] as const).map(([id, label, title]) => (
        <button key={id} type="button" role="radio" aria-checked={source === id} title={title} onClick={() => pick(id)}
          className={cn('h-8 rounded-[5px] px-3 text-sm', source === id ? 'bg-panel font-medium text-fg shadow-card ring-1 ring-line' : 'text-fg-2 hover:text-fg')}>{label}</button>
      ))}
    </div>
  );
  return source === 'edge' ? <EdgeLog sourceSwitch={sw} /> : <GatewayLog sourceSwitch={sw} />;
}

function GatewayLog({ sourceSwitch }: { sourceSwitch: ReactNode }) {
  const [sp, setSp] = useSearchParams();
  const { range } = useRange();
  const f: Filters = { evt: sp.get('evt') ?? '', user: sp.get('user') ?? '', ip: sp.get('ip') ?? '', status: sp.get('status') ?? '', model: sp.get('model') ?? '', q: sp.get('q') ?? '', request_id: sp.get('request_id') ?? '', from: sp.get('from') ?? '', to: sp.get('to') ?? '', level: sp.get('level') ?? '', failover: sp.get('failover') ?? '' };
  const [draft, setDraft] = useState(toSearch(f));
  const [live, setLive] = useState(false);
  const [drawer, setDrawer] = useState(false);
  // Wide screens: the Filters panel can be collapsed to give log lines the full width. Remembered per browser.
  const [railOpen, setRailOpen] = useState(() => localStorage.getItem('console.logs.filters') !== 'closed');
  useEffect(() => { localStorage.setItem('console.logs.filters', railOpen ? 'open' : 'closed'); }, [railOpen]);
  const [sel, setSel] = useState<Ev | null>(null);
  const set = (patch: Partial<Filters>) => { const n = new URLSearchParams(sp); for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k); setSp(n, { replace: true }); };
  // Keep the search box in step with the URL (facet clicks, chips, back/forward).
  const searchKey = toSearch(f);
  useEffect(() => { setDraft(searchKey); }, [searchKey]);

  // Who did what is for the admin: a viewer's lines come without the person, and a search by
  // person isn't sent (the API refuses it); the page says so instead.
  const admin = useIsAdmin();
  const personHidden = !admin && !!f.user;
  const filterParams = useMemo<LogFilterParams>(() => ({
    evt: f.evt ? f.evt.split(',') : undefined, user: (admin && f.user) || undefined, ip: f.ip || undefined, status: f.status || undefined, model: f.model || undefined,
    q: f.request_id || f.q || undefined, from: f.from || undefined, to: f.to || undefined, level: f.level || undefined, failover: f.failover || undefined,
  }), [admin, f.evt, f.user, f.ip, f.status, f.model, f.q, f.request_id, f.from, f.to, f.level, f.failover]);

  const q = useApi<{ total: number; truncated: boolean; events: Ev[] }>('/logs/query', { ...filterParams, limit: 2000 }, { refetchInterval: false, enabled: !live });
  const facets = useLogFacets(filterParams, !live);
  const hist = useLogHistogram(filterParams, !live);
  const tail = useApi<Ev[]>('/logs/recent', { minutes: 15, limit: 200 }, { ranged: false, enabled: live, refetchInterval: live ? 5000 : false });
  const cfg = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: false });
  const singleUpstream = (cfg.data?.upstreams.length ?? 0) <= 1;

  // Oldest first, newest at the bottom, like a terminal tail.
  const events = useMemo(() => {
    const base = live ? (tail.data ?? []) : (q.data?.events ?? []);
    const evts = f.evt ? f.evt.split(',') : [];
    const shown = !live ? base : base.filter((e) => (!evts.length || evts.includes(e.evt)) && (!f.level || levelOf(e) === f.level)
      && (!f.status || (f.status === 'error' ? (e.status ?? 0) >= 400 : f.status === 'ok' ? (e.status ?? 0) < 400 : String(e.status) === f.status))
      && (personHidden || !f.user || (e.email ?? '').includes(f.user) || e.sub === f.user) && (!f.model || e.model === f.model));
    return [...shown].sort((a, b) => tsMs(a.ts) - tsMs(b.ts));
  }, [live, tail.data, q.data, f.evt, f.status, f.user, f.level, f.model, personHidden]);

  const parentRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: events.length, getScrollElement: () => parentRef.current, estimateSize: () => ROW, overscan: 16 });
  const [follow, setFollow] = useState(true);
  // Follow the newest line while the view sits at the bottom; scrolling up stops following.
  useEffect(() => { if (follow && events.length) v.scrollToIndex(events.length - 1, { align: 'end' }); }, [events.length, follow]); // eslint-disable-line react-hooks/exhaustive-deps
  const onScroll = () => { const el = parentRef.current; if (el) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < ROW * 1.5); };
  const seen = useRef(new Set<string>());
  useEffect(() => { if (!live) seen.current.clear(); }, [live]);

  const activeEvts = f.evt ? f.evt.split(',') : [];
  const toggle = (key: keyof Filters, val: string) => {
    if (key === 'evt') set({ evt: (activeEvts.includes(val) ? activeEvts.filter((x) => x !== val) : [...activeEvts, val]).join(',') });
    else set({ [key]: f[key] === val ? '' : val });
  };
  const hasWindow = !!(f.from || f.to);
  const windowTo = f.to ? Date.parse(f.to) : Date.now();
  const windowFrom = f.from ? Date.parse(f.from) : windowTo - rangeHours(range) * 3_600_000;
  const anyFilter = Object.entries(f).some(([k, val]) => val && k !== 'from' && k !== 'to');
  const total = (facets.data?.level ?? []).reduce((a, x) => a + x.n, 0);
  const warnings = live ? events.filter((e) => levelOf(e) === 'warn').length : facets.data?.level?.find((x) => x.v === 'warn')?.n ?? 0;

  // Quick filters (design order). Each toggles its own params.
  const quick: Array<{ label: string; on: boolean; apply: Partial<Filters>; title: string; disabled?: boolean }> = [
    { label: 'Errors', on: f.status === 'error', apply: { status: 'error' }, title: 'Responses with status 400 or higher' },
    { label: 'Throttled or limited', on: f.status === '429', apply: { status: '429' }, title: 'Status 429: an upstream rate limit or a spend cap' },
    { label: 'Sign-in denied', on: f.evt === 'auth.denied', apply: { evt: 'auth.denied' }, title: 'auth.denied: missing or invalid gateway session' },
    // Only with more than one upstream: with one, failover can't happen, so there's nothing to filter for.
    ...(singleUpstream && f.failover !== '1' ? [] : [{ label: 'Failovers', on: f.failover === '1', apply: { failover: '1' } as Partial<Filters>, title: 'Successful model requests served by an upstream other than the primary' }]),
    { label: 'Model not allowed', on: f.evt === 'inference' && f.status === '400', apply: { evt: 'inference', status: '400' }, title: 'Gateway 400 on a model request, usually a model outside the policy\'s list' },
  ];
  const quickToggle = (x: (typeof quick)[number]) => set(Object.fromEntries(Object.keys(x.apply).map((k) => [k, x.on ? '' : x.apply[k as keyof Filters]!])));

  const actions = (<>
    {sourceSwitch}
    <button type="button" onClick={() => { const b = new Blob([logsCsv(events)], { type: 'text/csv' }); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `gateway-audit-${new Date().toISOString().slice(0, 19)}.csv`; a.click(); }}
      disabled={!events.length} className="inline-flex h-9 items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 text-sm font-medium text-fg hover:bg-panel-2 disabled:opacity-50">
      <Download size={14} aria-hidden /> Export {events.length.toLocaleString()}
    </button>
    <button type="button" aria-pressed={live} onClick={() => { setLive((l) => !l); setFollow(true); }}
      className={cn('inline-flex h-9 items-center gap-1.5 rounded-ctl px-3 text-sm font-medium', live ? 'border border-ok/40 bg-ok/10 text-ok' : 'bg-brand text-brand-fg hover:opacity-90')}>
      {live ? <><span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-ok opacity-60" /><span className="relative inline-flex h-2 w-2 rounded-full bg-ok" /></span>Live · 5s <Pause size={13} aria-hidden /></> : <><Play size={13} fill="currentColor" aria-hidden /> Live tail</>}
    </button>
  </>);

  const rail = <FiltersRail data={facets.data} loading={facets.isLoading} error={!!facets.error} f={f} activeEvts={activeEvts} toggle={toggle} onCollapse={() => setRailOpen(false)} />;
  const activeCount = [f.level, f.status, f.model, f.ip, f.q, f.user, f.request_id, f.failover].filter(Boolean).length + activeEvts.length;
  const errMsg = q.error ? String((q.error as { body?: { message?: string } } & Error)?.body?.message ?? (q.error as Error)?.message ?? 'Logs Insights did not answer') : '';

  return (
    <Page actions={actions} lede="">
      {/* Fills the viewport on wide screens; below 1024 px it keeps a fixed height for the virtual list. */}
      <Fill min={480}>
        <section aria-label="Gateway log" className="panel flex min-w-0 overflow-hidden max-lg:h-[calc(100vh-260px)] max-lg:min-h-[520px] lg:min-h-0 lg:flex-1">
          {railOpen && <aside aria-label="Filters" className="hidden w-[220px] shrink-0 overflow-y-auto border-r border-line lg:block">{rail}</aside>}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* search + quick filters */}
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
              <button type="button" onClick={() => (window.matchMedia?.('(min-width: 1024px)').matches ? setRailOpen(true) : setDrawer(true))} aria-label={railOpen ? 'Open filters' : 'Show filters panel'}
                className={cn('inline-flex h-9 items-center gap-1.5 rounded-ctl border border-line bg-panel px-2.5 text-sm text-fg hover:bg-panel-2', railOpen && 'lg:hidden')}>
                <SlidersHorizontal size={14} aria-hidden /> Filters{activeCount > 0 && <span className="rounded-full bg-accent-soft px-1.5 text-xs font-semibold tabular-nums text-accent">{activeCount}</span>}
              </button>
              <form role="search" className="flex h-9 min-w-[220px] flex-1 items-center gap-2 rounded-ctl border border-line bg-panel px-3 focus-within:border-accent" onSubmit={(e) => { e.preventDefault(); const p = parseSearch(draft); set({ level: '', status: '', user: '', request_id: '', model: '', evt: '', ip: '', q: '', ...p }); }}>
                <Search size={14} className="shrink-0 text-fg-3" aria-hidden />
                <input value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Search the log" placeholder="Search text, or level:warn status:429 user:email rid:req_…" className="min-w-0 flex-1 bg-transparent font-mono text-sm outline-none placeholder:text-fg-3" />
                {draft && <button type="button" aria-label="Clear search" onClick={() => { setDraft(''); set({ level: '', status: '', user: '', request_id: '', model: '', evt: '', ip: '', q: '', failover: '' }); }} className="text-fg-3 hover:text-fg"><X size={13} /></button>}
              </form>
              {personHidden && <p role="status" className="basis-full text-xs text-fg-2">Searching by person is for the admin only. These are everyone&apos;s events, without who sent them.</p>}
              <div role="group" aria-label="Quick filters" className="flex flex-wrap items-center gap-1.5">
                {quick.map((x) => (
                  <button key={x.label} type="button" aria-pressed={x.on} disabled={x.disabled} title={x.title} onClick={() => quickToggle(x)}
                    className={cn('h-7 whitespace-nowrap rounded-ctl px-2 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45', x.on ? 'bg-accent-soft text-accent ring-1 ring-accent/30' : 'bg-panel-2 text-fg-2 hover:text-fg')}>{x.label}</button>
                ))}
              </div>
            </div>

            {/* histogram */}
            {!live && (
              <div className="shrink-0 border-b border-line px-3 pt-2">
                <div className="flex items-center justify-between gap-3 text-xs text-fg-3">
                  <span>Drag across the chart to zoom into a time range</span>
                  <span className="ml-auto hidden sm:inline">{hasWindow ? 'custom window' : RANGE_TEXT[range]} · <span className="font-mono" title="CloudWatch log group">/claude-gateway/gateway</span></span>
                  {hasWindow && <span className="inline-flex items-center gap-1 rounded-ctl bg-accent-soft px-2 py-0.5 text-accent">window {f.from ? fmtWindow(f.from) : '…'} – {f.to ? fmtWindow(f.to) : '…'} UTC<button type="button" onClick={() => set({ from: '', to: '' })} aria-label="Clear time window"><X size={11} /></button></span>}
                </div>
                {hist.data ? (hist.data.series.length ? <Histogram series={hist.data.series} bin={hist.data.bin} from={windowFrom} to={windowTo} onSelect={(from, to) => set({ from, to })} /> : <div className="grid h-[92px] place-items-center text-xs text-fg-3">No events in this window</div>)
                  : hist.error ? <div className="grid h-[92px] place-items-center text-xs text-fg-3">Chart unavailable</div> : <div className="grid h-[92px] place-items-center"><Skeleton h={44} w="98%" /></div>}
              </div>
            )}

            {/* counts line */}
            <div className="flex shrink-0 items-center justify-between gap-3 px-3 py-2 text-sm">
              <span className="text-fg-2">
                {live ? <><span className="font-semibold text-fg tabular-nums">{events.length}</span> lines · last 15 min</>
                  : q.data ? <><span className="font-semibold text-fg tabular-nums">{events.length.toLocaleString()}</span> of {(total || q.data.total).toLocaleString()} lines{q.data.truncated && <span className="text-fg-3"> · first 2,000 loaded, narrow the range or filters</span>}</>
                  // after a failure it used to keep saying "Querying…" next to "Results unavailable"
                  : q.error ? (stillRunning(q.error) ? 'Still running after several minutes' : timedOut(q.error) ? 'Query timed out' : 'Query failed')
                  // a 30-day query still running between asks: "Still reading 30 days of audit logs (started 34 s ago)…"
                  : stillRunning(q.failureReason) ? errorText(q.failureReason)
                  : 'Querying CloudWatch Logs Insights…'}
                {/* the count comes from the facets query: none when it failed (not a confident 0) */}
                {(live || facets.data) && <span className="ml-4 tabular-nums">{warnings.toLocaleString()} warning{warnings === 1 ? '' : 's'}</span>}
                {anyFilter && <button type="button" className="ml-4 text-accent" onClick={() => setSp(new URLSearchParams(sp.get('range') ? { range: sp.get('range')! } : {}), { replace: true })}>Clear filters</button>}
              </span>
              {follow ? <span className="text-xs text-fg-3">Following newest</span>
                : <button type="button" className="inline-flex items-center gap-1 text-xs text-accent" onClick={() => setFollow(true)}><ArrowDown size={12} aria-hidden /> Jump to newest</button>}
            </div>

            {/* results: the dark surface */}
            <div className="hero-surface flex min-h-0 flex-1 flex-col" style={{ background: 'var(--hero-from)', boxShadow: 'none' }}>
              {q.error && !live ? <div className="p-4"><Empty title="Results unavailable" detail={errMsg} /></div> : (
                <div ref={parentRef} onScroll={onScroll} tabIndex={0} role="region" aria-label="Log lines, oldest first" className="min-h-0 flex-1 overflow-auto font-mono text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40">
                  <div>
                    <div aria-hidden className={cn('sticky top-0 z-10 grid border-b border-white/10 bg-[var(--hero-from)] font-sans text-xs text-white/60', COLS)}>
                      {['Time UTC', 'Level', 'Event', 'Person', 'Client IP', 'Status', 'Message'].map((h, k) => <div key={h} className={cn('px-2.5 py-2', k === 2 && 'hidden sm:block', k === 3 && 'hidden lg:block', k === 4 && 'hidden xl:block')}>{h}</div>)}
                    </div>
                    {!live && !q.data ? <div className="space-y-2 p-4">{Array.from({ length: 12 }).map((_, i) => <Skeleton key={i} h={16} />)}</div>
                      : events.length === 0 ? <div className="p-6"><Empty title="No events match" detail="Widen the time range or clear filters." /></div> : (
                        <div style={{ height: v.getTotalSize(), position: 'relative' }}>
                          <AnimatePresence initial={false}>
                            {v.getVirtualItems().map((vi) => {
                              const e = events[vi.index];
                              const key = (e.request_id ?? '') + e.ts + e.evt;
                              const fresh = live && !seen.current.has(key);
                              if (live) seen.current.add(key);
                              const lvl = levelOf(e);
                              return (
                                <motion.div key={key} initial={fresh ? { opacity: 0, backgroundColor: 'color-mix(in srgb, var(--accent) 25%, transparent)' } : false} animate={{ opacity: 1, backgroundColor: 'transparent' }} transition={{ duration: 0.6 }}
                                  style={{ position: 'absolute', top: vi.start, left: 0, right: 0, height: vi.size }}>
                                  <button type="button" onClick={() => setSel(e)} aria-label={`${e.ts} ${lvl} ${e.evt}${e.email ? ` ${e.email}` : ''}${e.client_ip ? ` from ${e.client_ip}` : ''}${e.status != null ? ` status ${e.status}` : ''}: ${logMessage(e)}`}
                                    className={cn('grid h-full w-full items-center text-left hover:bg-white/[.06] focus-visible:bg-white/10 focus-visible:outline-none', COLS, sel === e && 'bg-white/10')}>
                                    <span className="truncate px-2.5 text-white/60" title={e.ts}>{e.ts.slice(5, 10)} {e.ts.slice(11, 19)}</span>
                                    <span className={cn('px-2.5 text-[11.5px] font-bold tracking-wide', lvl === 'warn' ? 'text-[#F5B840]' : 'text-[#8EA8FF]')}>{lvl.toUpperCase()}</span>
                                    <span className="hidden truncate px-2.5 text-white/90 sm:block">{e.evt}</span>
                                    <span className="hidden min-w-0 px-2.5 text-white/70 lg:block" title={e.email ?? e.client_ip}>{e.email ? <LogEmail email={e.email} /> : <span className="block truncate">{e.client_ip ? <><span className="xl:hidden">{e.client_ip}</span><span className="hidden xl:inline">—</span></> : '—'}</span>}</span>
                                    <span className="hidden truncate px-2.5 text-white/70 xl:block" title={e.client_ip}>{e.client_ip ?? '—'}</span>
                                    <span className={cn('px-2.5 tabular-nums', statusTone(e.status))}>{e.status ?? '—'}</span>
                                    <span className="truncate px-2.5 text-white/90" title={logMessage(e)}>{logMessage(e)}</span>
                                  </button>
                                </motion.div>
                              );
                            })}
                          </AnimatePresence>
                        </div>
                      )}
                  </div>
                </div>
              )}
            </div>
          </div>
          <EventSheet ev={sel} onClose={() => setSel(null)} />
        </section>
      </Fill>
      <Sheet open={drawer} onClose={() => setDrawer(false)} title="Filters" width={320}><FiltersRail data={facets.data} loading={facets.isLoading} error={!!facets.error} f={f} activeEvts={activeEvts} toggle={toggle} title={false} /></Sheet>
    </Page>
  );
}
