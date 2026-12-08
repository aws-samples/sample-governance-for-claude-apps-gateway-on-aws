// Network insights under the request path: outcome over time and top sources, top matched WAF rules, and charts
// stacked by category whose table is the legend. Two sources, labelled and never combined: the gateway audit log (whole window) and the WAF request
// log (from when WAF logging started). No animation.
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Panel, Badge, Empty, Rows, cn } from '@/components/ui';
import { C } from '@/components/charts';
import { keepRange } from '@/shell/nav';
import { fmtInt } from '@/lib/format';
import { binText, binWords, isMidnight, tickLabel, timeTicks, type InsightsResp, type NetworkResp, type Product } from '@/lib/network';
import { SEG } from './RequestMap';

const tip = { contentStyle: { background: 'var(--tooltip-bg)', border: '1px solid var(--tooltip-border)', borderRadius: 8, fontSize: 12, boxShadow: '0 6px 20px rgba(20,30,60,.12)' }, labelStyle: { color: 'var(--fg-2)' }, itemStyle: { padding: 0 } };
/** A bin start in running text: "10-05 04:15" (days: "10-05"). */
const label = (binMs: number) => (t: unknown) => { const s = String(t); return binMs >= 86400e3 ? s.slice(5, 10) : `${s.slice(5, 10)} ${s.slice(11, 16)}`; };
const hhmm = (iso: string | null) => (iso ? iso.slice(11, 16) : '');

function Bars({ data, keys, binMs, height = 180 }: { data: Array<Record<string, number | string>>; keys: Array<{ k: string; name: string; color: string }>; binMs: number; height?: number }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 6, right: 6, left: -14, bottom: 0 }}>
        <CartesianGrid stroke={C.line} strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="t" ticks={timeTicks(data.map((x) => String(x.t)), binMs, 6)} interval={0} stroke={C.fg3} tickLine={false} axisLine={false}
          tick={(p: { x: number; y: number; payload: { value: string } }) => <text x={p.x} y={p.y + 12} textAnchor="middle" fontSize={12} fill={isMidnight(p.payload.value) ? C.fg2 : C.fg3} fontWeight={isMidnight(p.payload.value) ? 600 : 400}>{tickLabel(p.payload.value)}</text>} />
        <YAxis stroke={C.fg3} fontSize={12} tickLine={false} axisLine={false} allowDecimals={false} />
        <Tooltip {...tip} cursor={{ fill: 'rgba(120,130,150,0.12)' }} labelFormatter={(l) => binText(String(l), binMs)} />
        {keys.map((s, i) => <Bar key={s.k} isAnimationActive={false} stackId="s" dataKey={s.k} name={s.name} fill={s.color} radius={i === keys.length - 1 ? [2, 2, 0, 0] : 0} />)}
      </BarChart>
    </ResponsiveContainer>
  );
}
/** The chart's legend doubles as its key figures: swatch · name, total underneath. */
const Key = ({ items }: { items: Array<{ name: string; color: string; n?: number | string }> }) => (
  <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
    {items.map((x) => (
      <div key={x.name} className="flex min-w-0 flex-col">
        <dt className="inline-flex items-center gap-1.5 text-xs text-fg-2"><i className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: x.color }} aria-hidden />{x.name}</dt>
        <dd className="pl-4 text-md font-semibold tabular-nums text-fg">{x.n == null ? '—' : typeof x.n === 'number' ? fmtInt(x.n) : x.n}</dd>
      </div>
    ))}
  </dl>
);
/** label · bar · value rows (a bar list); `extra` sits after the label. */
function BarList({ rows, max }: { rows: Array<{ k: string; label: ReactNode; n: number; color: string; extra?: ReactNode; title?: string }>; max?: number }) {
  const m = Math.max(1, max ?? Math.max(0, ...rows.map((r) => r.n)));
  return (
    <ul className="space-y-1">
      {rows.map((r) => (
        <li key={r.k} className="grid grid-cols-[minmax(0,1fr)_96px_44px] items-center gap-3 py-1 text-sm" title={r.title}>
          <span className="flex min-w-0 items-center gap-1.5"><span className="min-w-0 truncate">{r.label}</span>{r.extra && <span className="inline-flex shrink-0 items-center">{r.extra}</span>}</span>
          <span className="h-2 overflow-hidden rounded-full bg-panel-2" aria-hidden><span className="block h-full rounded-full" style={{ width: `${r.n ? Math.max(3, (100 * r.n) / m) : 0}%`, background: r.color }} /></span>
          <span className="text-right tabular-nums text-fg">{fmtInt(r.n)}</span>
        </li>
      ))}
    </ul>
  );
}
const Yours = ({ children = 'yours' }: { children?: ReactNode }) => <Badge sev="info">{children}</Badge>;

const PRODUCTS: Array<{ k: Product; name: string; color: string }> = [
  // Claude products in distinct cool hues; telemetry and this console recede; anything else is a warm red tint (not ours).
  { k: 'cowork', name: 'Cowork (agent)', color: 'var(--prod-cowork)' }, { k: 'code', name: 'Claude Code', color: 'var(--prod-code)' }, { k: 'desktop', name: 'Claude Desktop', color: 'var(--prod-desktop)' },
  { k: 'telemetry', name: 'Telemetry', color: 'var(--prod-telemetry)' }, { k: 'console', name: 'Admin Center', color: 'var(--prod-console)' }, { k: 'other', name: 'Not a Claude client', color: 'var(--prod-other)' },
];

export function NetworkInsights({ q, net, focusLabel }: { q: { data?: InsightsResp; error: unknown; isLoading: boolean }; net: NetworkResp; focusLabel: string }) {
  const { search } = useLocation();
  const logs = (x = '') => keepRange(`/activity/logs${x}`, search);
  const d = q.data;
  if (q.error) return <Panel title="Insights"><Empty title="Insights unavailable" detail="The gateway or WAF log didn't answer in time." /></Panel>;
  if (!d) return <Panel title="Insights"><Rows n={6} /></Panel>;
  const cov = d.edgeCoverage;
  const edgeWhen = cov.partial ? `edge since ${hhmm(cov.since)}` : 'edge';
  const rules = (net.waf?.rules ?? []).slice().sort((a, b) => (b.matched ?? 0) - (a.matched ?? 0));
  const ot = d.outcome.totals;

  return (
    <div className="space-y-4">
      <div className="flex items-baseline gap-2"><h2 className="text-xs font-semibold tracking-wide text-fg-3">INSIGHTS</h2><span className="text-xs text-fg-3">{focusLabel}</span></div>
      <div className="grid gap-4 xl:grid-cols-2 items-stretch">
        <Panel title="Requests by outcome" subtitle={`Gateway log · per ${binWords(d.bin)} · UTC`} source="Gateway audit log" right={<Link to={logs()} className="text-sm text-accent">Logs →</Link>}
          note="Answered and rejected are model calls (/v1/messages) after sign-in; refused never got past sign-in. Count-tokens calls aren't model calls and aren't shown.">
          <Bars binMs={d.binMs} data={d.outcome.series} keys={[
            { k: 'answered', name: 'Answered', color: SEG.answered }, { k: 'rejected', name: 'Rejected by policy', color: SEG.rejected },
            { k: 'upstream', name: 'Upstream error', color: SEG.upstream }, { k: 'invalid', name: 'Invalid token', color: SEG.invalid }, { k: 'missing', name: 'No token', color: SEG.missing }]} />
          <Key items={[{ name: 'Answered', color: SEG.answered, n: ot.answered }, { name: 'Rejected by policy', color: SEG.rejected, n: ot.rejected }, ...(ot.upstream ? [{ name: 'Upstream error', color: SEG.upstream, n: ot.upstream }] : []), { name: 'Invalid token', color: SEG.invalid, n: ot.invalid }, { name: 'No token', color: SEG.missing, n: ot.missing }]} />
          {(() => { const top = d.outcome.series.slice().sort((a, b) => (b.missing + b.invalid) - (a.missing + a.invalid)).filter((x) => x.missing + x.invalid > 0).slice(0, 2);
            return top.length ? <p className="mt-2 text-xs text-fg-2">Busiest refusals {top.map((x, i) => <span key={x.t}>{i ? ' · ' : ''}<b className="font-semibold text-fg">{label(d.binMs)(x.t)}</b> ({fmtInt(x.missing + x.invalid)})</span>)}{net.path.waf ? <> · {edgeWhen}: <b className="font-semibold text-fg">{fmtInt(net.path.waf.blocked)}</b> blocked · <b className="font-semibold text-fg">{fmtInt(net.path.waf.wouldBlock)}</b> would block</> : null}</p> : null; })()}
        </Panel>
        <Panel title="Traffic by Claude product" subtitle={`Edge requests by client · per ${binWords(d.bin)} · UTC`} source="WAF request log (user agent)" right={<Link to={logs('?source=edge')} className="text-sm text-accent">Edge requests →</Link>}
          note="From each request's user agent at the load balancer. Cowork's agent calls send claude-cli … local-agent; Claude Desktop's own calls (sign-in, settings, chat) send Claude/<version>; telemetry is the clients' OpenTelemetry exporter.">
          {!cov.available ? <Empty title="WAF log unavailable" /> : <>
            {cov.partial && <p className="mb-1 text-xs text-fg-3">WAF logging started {cov.since?.slice(0, 16).replace('T', ' ')} UTC: earlier bins are empty, not quiet.</p>}
            <Bars binMs={d.binMs} data={d.products.series} keys={PRODUCTS.map((p) => ({ k: p.k, name: p.name, color: p.color }))} />
            <Key items={PRODUCTS.filter((p) => d.products.totals[p.k] || p.k === 'code').map((p) => ({ name: p.name, color: p.color, n: d.products.totals[p.k] }))} />
            <p className="mt-2 text-xs text-fg-2">Desktop chat <b className="font-semibold text-fg">{fmtInt(d.products.desktopChat)}</b> model call{d.products.desktopChat === 1 ? '' : 's'}{!d.products.totals.code ? <> · Claude Code (CLI) <b className="font-semibold text-fg">0</b>: it needs a private gateway address</> : null}</p>
          </>}
        </Panel>
      </div>

      <Panel title="Top sources" subtitle="What's working, and who's being turned away" source="WAF request log · gateway audit log" right={<Link to={logs('?source=edge')} className="text-sm text-accent">Edge requests →</Link>}>
        <div className="grid gap-6 xl:grid-cols-2">
          <div className="min-w-0">
            <p className="mb-1.5 text-xs font-semibold text-ok">Top allowed paths · {edgeWhen}</p>
            {!d.allowedPaths.length ? <Empty title="No allowed requests yet" /> : (
              <table className="tbl dense table-fixed"><colgroup><col className="w-[34%]" /><col /><col className="w-20" /><col className="w-20" /></colgroup>
                <thead><tr><th scope="col">Path</th><th scope="col">What it is</th><th scope="col" className="text-right">Requests</th><th scope="col"><span title="Share not refused by the gateway on this path, over the same hours">OK</span></th></tr></thead>
                <tbody>{d.allowedPaths.map((r) => (
                  <tr key={r.path}><td className="truncate font-mono text-xs" title={r.path}>{r.path}</td><td className="truncate text-fg-2">{r.what}{r.from ? <span className="text-fg-3"> · {r.from}</span> : null}</td>
                    <td className="text-right tabular-nums">{fmtInt(r.requests)}</td>
                    <td>{r.okShare != null && <span className="mt-1.5 flex h-1.5 w-16 overflow-hidden rounded-full" title={`${Math.round(r.okShare * 100)}% not refused`}><span className="block h-full bg-net-served" style={{ width: `${r.okShare * 100}%` }} /><span className="block h-full flex-1 bg-net-missing" /></span>}</td></tr>
                ))}</tbody></table>
            )}
          </div>
          <div className="min-w-0">
            <p className="mb-1.5 text-xs font-semibold text-bad">Top refused &amp; blocked IPs · gateway {focusLabel.toLowerCase()} · {edgeWhen}</p>
            {!d.refusedSources.length ? <Empty title="Nobody refused or blocked" /> : (
              <table className="tbl dense table-fixed"><colgroup><col className="w-[26%]" /><col className="w-[26%]" /><col /><col className="w-16" /><col className="w-[24%]" /></colgroup>
                <thead><tr><th scope="col">IP</th><th scope="col">Network owner</th><th scope="col">Tool</th><th scope="col" className="text-right">Stopped</th><th scope="col">Why</th></tr></thead>
                <tbody>{d.refusedSources.map((r) => (
                  <tr key={r.ip}>
                    <td className="truncate"><Link to={logs(`?source=edge&ip=${encodeURIComponent(r.ip)}`)} className="font-mono text-xs hover:text-accent">{r.ip}</Link>{r.yours && <span className="ml-1"><Yours /></span>}</td>
                    <td className="truncate text-fg-2" title={r.owner ?? undefined}>{r.owner ?? '—'}</td>
                    <td className="truncate text-fg-2" title={r.tool ?? undefined}>{r.tool ?? '—'}</td>
                    <td className="text-right tabular-nums">{fmtInt(r.stopped)}</td>
                    <td className="truncate text-xs text-fg-3" title={[r.refused && `${r.refused} refused (${r.why ?? 'sign-in'}) on ${r.paths} paths`, r.would && `${r.would} would block`, r.blocked && `${r.blocked} blocked`].filter(Boolean).join(' · ')}>
                      {[r.refused ? <span key="r" className="text-net-signin-fg">{fmtInt(r.refused)} refused</span> : null, r.would ? <span key="w" className="text-warn">{fmtInt(r.would)} would block</span> : null, r.blocked ? <span key="b" className="text-bad">{fmtInt(r.blocked)} blocked</span> : null]
                        .filter(Boolean).map((x, i) => <span key={i}>{i ? ' · ' : ''}{x}</span>)}</td>
                  </tr>
                ))}</tbody></table>
            )}
          </div>
        </div>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-3 items-stretch">
        <Panel title="Top matched rules" subtitle={`WAF · ${edgeWhen}`} source="WAF web ACL · WAF request log">
          {!rules.length ? (net.wafError ? <Empty title="The WAF web ACL couldn't be read" detail={net.wafError} /> : <Empty title="No WAF web ACL found" />) : <BarList rows={rules.map((r) => ({
            k: r.name, n: r.matched ?? 0, title: `${r.name} · ${r.stops}`,
            color: r.mode === 'block' ? SEG.blocked : SEG.would,
            label: <Link to={logs(`?source=edge&rule=${encodeURIComponent(r.name)}`)} className="hover:text-accent">{r.label}</Link>,
            extra: <>{r.mode === 'block' ? <Badge sev="bad">Block</Badge> : <Badge sev="warn">Count</Badge>}{r.ownMatches ? <span className="ml-1"><Yours>{r.ownMatches} yours</Yours></span> : null}</>,
          }))} />}
        </Panel>
        <Panel title="Refused at the gateway" subtitle={`By reason · ${focusLabel.toLowerCase()}`} source="Gateway audit log">
          <BarList rows={[
            { k: 'missing', label: 'No token', extra: <span className="text-xs text-fg-3">before sign-in</span>, n: d.reasons.missing, color: SEG.missing },
            { k: 'invalid', label: 'Invalid token', extra: <span className="text-xs text-fg-3">before sign-in</span>, n: d.reasons.invalid, color: SEG.invalid },
            { k: 'notAllowed', label: 'Model not allowed', extra: <span className="text-xs text-fg-3">after sign-in</span>, n: d.reasons.notAllowed, color: SEG.rejected },
            { k: 'overCap', label: 'Over a spend cap', extra: <span className="text-xs text-fg-3">after sign-in</span>, n: d.reasons.overCap, color: SEG.rejected },
          ]} />
          {d.reasons.fromYourIps > 0 && <p className="mt-2 text-xs text-fg-2"><b className="font-semibold text-fg">{fmtInt(d.reasons.fromYourIps)}</b> of the refusals came from your own IPs (a client calling before its token arrived, or an expired session).</p>}
        </Panel>
        <Panel title="Paths refused before sign-in" subtitle={focusLabel} source="Gateway audit log">
          {!d.refusedPaths.length ? <Empty title="Nothing refused" /> : <BarList rows={d.refusedPaths.map((r) => ({
            k: r.path, n: r.n, color: SEG.missing, title: r.own ? `${r.own} of ${r.n} from your own IPs` : undefined,
            label: <span className="font-mono text-xs">{r.path}</span>, extra: r.own ? <Yours>{r.own === r.n ? 'yours' : `${r.own} yours`}</Yours> : undefined,
          }))} />}
        </Panel>
      </div>
      {d.notes.map((n) => <p key={n} className={cn('text-xs text-fg-3')}>{n}</p>)}
    </div>
  );
}
