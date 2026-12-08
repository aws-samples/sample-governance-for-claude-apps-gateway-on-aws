import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import type { ColumnDef } from '@tanstack/react-table';
import { BarChart3, PieChart, Users } from 'lucide-react';
import { useApi, useUsageByUser, useUsageTimeline, useUsers, type UsageByUserResp, type UsersResp } from '@/lib/api';
import { CappedNote, StillReading } from '@/components/feedback';
import type { Traffic } from '@/lib/models';
import { useRange, rangeHours } from '@/lib/range';
import { keepRange } from '@/shell/nav';
import { Panel, Empty, Skeleton, PersonCell, Badge, KpiStrip, ViewToggle, type ViewMode } from '@/components/ui';
import { PEOPLE_SORT, RANK_BY, RANK_LABEL, RANK_NOUN, TOP_SIZES, Segmented, TopPeopleList, TopPeopleSkeleton, fmtShare, formatRank, rankPeople, type RankBy, type RankedPerson, type TopSize } from '@/components/TopPeople';
import { DataTable } from '@/components/DataTable';
import { Page } from '@/components/page';
import { C, ModelMixDonut, StackedTokens, zeroFill, type MixItem } from '@/components/charts';
import { modelColor } from '@/lib/colors';
import { fmtUsd, fmtCompact, fmtInt, fmtPct } from '@/lib/format';

const NO_TELEMETRY = 'Only clients that export telemetry through the gateway appear here.';
const Dot = ({ id }: { id: string }) => <span className="inline-block h-2 w-2 rounded-full mr-1.5 align-middle shrink-0" style={{ background: modelColor(id) }} aria-hidden />;

/** Usage: telemetry tokens, USD and sessions from Claude Code / Desktop, by model and by user (same queries as Cost and People). */
export function Usage() {
  const { range } = useRange();
  const hours = rangeHours(range);
  const bu = useUsageByUser();
  const tl = useUsageTimeline('model');
  // Same key the Models page uses (→ one request); requests = Σ byModel[].n.
  const tr = useApi<Traffic>('/monitoring/traffic');
  // Already fetched by the Sidebar for its People count → cached; joined by `sub` for the spend utilization colour.
  const us = useUsers();

  // Everyone in range, from the API's own totals (tokens by type are one query over everyone, not a per-person list).
  const totals = useMemo(() => {
    const t = bu.data?.totals;
    return { input: t?.byType?.input ?? 0, output: t?.byType?.output ?? 0, cacheRead: t?.byType?.cacheRead ?? 0, cacheCreation: t?.byType?.cacheCreation ?? 0, sessions: t?.sessions ?? 0 };
  }, [bu.data]);
  const totalCost = bu.data?.totals.cost ?? 0;
  const requests = useMemo(() => (tr.data?.byModel ?? []).reduce((a, m) => a + m.n, 0), [tr.data]);
  // Model mix = per-series sum of the same timeline that feeds "Tokens by model" (zero extra requests).
  const mix = useMemo<MixItem[]>(() => (tl.data?.series ?? []).map((id) => ({ id, label: id, value: (tl.data?.tokens ?? []).reduce((a, p) => a + Number(p[id] ?? 0), 0) })), [tl.data]);
  const mixTotal = mix.reduce((a, d) => a + d.value, 0);
  const tokenMix = [
    { name: 'input', value: totals.input, color: C.series[0] },
    { name: 'output', value: totals.output, color: C.series[1] },
    { name: 'cache read', value: totals.cacheRead, color: C.series[2] },
    { name: 'cache write', value: totals.cacheCreation, color: C.series[3] },
  ];
  const typeTotal = tokenMix.reduce((a, d) => a + d.value, 0);

  // The usage routes answer 200 with an `error` field when telemetry can't be read: that is "unavailable", never zero.
  const buDown = !!bu.error || !!bu.data?.error;
  const tlDown = !!tl.error || !!tl.data?.error;
  const ready = !!bu.data || !!bu.error;
  const kpi = (v: ReactNode) => (ready ? v : <Skeleton h={28} w={90} />);
  const trReady = !!tr.data || !!tr.error;

  return (
    <Page>
      <KpiStrip cells={[
        { label: 'Tokens', value: kpi(buDown ? '—' : <span title={fmtInt(bu.data?.totals.tokens)}>{fmtCompact(bu.data?.totals.tokens ?? 0)}</span>), sub: 'input, output and cache', hint: 'Input + output + cache read + cache write.' },
        { label: 'Requests', value: trReady ? (tr.error ? '—' : fmtInt(requests)) : <Skeleton h={28} w={90} />, sub: `last ${range}`, hint: '/v1/messages calls in the audit log.' },
        { label: 'Estimated spend', value: kpi(buDown ? '—' : fmtUsd(totalCost)), sub: 'client list-price estimate', hint: <>Client-reported USD at list price for the last {range}; not the invoice (→ <Link to="/spend/cost" className="text-accent">Cost &amp; invoice</Link>).</> },
        { label: 'Sessions', value: kpi(buDown ? '—' : fmtInt(totals.sessions)), sub: 'Claude Code and Desktop sessions', hint: 'claude_code.session.count over the selected range.' },
      ]} />

      <div className="grid gap-4 xl:grid-cols-3 items-start">
        {tlDown ? (
          <Panel icon={BarChart3} title="Tokens by model" className="xl:col-span-2" source="CloudWatch: claude_code.token.usage"><Empty title="Token telemetry unavailable" /></Panel>
        ) : !tl.data ? (
          <Panel icon={BarChart3} title="Tokens by model" subtitle="Stacked. Click a model to hide it." className="xl:col-span-2" source="CloudWatch: claude_code.token.usage"><Skeleton h={240} /></Panel>
        ) : (
          <StackedTokens icon={BarChart3} title="Tokens by model" className="xl:col-span-2" data={zeroFill(tl.data.tokens, tl.data.series)} keys={tl.data.series} step={tl.data.step} hours={hours}
            format={(v) => fmtCompact(v)} colorFor={(k) => modelColor(k)} source={`CloudWatch: claude_code.token.usage · step ${tl.data.step}s`} queries={tl.data.queries}
            emptyTitle="No telemetry datapoints in this range" emptyDetail={NO_TELEMETRY} legendPlacement="toolbar" />
        )}
        <Panel icon={PieChart} title="Model mix" subtitle="Tokens by model in the selected range" source="CloudWatch: claude_code.token.usage" note={bu.data?.note}>
          {tlDown ? <Empty title="Model mix unavailable" /> : !tl.data ? <Skeleton h={180} /> : mixTotal === 0 ? <Empty title="No tokens in this range" detail={NO_TELEMETRY} /> : (
            <>
              <ModelMixDonut items={mix} caption={`tokens, last ${range}`} size={150} format={(n) => fmtCompact(n)} />
              {typeTotal > 0 && (
                <div className="mt-4 grid grid-cols-4 gap-2 text-sm">
                  {tokenMix.map((d) => (
                    <div key={d.name} className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0"><span className="h-2 w-2 rounded-full shrink-0" style={{ background: d.color }} aria-hidden /><span className="text-fg-3 truncate">{d.name}</span></div>
                      <div className="mt-0.5 tabular-nums text-fg font-medium" title={fmtInt(d.value)}>{fmtCompact(d.value)}</div>
                      <div className="tabular-nums text-fg-3">{fmtPct(d.value, typeTotal)}</div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </Panel>
      </div>

      <TopPeoplePanel bu={bu} us={us} />
    </Page>
  );
}

/** One person's figures for the range, joined from telemetry (Usage) and the directory list (requests, spend meter). */
interface Figures extends Omit<RankedPerson, 'value'> { key: string; cost: number; tokens: number; sessions: number; requests: number; byModel: Record<string, { cost: number }> }
const figureOf = (f: Figures, by: RankBy) => (by === 'cost' ? f.cost : by === 'tokens' ? f.tokens : by === 'sessions' ? f.sessions : f.requests);

/** Everyone, once: telemetry rows and directory rows matched by sub (or email for telemetry that carried no sub). */
function joinFigures(bu: UsageByUserResp | undefined, us: UsersResp | undefined): Figures[] {
  const out = new Map<string, Figures>(), byEmail = new Map<string, string>();
  const dir = us ? new Set(us.users.map((u) => u.sub)) : null;
  const dirEmail = us ? new Set(us.users.map((u) => u.email).filter(Boolean) as string[]) : null;
  const spend = new Map((us?.users ?? []).map((u) => [u.sub, u.spend]));
  const blank = (sub: string | null, email: string | null): Figures => {
    const sp = sub ? spend.get(sub) : undefined;
    return { key: sub ?? email ?? '?', sub, email, cost: 0, tokens: 0, sessions: 0, requests: 0, byModel: {}, inDirectory: dir ? (!!sub && dir.has(sub)) || (!!email && !!dirEmail?.has(email)) : null, monthToDate: sp?.monthToDate ?? null, cap: sp?.cap ?? null, utilization: sp?.utilization ?? null };
  };
  const get = (sub: string | null, email: string | null) => {
    const k = sub ?? (email ? byEmail.get(email) ?? email : '?');
    let f = out.get(k);
    if (!f) { f = blank(sub, email); out.set(k, f); if (email) byEmail.set(email, k); }
    return f;
  };
  for (const u of us?.users ?? []) { const f = get(u.sub, u.email); f.requests = u.activity?.requests ?? 0; }
  for (const o of us?.orphans ?? []) { const f = get(o.sub, o.email); f.requests = o.requests ?? 0; f.inDirectory = false; }
  for (const u of bu?.users ?? []) {
    const f = u.sub ? get(u.sub, u.email) : get(byEmail.get(u.email ?? '') ?? null, u.email);
    f.cost += u.cost; f.tokens += u.tokens.total; f.sessions += u.sessions;
    for (const [m, v] of Object.entries(u.byModel)) (f.byModel[m] ??= { cost: 0 }).cost += v.cost;
  }
  return [...out.values()];
}

const isRank = (v: string | null): v is RankBy => (RANK_BY as string[]).includes(v ?? '');
const isTop = (v: number): v is TopSize => (TOP_SIZES as readonly number[]).includes(v);

/**
 * Top people (Usage): everyone with telemetry in the range, ranked by estimated spend, tokens, requests or sessions,
 * top 10 / 25 / 50 (chart) or everyone (table). Choices live in the URL (?rank=&top=), so a shared link opens the same
 * view. "See all" opens People sorted the same way, with that column shown.
 */
function TopPeoplePanel({ bu, us }: { bu: ReturnType<typeof useUsageByUser>; us: ReturnType<typeof useUsers> }) {
  const { range } = useRange();
  const { search, hash } = useLocation();
  const [sp, setSp] = useSearchParams();
  const rank: RankBy = isRank(sp.get('rank')) ? (sp.get('rank') as RankBy) : 'cost';
  const top: TopSize = isTop(Number(sp.get('top'))) ? (Number(sp.get('top')) as TopSize) : 10;
  const [view, setView] = useState<ViewMode>('chart');
  // A new ranking starts the table at page 1 under its own sort.
  const setParam = (k: 'rank' | 'top', v: string, def: string) => setSp((prev) => { const n = new URLSearchParams(prev); if (v === def) n.delete(k); else n.set(k, v); if (k === 'rank') { n.delete('sort'); n.delete('page'); } return n; }, { replace: true });
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { if (hash === '#top-people') ref.current?.scrollIntoView({ block: 'start' }); }, [hash]);

  const figures = useMemo(() => joinFigures(bu.data, us.data), [bu.data, us.data]);
  const ranked = useMemo(() => rankPeople(figures.map((f) => ({ ...f, value: figureOf(f, rank) }))), [figures, rank]);
  const total = rank === 'cost' ? bu.data?.totals.cost ?? 0 : rank === 'tokens' ? bu.data?.totals.tokens ?? 0 : rank === 'sessions' ? bu.data?.totals.sessions ?? 0 : ranked.reduce((a, r) => a + r.value, 0);
  const telemetry = rank !== 'requests';
  const src = telemetry ? bu : us;
  const loading = !src.data && !src.error;
  const failed = telemetry ? (bu.error ?? (bu.data?.error ? new Error(bu.data.error) : null)) : us.error;
  const allHref = keepRange(`/access/people?sort=-${PEOPLE_SORT[rank]}`, search);
  const personHref = (sub: string) => keepRange(`/access/people/${encodeURIComponent(sub)}`, search);
  const options = RANK_BY.map((id) => ({ id, label: RANK_LABEL[id], disabled: id === 'requests' && us.error ? "The audit log or the directory couldn't be read, so requests per person aren't known." : undefined }));

  const cols = useMemo<ColumnDef<RankedPerson & Figures, unknown>[]>(() => {
    const num = (id: RankBy, title: string) => ({
      id, header: () => <span className="block text-right" title={title}>{RANK_LABEL[id]}</span>, accessorFn: (r: Figures) => figureOf(r, id) || undefined, sortUndefined: 'last' as const,
      cell: ({ row: { original: r } }: { row: { original: Figures } }) => <span className={`block text-right tabular-nums${id === rank ? ' font-medium text-fg' : ''}`} title={id === 'tokens' ? fmtInt(r.tokens) : undefined}>{figureOf(r, id) ? formatRank(id, figureOf(r, id)) : '—'}</span>,
    });
    return [
      { id: 'user', header: 'Person', accessorFn: (r) => r.email ?? r.sub ?? '', cell: ({ row: { original: r } }) => (
        <span className="flex items-center gap-2 min-w-0">
          {r.sub ? <Link to={personHref(r.sub)} className="hover:underline min-w-0"><PersonCell email={r.email} sub={r.sub} /></Link> : <PersonCell email={r.email} sub={r.sub} />}
          {r.inDirectory === false && <Badge sev="off" className="shrink-0">Not in directory</Badge>}
        </span>
      ) },
      num('cost', 'Client list-price estimate, selected range'), num('tokens', 'input + output + cache read + cache write'), num('sessions', 'claude_code.session.count, selected range'), num('requests', 'Model requests in the audit log, selected range'),
      { id: 'share', header: () => <span className="block text-right" title={`Share of all ${RANK_NOUN[rank]} in the selected range`}>Share</span>, accessorFn: (r) => (total ? figureOf(r, rank) / total : 0), cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums text-fg-2">{fmtShare(figureOf(r, rank), total)}</span> },
      { id: 'mtd', header: () => <span className="block text-right" title="Gateway spend meter this month, against the cap that applies">Spend MTD / cap</span>, accessorFn: (r) => r.monthToDate ?? undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums text-fg-2">{r.monthToDate == null ? '—' : `${fmtUsd(r.monthToDate)} / ${r.cap == null ? '—' : fmtUsd(r.cap)}`}</span> },
      { id: 'models', header: 'Top models', accessorFn: (r) => Object.keys(r.byModel).length || undefined, enableSorting: false, cell: ({ row: { original: r } }) => {
        const ms = Object.entries(r.byModel).sort((a, b) => b[1].cost - a[1].cost).slice(0, 3);
        return ms.length ? <div className="flex flex-wrap gap-1">{ms.map(([m, v]) => <span key={m} title={`${fmtUsd(v.cost)} on ${m} (tokens by model are on the person's page)`}><Badge sev="off" mono><Dot id={m} />{m}</Badge></span>)}</div> : <span className="text-fg-3 text-xs">—</span>;
      } },
    ];
  }, [rank, total, search]); // personHref depends only on `search`

  const showSelect = (
    <select aria-label="Show" value={top} onChange={(e) => setParam('top', e.target.value, '10')} className="h-8 md:h-7 rounded-ctl border border-line bg-panel px-2 text-sm text-fg">
      {TOP_SIZES.map((n) => <option key={n} value={n}>Top {n}</option>)}
    </select>
  );
  const chart = <TopPeopleList ranked={ranked} by={rank} top={top} total={total} personHref={personHref} allHref={allHref} />;
  const empty = <Empty title={telemetry ? 'No telemetry in this range' : 'No requests in this range'} detail={telemetry ? NO_TELEMETRY : 'Model requests by people in the directory and in the audit log.'} />;
  return (
    <section id="top-people" ref={ref} className="scroll-mt-4">
      <Panel icon={Users} title="Top people" subtitle={`Everyone, ranked · last ${range}`} source={telemetry ? 'CloudWatch: claude_code.cost.usage · token.usage · session.count' : 'Audit log: /v1/messages requests'} queries={telemetry ? bu.data?.queries : us.data?.queries}
        note="Exact: every person with telemetry in the range is counted (asked in parts when CloudWatch would cut an answer at 500 series)."
        // From 768 px the controls sit in the header; below that, in a row under it (the title keeps its room).
        right={(
          <div className="hidden md:flex flex-wrap items-center justify-end gap-2">
            <span className="hidden xl:inline text-xs text-fg-3">Rank by</span>
            <Segmented<RankBy> ariaLabel="Rank by" options={options} value={rank} onChange={(v) => setParam('rank', v, 'cost')} />
            {view === 'chart' && showSelect}
            <ViewToggle value={view} onChange={setView} ariaLabel="Top people view" />
            <Link to={keepRange('/clients/apps', search)} className="hidden xl:inline text-accent whitespace-nowrap">Clients seen →</Link>
          </div>
        )}>
        <div className="md:hidden flex flex-wrap items-center gap-2 pb-3">
          <select aria-label="Rank by" value={rank} onChange={(e) => setParam('rank', e.target.value, 'cost')} className="h-8 rounded-ctl border border-line bg-panel px-2 text-sm text-fg">
            {options.map((o) => <option key={o.id} value={o.id} disabled={!!o.disabled}>Rank by: {o.label}</option>)}
          </select>
          {showSelect}
        </div>
        {failed ? <Empty title={telemetry ? 'Usage by person unavailable' : 'Requests per person unavailable'} detail="The API could not read this data; it fills in once AWS access is restored." />
          : loading ? <><StillReading reason={src.failureReason} /><TopPeopleSkeleton /></>
          : (
            <>
              {telemetry && <CappedNote capped={bu.data?.telemetryCapped} />}
              {ranked.length === 0 ? empty : view === 'table' ? (
                <>
                  <div className="md:hidden">{chart}</div>
                  <div className="hidden md:block">
                    <DataTable<RankedPerson & Figures> id="usage-top" urlState="" columnChooser data={ranked} columns={cols} defaultSort={{ id: rank, desc: true }} rowId={(r) => r.key} empty={empty} />
                  </div>
                </>
              ) : chart}
            </>
          )}
      </Panel>
    </section>
  );
}
