// Logs → Edge requests: every request that reached the gateway's load balancer, from the WAF log. Answers
// who (client IP, network owner in the detail sheet), from where (country) and with which tool (user agent),
// and what the WAF did with it. Same layout as Gateway events: filters rail, search + quick filters, chart,
// counts, dark list; rows open a detail sheet with the full request and "Who is this IP".
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis } from 'recharts';
import { Download, PanelLeftClose, Search, SlidersHorizontal, X } from 'lucide-react';
import { Empty, KV, Mono, Sheet, Skeleton, cn } from '@/components/ui';
import { Fill } from '@/components/layout';
import { Page } from '@/components/page';
import { timedOut } from '@/components/feedback';
import { C, tsLabel } from '@/components/charts';
import { IpIntel } from '@/components/IpIntel';
import { ACTION_LABEL, KIND_LABEL, countryName, ruleLabel, useEdge, type EdgeEvent, type EdgeFilters, type EdgeResp } from '@/lib/edge';
import { useRange, type Range } from '@/lib/range';
import { fmtDateTime } from '@/lib/format';
import type { Facet } from '@/lib/api';
import type { ToolKind } from '@shared/ua';
import { toCsv } from '@shared/csv';

const KEYS = ['action', 'rule', 'country', 'ip', 'tool', 'kind', 'signed', 'q'] as const;
type Key = (typeof KEYS)[number];
const RANGE_TEXT: Record<Range, string> = { '1h': 'last hour', '6h': 'last 6 hours', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' };
const ACTION_TONE: Record<string, string> = { ALLOW: 'text-[#7EE2A8]', COUNT: 'text-[#F5B840]', BLOCK: 'text-[#FF8A80]', CAPTCHA: 'text-[#FF8A80]', CHALLENGE: 'text-[#FF8A80]' };
const KIND_TONE: Record<ToolKind, string> = { ours: 'text-[#8EA8FF]', scanner: 'text-[#FF8A80]', crawler: 'text-white/70', library: 'text-[#F5B840]', browser: 'text-white/70', unknown: 'text-white/50' };
const ACTION_SWATCH: Record<string, string> = { ALLOW: 'var(--chart-ok)', COUNT: 'var(--chart-warn)', BLOCK: 'var(--chart-bad)' };

/* ---------- search: free text plus key:value tokens ---------- */
const TOKENS: Record<string, Key> = { ip: 'ip', country: 'country', tool: 'tool', rule: 'rule', action: 'action', kind: 'kind' };
export function parseEdgeSearch(text: string): Partial<Record<Key, string>> {
  const out: Partial<Record<Key, string>> = {}; const free: string[] = [];
  for (const tok of text.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(\w+):(.+)$/.exec(tok); const k = m ? TOKENS[m[1].toLowerCase()] : undefined;
    if (k) out[k] = k === 'action' || k === 'country' ? m![2].toUpperCase() : m![2]; else free.push(tok);
  }
  if (free.length) out.q = free.join(' ');
  return out;
}
const toSearch = (f: Partial<Record<Key, string>>) => [f.ip && `ip:${f.ip}`, f.country && `country:${f.country}`, f.action && `action:${f.action}`, f.q].filter(Boolean).join(' ');

function edgeCsv(rows: EdgeEvent[]) {
  const cols: Array<[string, (e: EdgeEvent) => unknown]> = [['ts', (e) => e.ts], ['action', (e) => e.action], ['rule', (e) => e.rule ?? e.counted.join(';')], ['client_ip', (e) => e.ip], ['country', (e) => e.country],
    ['tool', (e) => e.tool.name], ['tool_kind', (e) => e.tool.kind], ['method', (e) => e.method], ['path', (e) => e.path], ['query', (e) => e.query], ['user_agent', (e) => e.ua], ['signed_in', (e) => e.signedIn || e.apiKey], ['ja4', (e) => e.ja4]];
  return toCsv(cols.map((c) => c[0]), rows.map((r) => cols.map((c) => c[1](r))));
}

/* ---------- chart: allowed / would block / blocked ---------- */
function EdgeChart({ series }: { series: EdgeResp['series'] }) {
  const rows = useMemo(() => {
    const factor = Math.max(1, Math.ceil(series.length / 48));
    const out: typeof series = [];
    for (let i = 0; i < series.length; i += factor) {
      const c = series.slice(i, i + factor);
      out.push({ t: c[0].t, allow: c.reduce((a, p) => a + p.allow, 0), count: c.reduce((a, p) => a + p.count, 0), block: c.reduce((a, p) => a + p.block, 0) });
    }
    return out;
  }, [series]);
  const multiDay = rows.length > 1 && rows[0].t.slice(0, 10) !== rows[rows.length - 1].t.slice(0, 10);
  return (
    <div className="h-[92px]" role="img" aria-label="Edge requests over time: allowed, would block, blocked">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 4, right: 0, left: 0, bottom: 0 }} barCategoryGap="12%">
          <XAxis dataKey="t" tickFormatter={(t: string) => (multiDay ? `${t.slice(5, 10)} ${t.slice(11, 16)}` : tsLabel(t))} tick={{ fontSize: 12, fill: C.fg3 }} tickLine={false} axisLine={false} height={22} minTickGap={multiDay ? 88 : 56} interval="preserveStartEnd" />
          <Tooltip isAnimationActive={false} labelFormatter={(t) => `${String(t).slice(0, 16).replace('T', ' ')} UTC`} formatter={(v, n) => [String(v), n === 'allow' ? 'allowed' : n === 'count' ? 'would block' : 'blocked']}
            contentStyle={{ fontSize: 12, padding: '4px 8px', background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 6 }} />
          <Bar dataKey="allow" stackId="e" fill={C.accent} fillOpacity={0.55} isAnimationActive={false} />
          <Bar dataKey="count" stackId="e" fill={C.warn} isAnimationActive={false} />
          <Bar dataKey="block" stackId="e" fill={C.bad} isAnimationActive={false} radius={[1, 1, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/* ---------- filters rail ---------- */
function Group({ title, items, on, toggle, fmt, swatch, tip }: { title: string; items?: Facet[]; on: (v: string) => boolean; toggle: (v: string) => void; fmt?: (v: string) => ReactNode; swatch?: (v: string) => string | undefined; tip?: string }) {
  if (!items?.length) return null;
  return (
    <fieldset className="mt-4 min-w-0 first:mt-0">
      <legend className="mb-1.5 text-sm font-medium text-fg-2" title={tip}>{title}</legend>
      <ul className="space-y-0.5">{items.map((it) => (
        <li key={it.v}>
          <label className={cn('flex h-7 cursor-pointer items-center gap-2 rounded-[6px] px-1 text-sm', on(it.v) ? 'bg-accent-soft' : 'hover:bg-panel-2')} title={it.v}>
            <input type="checkbox" checked={on(it.v)} onChange={() => toggle(it.v)} className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]" />
            {swatch?.(it.v) && <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: swatch(it.v) }} aria-hidden />}
            <span className="min-w-0 flex-1 truncate text-fg">{fmt ? fmt(it.v) : it.v}</span>
            <span className="shrink-0 tabular-nums text-fg-3">{it.n.toLocaleString()}</span>
          </label>
        </li>
      ))}</ul>
    </fieldset>
  );
}
function Rail({ d, loading, error, f, toggle, onCollapse, title = true }: { d?: EdgeResp; loading: boolean; error: boolean; f: Partial<Record<Key, string>>; toggle: (k: Key, v: string) => void; onCollapse?: () => void; title?: boolean }) {
  return (
    <div className={title ? 'px-4 py-4' : ''}>
      {title && (
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-fg">Filters</h2>
          {onCollapse && <button type="button" onClick={onCollapse} aria-label="Hide filters" title="Hide filters to give requests more room" className="grid h-7 w-7 place-items-center rounded-ctl text-fg-3 hover:bg-panel-2 hover:text-fg"><PanelLeftClose size={15} /></button>}
        </div>
      )}
      {error ? <p className="text-xs text-fg-3">Filters unavailable.</p> : !d && loading ? <div className="space-y-2">{Array.from({ length: 10 }).map((_, i) => <Skeleton key={i} h={14} w={`${60 + ((i * 17) % 35)}%`} />)}</div> : !d ? null : (
        <>
          <Group title="WAF action" items={d.facets.action} on={(v) => f.action === v} toggle={(v) => toggle('action', v)} fmt={(v) => ACTION_LABEL[v] ?? v} swatch={(v) => ACTION_SWATCH[v]}
            tip="Would block = allowed now, but a rule in count mode matched; it will be blocked once those rules are enforced." />
          <Group title="Who" items={d.facets.kind} on={(v) => f.kind === v} toggle={(v) => toggle('kind', v)} fmt={(v) => KIND_LABEL[v as ToolKind] ?? v} tip="From the user agent. Our clients: Claude Desktop, its Claude Code, telemetry and the Admin Center." />
          <Group title="Tool" items={d.facets.tool} on={(v) => f.tool === v} toggle={(v) => toggle('tool', v)} tip="Named from the user agent, which the client chooses: a scanner can claim to be a browser." />
          <Group title="Country" items={d.facets.country} on={(v) => f.country === v} toggle={(v) => toggle('country', v)} fmt={(v) => (v === '—' ? 'Unknown' : <>{countryName(v)} <span className="font-mono text-fg-3">{v}</span></>)} tip="The WAF's geo lookup of the client IP." />
          <Group title="Rule" items={d.facets.rule} on={(v) => f.rule === v} toggle={(v) => toggle('rule', v)} fmt={ruleLabel} />
          <Group title="Client IP" items={d.facets.ip} on={(v) => f.ip === v} toggle={(v) => toggle('ip', v)} fmt={(v) => <span className="font-mono">{v}</span>} tip="Top 10 by requests. Open a request to see who owns the address." />
          {!d.events.length && <p className="text-xs text-fg-3">Nothing matches the current filters.</p>}
        </>
      )}
    </div>
  );
}

/* ---------- detail sheet ---------- */
function EdgeSheet({ e, onClose }: { e: EdgeEvent | null; onClose: () => void }) {
  return (
    <Sheet open={!!e} onClose={onClose} width={620} title={e ? <span className="flex items-center gap-2"><span className={cn('rounded px-1.5 py-0.5 font-mono text-xs font-bold', e.action === 'ALLOW' ? 'bg-ok/15 text-ok' : e.action === 'COUNT' ? 'bg-warn/15 text-warn' : 'bg-bad/15 text-bad')}>{ACTION_LABEL[e.action] ?? e.action}</span><span className="text-xs tabular-nums text-fg-3">{fmtDateTime(e.ts)}</span></span> : ''}>
      {e && (
        <div className="space-y-4">
          <KV rows={[
            ['Request', <Mono>{`${e.method} ${e.path}${e.query ? `?${e.query}` : ''}`}</Mono>],
            ['Client IP', <Mono copy>{e.ip}</Mono>],
            ['Country', e.country ? `${countryName(e.country)} (${e.country})` : 'Unknown'],
            ['Tool', <span>{e.tool.name} <span className="text-fg-3">· {KIND_LABEL[e.tool.kind]}</span></span>],
            ['User agent', e.ua ? <span className="break-all font-mono text-xs">{e.ua}</span> : <span className="text-fg-3">none sent</span>],
            ['Signed in', e.signedIn ? 'Sent a gateway token' : e.apiKey ? 'Sent an admin API key' : 'No token'],
            ['WAF', e.action === 'ALLOW' ? 'Allowed, no rule matched' : e.action === 'COUNT' ? `Allowed; would be blocked by ${e.counted.map(ruleLabel).join(', ')}` : `Blocked by ${ruleLabel(e.rule ?? '')}`],
            ['TLS fingerprint (JA4)', e.ja4 ? <Mono copy>{e.ja4}</Mono> : null],
          ]} />
          <IpIntel ip={e.ip} link="gateway" />
          <div>
            <div className="kicker mb-1">Request headers</div>
            <table className="tbl dense"><tbody>{e.headers.map((h, i) => <tr key={i}><td className="w-48 font-mono text-xs text-fg-2">{h.name}</td><td className="break-all font-mono text-xs">{h.value === 'REDACTED' ? <span className="text-fg-3">redacted at the WAF</span> : h.value}</td></tr>)}</tbody></table>
          </div>
        </div>
      )}
    </Sheet>
  );
}

/* ---------- page ---------- */
const ROW = 26;
const OUTSIDE = 'scanner,crawler,library,browser,unknown';
// Key columns first, so a row reads without sideways scrolling: below 1280 px the country rides in the IP cell;
// the Rule column appears from 1400 px (the WAF column and the detail sheet carry it otherwise).
// IP 136 px fits any IPv4 in the mono face; Tool fits the longest name ("Claude Desktop (Code)").
const COLS = 'grid-cols-[124px_96px_minmax(150px,1fr)_minmax(0,2fr)] sm:grid-cols-[128px_96px_160px_188px_minmax(0,1fr)] xl:grid-cols-[128px_100px_136px_56px_192px_minmax(0,1fr)] wide:grid-cols-[128px_100px_136px_56px_192px_minmax(0,1fr)_160px]';

export function EdgeLog({ sourceSwitch }: { sourceSwitch: ReactNode }) {
  const [sp, setSp] = useSearchParams();
  const { range } = useRange();
  const f = Object.fromEntries(KEYS.map((k) => [k, sp.get(k) ?? ''])) as Record<Key, string>;
  const win = { from: sp.get('from') ?? '', to: sp.get('to') ?? '' };
  const set = (patch: Partial<Record<Key | 'from' | 'to', string>>) => { const n = new URLSearchParams(sp); for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k); setSp(n, { replace: true }); };
  const toggle = (k: Key, v: string) => set({ [k]: f[k] === v ? '' : v });
  const params: EdgeFilters = Object.fromEntries([...KEYS.map((k) => [k, f[k]]), ['from', win.from], ['to', win.to]].filter(([, v]) => v));
  const q = useEdge(params);
  const d = q.data;
  const [draft, setDraft] = useState(toSearch(f));
  const key = toSearch(f);
  const lastKey = useRef(key);
  if (lastKey.current !== key) { lastKey.current = key; setDraft(key); }
  const [railOpen, setRailOpen] = useState(() => localStorage.getItem('console.edge.filters') !== 'closed');
  const setRail = (o: boolean) => { localStorage.setItem('console.edge.filters', o ? 'open' : 'closed'); setRailOpen(o); };
  const [drawer, setDrawer] = useState(false);
  const [sel, setSel] = useState<EdgeEvent | null>(null);
  // Oldest first, newest at the bottom, like Gateway events.
  const events = useMemo(() => [...(d?.events ?? [])].reverse(), [d]);
  const parentRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: events.length, getScrollElement: () => parentRef.current, estimateSize: () => ROW, overscan: 16 });
  // Start at the newest request (the bottom), as Gateway events does.
  useEffect(() => { if (events.length) v.scrollToIndex(events.length - 1, { align: 'end' }); }, [events.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const quick: Array<{ label: string; on: boolean; apply: Partial<Record<Key, string>>; title: string }> = [
    { label: 'Outside traffic', on: f.kind === OUTSIDE, apply: { kind: OUTSIDE }, title: 'Everything except our own clients (Claude Desktop, its Claude Code, telemetry, the Admin Center)' },
    { label: 'Blocked', on: f.action === 'BLOCK', apply: { action: 'BLOCK' }, title: 'Requests the WAF blocked' },
    { label: 'Would block', on: f.action === 'COUNT', apply: { action: 'COUNT' }, title: 'Allowed now; a count-mode rule matched. This is what enforcing those rules would stop.' },
    { label: 'Unknown paths', on: f.rule === 'UnknownPath', apply: { rule: 'UnknownPath' }, title: 'Paths the gateway doesn\'t serve: /admin, /.env, /etc/passwd…' },
    { label: 'Scanners and bots', on: f.kind === 'scanner,crawler,library', apply: { kind: 'scanner,crawler,library' }, title: 'Scanners, crawlers and scripts, by user agent' },
    { label: 'Not signed in', on: f.signed === '0', apply: { signed: '0' }, title: 'No gateway token and no admin key' },
  ];
  const quickToggle = (x: (typeof quick)[number]) => set(Object.fromEntries(Object.entries(x.apply).map(([k, val]) => [k, x.on ? '' : val])));
  const activeCount = KEYS.filter((k) => f[k]).length;
  const anyFilter = activeCount > 0;
  const outside = d ? new Set(d.events.filter((e) => e.tool.kind !== 'ours').map((e) => e.ip)).size : 0;
  const errMsg = q.error ? String((q.error as { body?: { message?: string } } & Error)?.body?.message ?? (q.error as Error)?.message ?? 'Logs Insights did not answer') : '';

  const actions = (<>
    {sourceSwitch}
    <button type="button" disabled={!events.length} onClick={() => { const b = new Blob([edgeCsv(events)], { type: 'text/csv' }); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `gateway-edge-${new Date().toISOString().slice(0, 19)}.csv`; a.click(); }}
      className="inline-flex h-9 items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 text-sm font-medium text-fg hover:bg-panel-2 disabled:opacity-50">
      <Download size={14} aria-hidden /> Export {events.length.toLocaleString()}
    </button>
  </>);
  const rail = <Rail d={d} loading={q.isLoading} error={!!q.error} f={f} toggle={toggle} onCollapse={() => setRail(false)} />;

  return (
    <Page actions={actions} lede="">
      <Fill min={480}>
        <section aria-label="Edge requests" className="panel flex min-w-0 overflow-hidden max-lg:h-[calc(100vh-260px)] max-lg:min-h-[520px] lg:min-h-0 lg:flex-1">
          {railOpen && <aside aria-label="Filters" className="hidden w-[220px] shrink-0 overflow-y-auto border-r border-line lg:block">{rail}</aside>}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
              <button type="button" onClick={() => (window.matchMedia?.('(min-width: 1024px)').matches ? setRail(true) : setDrawer(true))} aria-label={railOpen ? 'Open filters' : 'Show filters panel'}
                className={cn('inline-flex h-9 items-center gap-1.5 rounded-ctl border border-line bg-panel px-2.5 text-sm text-fg hover:bg-panel-2', railOpen && 'lg:hidden')}>
                <SlidersHorizontal size={14} aria-hidden /> Filters{activeCount > 0 && <span className="rounded-full bg-accent-soft px-1.5 text-xs font-semibold tabular-nums text-accent">{activeCount}</span>}
              </button>
              <form role="search" className="flex h-9 min-w-[220px] flex-1 items-center gap-2 rounded-ctl border border-line bg-panel px-3 focus-within:border-accent" onSubmit={(e) => { e.preventDefault(); set({ ip: '', country: '', action: '', q: '', ...parseEdgeSearch(draft) }); }}>
                <Search size={14} className="shrink-0 text-fg-3" aria-hidden />
                <input value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Search edge requests" placeholder="Search, or ip: country:FR action:block" className="min-w-0 flex-1 bg-transparent font-mono text-sm outline-none placeholder:text-fg-3" />
                {draft && <button type="button" aria-label="Clear search" onClick={() => { setDraft(''); set({ ip: '', country: '', action: '', q: '' }); }} className="text-fg-3 hover:text-fg"><X size={13} /></button>}
              </form>
              <div role="group" aria-label="Quick filters" className="flex flex-wrap items-center gap-1.5">
                {quick.map((x) => (
                  <button key={x.label} type="button" aria-pressed={x.on} title={x.title} onClick={() => quickToggle(x)}
                    className={cn('h-7 whitespace-nowrap rounded-ctl px-2 text-[13px] font-medium', x.on ? 'bg-accent-soft text-accent ring-1 ring-accent/30' : 'bg-panel-2 text-fg-2 hover:text-fg')}>{x.label}</button>
                ))}
              </div>
            </div>

            <div className="shrink-0 border-b border-line px-3 pt-2">
              <div className="flex items-center gap-3 text-xs text-fg-3">
                <span className="inline-flex items-center gap-3">
                  {(['ALLOW', 'COUNT', 'BLOCK'] as const).map((a) => <span key={a} className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-[2px]" style={{ background: ACTION_SWATCH[a] }} aria-hidden />{ACTION_LABEL[a]}</span>)}
                </span>
                <span className="ml-auto hidden font-mono sm:inline" title="CloudWatch log group">{win.from || win.to ? 'custom window' : RANGE_TEXT[range]} · {d?.source ?? 'WAF log'}</span>
              </div>
              {d ? (d.series.length ? <EdgeChart series={d.series} /> : <div className="grid h-[92px] place-items-center text-xs text-fg-3">{d.noWaf ? 'No WAF request log' : 'No requests in this window'}</div>)
                : q.error ? <div className="grid h-[92px] place-items-center text-xs text-fg-3">Chart unavailable</div> : <div className="grid h-[92px] place-items-center"><Skeleton h={44} w="98%" /></div>}
            </div>

            <div className="flex shrink-0 items-center justify-between gap-3 px-3 py-2 text-sm">
              <span className="text-fg-2">
                {d ? <><span className="font-semibold tabular-nums text-fg">{events.length.toLocaleString()}</span> of {d.total.toLocaleString()} requests
                  <span className="ml-4 tabular-nums">{outside.toLocaleString()} outside IP{outside === 1 ? '' : 's'}</span>
                  {d.truncated && <span className="text-fg-3"> · newest {d.scanned.toLocaleString()} scanned, narrow the range</span>}</> : q.error ? (timedOut(q.error) ? 'Query timed out' : 'Query failed') : 'Querying CloudWatch Logs Insights…'}
                {anyFilter && <button type="button" className="ml-4 text-accent" onClick={() => setSp(new URLSearchParams({ source: 'edge', ...(sp.get('range') ? { range: sp.get('range')! } : {}) }), { replace: true })}>Clear filters</button>}
              </span>
              <span className="hidden text-xs text-fg-3 md:inline">WAF request log · kept 30 days · credentials redacted</span>
            </div>

            <div className="hero-surface flex min-h-0 flex-1 flex-col" style={{ background: 'var(--hero-from)', boxShadow: 'none' }}>
              {q.error ? <div className="p-4"><Empty title="Edge requests unavailable" detail={errMsg} /></div> : (
                <div ref={parentRef} tabIndex={0} role="region" aria-label="Edge requests, oldest first" className="min-h-0 flex-1 overflow-auto font-mono text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40">
                  <div aria-hidden className={cn('sticky top-0 z-10 grid border-b border-white/10 bg-[var(--hero-from)] font-sans text-xs text-white/60', COLS)}>
                    {['Time UTC', 'WAF', 'Client IP', 'Country', 'Tool', 'Request', 'Rule'].map((h, k) => <div key={h} className={cn('px-2.5 py-2', k === 2 && 'hidden sm:block', k === 3 && 'hidden xl:block', k === 6 && 'hidden wide:block')}>{h}</div>)}
                  </div>
                  {!d ? <div className="space-y-2 p-4">{Array.from({ length: 12 }).map((_, i) => <Skeleton key={i} h={16} />)}</div>
                    : d.noWaf ? <div className="p-6"><Empty title="This gateway has no WAF" detail="Edge requests come from the AWS WAF request log. The gateway was deployed without a WAF: CONNECTIVITY=internal leaves it off unless WAF=true. Gateway events still show the gateway's own audit log." /></div>
                    : !events.length ? <div className="p-6"><Empty title="No requests match" detail="Widen the time range or clear filters." /></div> : (
                      <div style={{ height: v.getTotalSize(), position: 'relative' }}>
                        {v.getVirtualItems().map((vi) => {
                          const e = events[vi.index];
                          const rule = e.rule ?? e.counted[0];
                          return (
                            <button key={vi.key} type="button" onClick={() => setSel(e)} style={{ position: 'absolute', top: vi.start, left: 0, right: 0, height: vi.size }}
                              aria-label={`${e.ts} ${ACTION_LABEL[e.action]} ${e.method} ${e.path} from ${e.ip}${e.country ? ` in ${countryName(e.country)}` : ''}, ${e.tool.name}`}
                              className={cn('grid w-full items-center text-left hover:bg-white/[.06] focus-visible:bg-white/10 focus-visible:outline-none', COLS, sel === e && 'bg-white/10')}>
                              <span className="truncate px-2.5 text-white/60" title={e.ts}>{e.ts.slice(5, 10)} {e.ts.slice(11, 19)}</span>
                              <span className={cn('truncate px-2.5 text-[11.5px] font-bold tracking-wide', ACTION_TONE[e.action])} title={rule ? ruleLabel(rule) : undefined}>{e.action === 'COUNT' ? 'WOULD BLOCK' : e.action}</span>
                              <span className="hidden truncate px-2.5 text-white/80 sm:block" title={`${e.ip} · ${countryName(e.country)}`}>{e.ip}<span className="text-white/50 xl:hidden"> {e.country ?? ''}</span></span>
                              <span className="hidden truncate px-2.5 text-white/70 xl:block" title={countryName(e.country)}>{e.country ?? '—'}</span>
                              <span className={cn('truncate px-2.5', KIND_TONE[e.tool.kind])} title={e.ua ?? 'no user agent'}>{e.tool.name}</span>
                              <span className="truncate px-2.5 text-white/90" title={`${e.method} ${e.path}`}><span className="text-white/50">{e.method}</span> {e.path}</span>
                              <span className="hidden truncate px-2.5 text-white/60 wide:block" title={rule ? ruleLabel(rule) : undefined}>{rule ? ruleLabel(rule) : '—'}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                </div>
              )}
            </div>
          </div>
          <EdgeSheet e={sel} onClose={() => setSel(null)} />
        </section>
      </Fill>
      <Sheet open={drawer} onClose={() => setDrawer(false)} title="Filters" width={320}><Rail d={d} loading={q.isLoading} error={!!q.error} f={f} toggle={toggle} title={false} /></Sheet>
    </Page>
  );
}
