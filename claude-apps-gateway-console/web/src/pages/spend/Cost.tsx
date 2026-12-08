import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Info, Receipt, Layers, Users, Server, PiggyBank, CalendarDays, Gauge } from 'lucide-react';
import type { ColumnDef } from '@tanstack/react-table';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useApi, useCostByUser, type CostByUserRow } from '@/lib/api';
import { Panel, Kpi, Rows, Empty, UtilBar, Skeleton, PersonCell } from '@/components/ui';
import { DataTable } from '@/components/DataTable';
import { fmtUsd, fmtCompact, fmtInt, fmtPct } from '@/lib/format';
import { C } from '@/components/charts';
import { Page } from '@/components/page';
import { CappedNote } from '@/components/feedback';
import { useWidth } from '@/lib/useWidth';

interface Bedrock { note: string; total: number; byDay: Array<{ date: string; total: number }>; byUsageType: Record<string, number> }
interface Infra { note?: string; error?: string; untagged?: boolean; byService: Array<{ service: string; cost: number }>; total?: number | null }
type Budget = { name: string; type: string; unit: string; limit: string; actual: string; forecast: string };

/** One of the three cost lenses (telemetry / meter / invoice). */
function Lens({ kicker, value, sub }: { kicker: string; value: ReactNode; sub: ReactNode }) {
  return (
    <div className="rounded-card border border-line bg-panel-2/40 p-3">
      <div className="kicker">{kicker}</div>
      <div className="mt-1.5 text-lg font-semibold tabular-nums leading-none">{value}</div>
      <div className="mt-1.5 text-xs text-fg-3">{sub}</div>
    </div>
  );
}

export function Cost() {
  const br = useApi<Bedrock>('/cost/bedrock', { days: 30 }, { ranged: false, refetchInterval: 600_000 });
  const inf = useApi<Infra>('/cost/infra', { days: 30 }, { ranged: false, refetchInterval: 600_000 });
  const bud = useApi<Budget[] | { error: string }>('/cost/budgets', undefined, { ranged: false, refetchInterval: 600_000 });
  const cu = useCostByUser();
  const ut = Object.entries(br.data?.byUsageType ?? {}).sort((a, b) => b[1] - a[1]);
  const mtd = (br.data?.byDay ?? []).filter((d) => d.date.slice(0, 7) === new Date().toISOString().slice(0, 7)).reduce((a, d) => a + d.total, 0);
  const daysWithCharges = (br.data?.byDay ?? []).filter((d) => d.total > 0).length;

  const totals = cu.data?.totals;
  const notes = cu.data?.notes;
  // Unavailable (Cost Explorer failed) is not "pending"; $0 over the window means AWS hasn't billed it yet.
  const invoiceFailed = !!cu.data?.invoiceError;
  const invoicePending = !invoiceFailed && (totals == null || totals.invoiceUsd == null || totals.invoiceUsd === 0);
  const win = cu.data?.invoiceWindow;
  const winText = win ? (win.from === win.to ? win.from.slice(5) : `${win.from.slice(5)} – ${win.to.slice(5)}`) : null;
  const rows = useMemo(() => [...(cu.data?.rows ?? [])].sort((a, b) => b.telemetryUsd - a.telemetryUsd), [cu.data]);
  // Narrow tables fold a lens into a neighbour instead of scrolling sideways (40–126 px too wide at 1024–1366 before):
  // below 1100 px Invoice share sits under Meter MTD, below 1050 px Sessions under Tokens, below 900 px Share under
  // Telemetry USD (measured: the full table needs about 1,000 px).
  const [boxW, box] = useWidth<HTMLDivElement>();
  const foldInvoice = boxW != null && boxW < 1100;
  const foldSessions = boxW != null && boxW < 1050;
  const foldShare = boxW != null && boxW < 900;
  const invoiceText = (r: CostByUserRow) => (r.invoiceShareUsd == null || invoicePending || invoiceFailed ? (invoiceFailed ? '—' : 'pending') : fmtUsd(r.invoiceShareUsd));
  const cols = useMemo<ColumnDef<CostByUserRow, unknown>[]>(() => [
    { id: 'user', header: () => <span title="Principal from telemetry">User</span>, accessorFn: (r) => r.email ?? r.sub ?? '', cell: ({ row: { original: r } }) => r.sub ? <Link to={`/access/people/${r.sub}`} className="hover:underline"><PersonCell email={r.email} sub={r.sub} /></Link> : <PersonCell email={r.email} sub={r.sub} /> },
    { id: 'share', header: () => <span title="Share of all telemetry cost in the selected range">Share</span>, accessorFn: (r) => r.share, cell: ({ row: { original: r } }) => (
      <div className="flex items-center gap-2"><div className="h-1.5 w-20 rounded-full bg-panel-2 overflow-hidden" aria-hidden><div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, r.share * 100)}%` }} /></div><span className="tabular-nums text-sm text-fg-2">{fmtPct(r.share, 1)}</span></div>
    ) },
    { id: 'telemetry', header: () => <span className="block text-right" title={notes?.telemetry}>{foldShare ? 'Telemetry USD · share' : 'Telemetry USD'}</span>, accessorFn: (r) => r.telemetryUsd, cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums">{fmtUsd(r.telemetryUsd)}{foldShare && <span className="block text-xs text-fg-3">{fmtPct(r.share, 1)}</span>}</span> },
    { id: 'tokens', header: () => <span className="block text-right" title="input + output + cache read + cache write">{foldSessions ? 'Tokens · sessions' : 'Tokens'}</span>, accessorFn: (r) => r.tokens.total, cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums" title={fmtInt(r.tokens.total)}>{fmtCompact(r.tokens.total)}{foldSessions && <span className="block text-xs text-fg-3">{fmtInt(r.sessions)} sessions</span>}</span> },
    { id: 'sessions', header: () => <span className="block text-right" title="Telemetry sessions in the selected range">Sessions</span>, accessorFn: (r) => r.sessions, cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums">{fmtInt(r.sessions)}</span> },
    { id: 'meter', header: () => <span className="block text-right" title={notes?.meter}>{foldInvoice ? 'Meter MTD · invoice' : 'Meter MTD'}</span>, accessorFn: (r) => r.meterMonthToDateUsd ?? undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums">{r.meterMonthToDateUsd == null ? <span className="text-fg-3">—</span> : fmtUsd(r.meterMonthToDateUsd)}{foldInvoice && <span className="block text-xs text-fg-3" title={notes?.invoiceShare}>invoice {invoiceText(r)}</span>}</span> },
    { id: 'cap', header: () => <span title="Effective monthly cap from the gateway admin API and how much of it the meter has consumed">Cap / utilization</span>, accessorFn: (r) => r.capUsd ?? Infinity, cell: ({ row: { original: r } }) => r.capUsd == null ? <span className="text-fg-3">unlimited</span> : r.capUsd === 0 ? <span className="text-fg-2" title="The cap is $0 (suspended or blocked), so every request is refused">$0 · blocked</span> : (
      <div className="flex items-center gap-2"><span className="tabular-nums">{fmtUsd(r.capUsd)}</span><UtilBar value={r.utilization} label={`${r.email ?? r.sub} cap utilization`} width="w-16" /></div>
    ) },
    { id: 'invoice', header: () => <span className="block text-right" title={notes?.invoiceShare}>Invoice share (est.)</span>, accessorFn: (r) => r.invoiceShareUsd ?? -1, cell: ({ row: { original: r } }) => r.invoiceShareUsd == null || invoicePending || invoiceFailed ? <span className="block text-right text-fg-3">{invoiceFailed ? '—' : 'pending'}</span> : <span className="block text-right tabular-nums">{fmtUsd(r.invoiceShareUsd)}</span> },
  ], [notes, invoicePending, invoiceFailed, foldInvoice, foldSessions, foldShare]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Page>
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-3 items-start">
        <Kpi icon={Receipt} kicker="Bedrock · 30 days" value={br.data ? fmtUsd(br.data.total) : '…'} chip={br.data ? `${daysWithCharges} d billed` : undefined} sub="account-wide invoice" hint="Cost Explorer, SERVICE = Amazon Bedrock; all callers in the account." />
        <Kpi icon={CalendarDays} kicker="Bedrock · month to date" value={br.data ? fmtUsd(mtd) : '…'} sub="calendar month, UTC" hint="Cost Explorer lags 8–24 h." />
        <Kpi icon={Server} kicker="Gateway infrastructure · 30 d" value={inf.data?.total != null ? fmtUsd(inf.data.total) : '—'} sub={inf.data?.error || inf.data?.untagged ? <span className="text-fg-3">stack tag not activated</span> : 'tagged stack resources'} hint="ECS, ALB, RDS and others tagged with the gateway stack; requires the cost allocation tag to be activated in Cost Explorer." />
      </div>

      {/* 1. Invoice first (full width when there are no Bedrock line items to list) */}
      {(() => {
        const noCharges = !!br.data && ut.length === 0;
        const invoice = (
          <Panel icon={Receipt} title="Bedrock invoice · daily" subtitle="What AWS bills for Amazon Bedrock, per UTC day, last 30 days" className={noCharges ? undefined : 'xl:col-span-2'} source="Cost Explorer · SERVICE = Amazon Bedrock" note={br.data?.note}
            right={noCharges ? <span className="text-fg-3">No Bedrock charges in the last 30 days</span> : undefined}>
            {br.error ? <Empty title="Bedrock invoice unavailable" detail="Cost Explorer could not be read." /> : !br.data ? <Skeleton h={240} /> : (
              <ResponsiveContainer width="100%" height={240}>
                <BarChart data={br.data.byDay} margin={{ top: 8, right: 8, left: -10, bottom: 0 }}>
                  <CartesianGrid stroke={C.line} strokeDasharray="2 4" vertical={false} />
                  <XAxis dataKey="date" tickFormatter={(d: string) => d.slice(5)} stroke={C.fg3} fontSize={12} tickLine={false} axisLine={false} minTickGap={20} />
                  <YAxis stroke={C.fg3} fontSize={12} tickLine={false} axisLine={false} tickFormatter={(v) => `$${v}`} />
                  <Tooltip contentStyle={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 8, fontSize: 12 }} formatter={(v: number) => [fmtUsd(v), 'cost']} cursor={{ fill: 'color-mix(in srgb, var(--fg-3) 12%, transparent)' }} />
                  <Bar dataKey="total" fill={C.accent} radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </Panel>
        );
        return noCharges ? invoice : (
          <div className="grid gap-4 xl:grid-cols-3">
            {invoice}
            <Panel icon={Layers} title="By usage type (30 d)" subtitle="Invoice line items for Bedrock" source="Cost Explorer · USAGE_TYPE">
              {br.error ? <Empty title="Usage types unavailable" /> : !br.data ? <Rows /> : ut.length === 0 ? <Empty title="No Bedrock charges yet" /> : <div className="space-y-1.5 max-h-[280px] overflow-y-auto">{ut.map(([k, v]) => <div key={k} className="flex justify-between text-sm gap-3"><span className="font-mono text-fg-2 truncate" title={k}>{k}</span><span className="tabular-nums shrink-0">{fmtUsd(v)}</span></div>)}</div>}
            </Panel>
          </div>
        );
      })()}

      {/* 2. Per-user cost */}
      <Panel icon={Users} title="Cost by user — three lenses" subtitle="Telemetry, gateway meter and invoice share, per user" source="telemetry · gateway meter · Cost Explorer" queries={cu.data?.queries} right={<Link to="/spend/usage" className="text-accent">Usage →</Link>}
        note={notes && <div className="space-y-1"><div><b className="text-fg-2">Telemetry</b> {notes.telemetry}</div><div><b className="text-fg-2">Meter</b> {notes.meter}</div><div><b className="text-fg-2">Invoice share</b> {notes.invoiceShare}</div></div>}>
        {cu.error ? <Empty title="Cost by user unavailable" detail="The API could not read this data; it fills in once AWS access is restored." /> : !cu.data || !totals || !notes ? <Rows n={6} /> : (
          <>
            <CappedNote capped={cu.data.telemetryCapped} />
            <div className="grid gap-3 md:grid-cols-3">
              <Lens kicker="Telemetry estimate" value={fmtUsd(totals.telemetryUsd)} sub="list price, per user, selected range" />
              {cu.data.meterAvailable
                ? <Lens kicker="Gateway meter · month-to-date" value={fmtUsd(totals.meterMonthToDateUsd)} sub="what caps are enforced against" />
                : <Lens kicker="Gateway meter · month-to-date" value={<span className="text-fg-3">unavailable</span>} sub={cu.data.meterUnavailable?.message ?? 'admin API not reachable'} />}
              {invoiceFailed
                ? <Lens kicker="Bedrock invoice" value={<span className="text-fg-3">unavailable</span>} sub={cu.data.invoiceError ?? 'Cost Explorer could not be read'} />
                : invoicePending
                ? <Lens kicker={`Bedrock invoice${winText ? ` · ${winText} UTC` : ''}`} value={<span className="text-fg-2">pending</span>} sub="Cost Explorer lags 8–24 h" />
                : <Lens kicker={`Bedrock invoice${winText ? ` · ${winText} UTC` : ''}`} value={fmtUsd(totals.invoiceUsd)} sub="whole days to yesterday · account-wide, split by telemetry share" />}
            </div>
            {cu.data.error && <div className="mt-3 flex items-center gap-1.5 text-sm text-fg-3"><Info size={12} aria-hidden /><span>{cu.data.error}</span></div>}
            <div ref={box} className="mt-3">
              <DataTable<CostByUserRow> id="cost-by-user" urlState="" columnChooser autoHideEmpty data={rows} columns={cols} forceHidden={[...(foldInvoice ? ['invoice'] : []), ...(foldSessions ? ['sessions'] : []), ...(foldShare ? ['share'] : [])]} empty={<Empty title="No telemetry in this range" detail="Per-user cost needs Claude Code / Desktop telemetry relayed by the gateway." />} />
            </div>
            {!!cu.data.meter?.unknownRateModels.length && (
              <div className="mt-3 flex items-center gap-1.5 text-sm text-warn"><AlertTriangle size={12} aria-hidden /><span>Not priced exactly by the meter: <span className="font-mono">{cu.data.meter.unknownRateModels.join(', ')}</span> (default tier) — see <Link to="/spend/limits" className="text-accent">Spend limits</Link>.</span></div>
            )}
          </>
        )}
      </Panel>

      {/* 3. Infrastructure + budgets */}
      <div className="grid gap-4 xl:grid-cols-2 items-start">
        <Panel icon={Server} title="Gateway stack cost by service" subtitle="Last 30 days, resources tagged with the gateway stack" source="Cost Explorer · stack tag">
          {inf.error ? <Empty title="Stack cost unavailable" /> : !inf.data ? <Rows /> : inf.data.byService.length === 0 ? <Empty title="Not available" detail={inf.data.note} /> : <table className="tbl"><tbody>{inf.data.byService.map((s) => <tr key={s.service}><td>{s.service}</td><td className="text-right tabular-nums">{fmtUsd(s.cost)}</td></tr>)}</tbody></table>}
        </Panel>
        <Panel icon={PiggyBank} title="AWS Budgets in this account" subtitle="AWS alert thresholds; Bedrock budgets show here" source="AWS Budgets">
          {bud.error ? <Empty title="Budgets unavailable" /> : !bud.data ? <Rows /> : !Array.isArray(bud.data) ? <Empty title="Budgets unavailable" detail={bud.data.error} /> : bud.data.length === 0 ? <Empty title="No budgets" detail="An AWS Budget filtered to Amazon Bedrock would give threshold alerts and appear here." /> : (
            <table className="tbl"><thead><tr><th scope="col">Name</th><th scope="col">Period</th><th scope="col" className="text-right">Limit</th><th scope="col" className="text-right">Actual</th><th scope="col" className="text-right">Forecast</th><th scope="col"><span className="inline-flex items-center gap-1"><Gauge size={11} aria-hidden /> Used</span></th></tr></thead><tbody>{bud.data.map((b) => { const pct = Number(b.actual) / Math.max(0.01, Number(b.limit)); return <tr key={b.name}><td>{b.name}</td><td>{b.unit}</td><td className="text-right tabular-nums">{fmtUsd(Number(b.limit))}</td><td className="text-right tabular-nums">{fmtUsd(Number(b.actual))}</td><td className="text-right tabular-nums">{fmtUsd(Number(b.forecast))}</td><td><UtilBar value={pct} label={`${b.name} budget used`} /></td></tr>; })}</tbody></table>
          )}
        </Panel>
      </div>
    </Page>
  );
}
