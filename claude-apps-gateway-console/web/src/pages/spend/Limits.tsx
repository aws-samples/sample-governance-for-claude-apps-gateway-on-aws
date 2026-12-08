// Spend limits: four facts, spend against caps as the main list
// (pills with counts + search + Export CSV), the caps and their recent changes on the right. The period (daily /
// weekly / monthly) drives every number, so it sits in the header; there is no time range here.
// - ≥1280: list + 340 px right column; both scroll inside the viewport (Fill / Scroll), so the page is one screen.
// - 1024: list full width; Caps and Recent changes are a two-column band under it; short card labels.
// - 768: cards 2×2; the table keeps Person | Spend · cap | Used | ⋯; Export moves into ⋯.
// - <768: row cards, the filter as a select with counts, search and Export behind buttons, collapsed sections.
// The list pages, sorts and searches on the API, which walks every gateway page (cached a minute) for totals and
// counts. Period, filter, search, page and sort live in the URL, and so do the side panels.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { ColumnDef } from '@tanstack/react-table';
import { AlertTriangle, Search } from 'lucide-react';
import { useEffectiveSpend, useQuotaAudit, useQuotas, useUsers, type AuditKind, type EffectiveSpendRow, type Period, type QuotasResp, type SpendFilter, type SpendSort } from '@/lib/api';
import { exportSpendCsv, money, useViewOnly } from '@/lib/caps';
import { useGroups, type CapTarget } from '@/lib/groups';
import { errorText } from '@/components/feedback';
import { Avatar, Badge, InfoHint, KV, Mono, Panel, Pills, Rows, Seg, Skeleton, StateChip, UtilBar, Unavailable, cn } from '@/components/ui';
import { DataTable } from '@/components/DataTable';
import { Fill, Scroll } from '@/components/layout';
import { Menu } from '@/components/Menu';
import { Page } from '@/components/page';
import { SETCAP_KEY, SetCapSheet, type SetCapHeld } from '@/components/people/SetCapSheet';
import { dropResume, peekResume } from '@/lib/resume';
import { AllCapsSheet, capAmount, capFacts, capMenu, sortCaps, type CapRowActions } from './limits/AllCaps';
import { CapHistorySheet, type HistoryState } from './limits/CapHistory';
import { CapSettingsSheet } from './limits/CapSettings';
import { ACCESS_LABEL } from '@shared/access';
import { capFrom, describeChange, emailLookup, linkBtn, measurable, OUTLINE, PERIOD_NOUN, plural, rowMenu, shortName, useBreakpoint, useRemoveCap, VIEWER, whenShort, type RowActions } from './limits/shared';

export { describeChange } from './limits/shared';

const PERIODS: Array<{ id: Period; label: string }> = [{ id: 'daily', label: 'Daily' }, { id: 'weekly', label: 'Weekly' }, { id: 'monthly', label: 'Monthly' }];
const isPeriod = (s: string | null): s is Period => s === 'daily' || s === 'weekly' || s === 'monthly';
const FILTERS: SpendFilter[] = ['all', 'capped', 'near', 'none', 'suspended'];
const FILTER_LABEL: Record<SpendFilter, string> = { all: 'All', capped: 'Capped', near: 'At 75%+', none: 'No cap', suspended: 'Suspended' };
const NOBODY: Record<SpendFilter, string> = { all: 'Nobody', capped: 'Nobody with a cap', near: 'Nobody at 75% of a cap or more', none: 'Nobody without a cap', suspended: 'Nobody suspended' };
const isFilter = (s: string | null): s is SpendFilter => !!s && (FILTERS as string[]).includes(s);
const SORTS: SpendSort[] = ['spend_desc', 'spend_asc', 'used_desc', 'used_asc', 'cap_desc', 'cap_asc', 'name_asc', 'name_desc'];
const SORT_LABEL: Record<string, string> = { spend: 'spend', used: 'share of cap', cap: 'cap', name: 'name' };
const COL_SORT: Record<string, string> = { person: 'name', spend: 'spend', cap: 'cap', used: 'used' };
const PAGE = 25;
const PRIMARY = 'inline-flex h-8 items-center gap-1.5 rounded-ctl bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50';
const RAIL_CAPS = 8;
const CAPS_FIRST = "Caps couldn't be read, so the panel can't show what a cap would change. Retry first.";
const hhmm = (ms: number | undefined) => (ms ? new Date(ms).toISOString().slice(11, 16) + ' UTC' : null);

export function Limits() {
  const bp = useBreakpoint();
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const period: Period = isPeriod(sp.get('period')) ? (sp.get('period') as Period) : 'monthly';
  const filter: SpendFilter = isFilter(sp.get('show')) ? (sp.get('show') as SpendFilter) : 'all';
  const sort: SpendSort = (SORTS as string[]).includes(sp.get('sort') ?? '') ? (sp.get('sort') as SpendSort) : 'spend_desc';
  const page = Math.max(1, Number(sp.get('page')) || 1);
  const q = sp.get('q') ?? '';
  /** Change URL state. List changes go back to page 1; opening a panel pushes a history entry so Back closes it. */
  const setParams = (patch: Record<string, string | null>, opts: { push?: boolean } = {}) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) { if (v == null || v === '') n.delete(k); else n.set(k, v); }
    setSp(n, { replace: !opts.push });
  };
  const setPeriod = (p: Period) => setParams({ period: p === 'monthly' ? null : p, page: null });
  const setFilter = (f: SpendFilter) => setParams({ show: f === 'all' ? null : f, page: null });

  // Search: typed here, debounced into the URL (and so into the API query).
  const [qText, setQText] = useState(q);
  useEffect(() => { setQText(q); }, [q]);
  useEffect(() => { if (qText.trim() === q) return; const t = setTimeout(() => setParams({ q: qText.trim() || null, page: null }), 300); return () => clearTimeout(t); }, [qText]); // eslint-disable-line react-hooks/exhaustive-deps
  const [searchOpen, setSearchOpen] = useState(!!q);

  const d = useQuotas();
  const eff = useEffectiveSpend({ period, page, limit: PAGE, sort, q: q || undefined, filter });
  // A bulk change to many people is one row (group), not one per person.
  const recent = useQuotaAudit({ limit: 6, head: true, group: true });
  const groups = useGroups();
  const people = useUsers();
  const viewOnly = useViewOnly();
  const data = d.data;
  const writable = !!data?.writable && !viewOnly;
  const directory = useMemo(() => people.data?.users ?? [], [people.data]);
  const limits = data?.limits;
  const mode: 'min' | 'max' = data?.groupLimitMode === 'max' ? 'max' : 'min';
  const effOk = !!eff.data && eff.data.available !== false;
  const rows = useMemo(() => (effOk ? eff.data!.rows : []), [effOk, eff.data]);
  const emailOf = useMemo(() => emailLookup(directory, rows), [directory, rows]);

  /* ---------- panels in the URL ---------- */
  const historyOpen = sp.has('history');
  const history: HistoryState = { who: sp.get('history') ?? '', action: (['set', 'changed', 'removed'].includes(sp.get('haction') ?? '') ? sp.get('haction') : 'all') as 'all' | AuditKind, period: isPeriod(sp.get('hperiod')) ? (sp.get('hperiod') as Period) : null, page: Number(sp.get('hpage')) || null, entry: sp.get('hentry') };
  const openHistory = (who: string | null, entry?: string) => setParams({ history: who ?? '', hentry: entry ?? null, hpage: null, haction: null, hperiod: null, caps: null, settings: null }, { push: !historyOpen });
  const onHistory = (patch: Partial<HistoryState>) => {
    const m: Record<string, string | null> = {};
    if ('who' in patch) m.history = patch.who ?? '';
    if ('action' in patch) m.haction = patch.action === 'all' ? null : patch.action ?? null;
    if ('period' in patch) m.hperiod = patch.period ?? null;
    if ('page' in patch) m.hpage = patch.page && patch.page > 1 ? String(patch.page) : null;
    if ('entry' in patch) m.hentry = patch.entry ?? null;
    setParams(m);
  };
  const closePanels = () => setParams({ history: null, hentry: null, hpage: null, haction: null, hperiod: null, caps: null, settings: null, 'caps-page': null, 'caps-sort': null, 'caps-q': null, 'caps-rows': null, 'caps-scope': null });
  const capsOpen = sp.get('caps') === 'all';
  const settingsOpen = sp.get('settings') === '1';

  /* ---------- Set a cap / Remove ---------- */
  // Reopened with what was typed when the session timed out while Set a cap was open (14).
  const [cap, setCap] = useState<null | { initial: CapTarget & { period: Period; text?: string }; lock: boolean; resumed?: boolean }>(() => {
    const h = peekResume<SetCapHeld>(SETCAP_KEY);
    if (!h) return null;
    const t: CapTarget = h.scope === 'user' ? { scope: 'user', users: h.users } : h.scope === 'rbac_group' ? { scope: 'rbac_group', group: h.group } : { scope: 'organization' };
    return { initial: { ...t, period: h.period, text: h.text }, lock: h.lock, resumed: true };
  });
  useEffect(() => { if (cap?.resumed) dropResume(SETCAP_KEY); }, [cap?.resumed]);
  const groupNames = useMemo(() => [...new Set([...(groups.data?.groups ?? []).map((g) => g.name), ...(limits ?? []).filter((l) => l.scope.type === 'rbac_group').map((l) => l.scope.rbac_group_id ?? '')])].filter(Boolean).sort(), [groups.data, limits]);
  const removeCap = useRemoveCap({ limits, period, mode, onViewChange: openHistory });
  const actions: RowActions = {
    change: (r) => setCap({ initial: { scope: 'user', users: [r.userId], period }, lock: true }),
    remove: (r) => { void removeCap({ kind: 'user', sub: r.userId, email: r.email, groups: r.groups, spendUsd: r.spendUsd }); },
    changeGroup: (g) => setCap({ initial: { scope: 'rbac_group', group: g, period }, lock: true }),
    changeOrg: () => setCap({ initial: { scope: 'organization', period }, lock: true }),
    history: (who) => openHistory(who),
    open: (r) => navigate(`/access/people/${encodeURIComponent(r.userId)}`),
  };
  const capActions: CapRowActions = {
    change: (l) => setCap({ initial: l.scope.type === 'user' ? { scope: 'user', users: [l.scope.user_id ?? ''], period: l.period } : l.scope.type === 'rbac_group' ? { scope: 'rbac_group', group: l.scope.rbac_group_id ?? '', period: l.period } : { scope: 'organization', period: l.period }, lock: true }),
    remove: (l) => {
      const row = rows.find((r) => r.userId === l.scope.user_id);
      const u = directory.find((x) => x.sub === l.scope.user_id);
      const t = l.scope.type === 'user' ? { kind: 'user' as const, sub: l.scope.user_id ?? '', email: u?.email ?? row?.email ?? null, groups: row?.groups ?? u?.groups ?? [], spendUsd: l.period === period ? row?.spendUsd ?? null : null }
        : l.scope.type === 'rbac_group' ? { kind: 'rbac_group' as const, group: l.scope.rbac_group_id ?? '', members: directory.filter((x) => x.groups.includes(l.scope.rbac_group_id ?? '')).length } : { kind: 'organization' as const };
      void removeCap(t, l.period);
    },
    history: (who) => openHistory(who || null),
  };
  const openSetCap = () => setCap({ initial: { scope: 'user', users: [], period }, lock: false });

  /* ---------- page states ---------- */
  const unknown = data?.meter?.unknownRateModels ?? [];
  const capsFailed = !!d.error && !data;
  const setCapWhy = data && !writable ? VIEWER : capsFailed ? CAPS_FIRST : null;
  const retryCaps = <button type="button" className="text-accent" onClick={() => { void d.refetch(); }}>Retry</button>;
  const setCapBtn = (
    <span className="inline-flex flex-col items-end gap-0.5">
      <button type="button" className={PRIMARY} disabled={!writable} aria-describedby={setCapWhy ? 'set-cap-why' : undefined} onClick={openSetCap}>Set a cap</button>
      {setCapWhy && <span id="set-cap-why" className="text-xs text-fg-3">{setCapWhy}</span>}
    </span>
  );
  const actionsBar = <><Seg ariaLabel="Period" options={PERIODS} value={period} onChange={setPeriod} />{setCapBtn}</>;

  if (data && data.available === false) {
    return (
      <Page>
        <Unavailable title="Live caps unavailable" reason={data.reason} message={data.message} hint={data.hint}
          action={<span className="flex flex-wrap items-center gap-3"><button type="button" className="text-accent" onClick={() => { void d.refetch(); void eff.refetch(); }}>Retry</button><span className="text-xs text-fg-3">Still shown below: the configured facts (default cap for new people, group mode, if tracking fails).</span></span>} />
        <div className="grid gap-3 grid-cols-2 lg:grid-cols-4"><NewPeopleFact d={data} short={bp.phone} onOpen={() => setParams({ settings: '1' }, { push: true })} /></div>
        <ConfiguredPanel d={data} />
        <CapSettingsSheet key={settingsOpen ? 'open' : 'closed'} open={settingsOpen} onClose={closePanels} d={data} writable={writable} />
      </Page>
    );
  }

  const short = bp.phone || (!bp.narrow && !bp.wide);
  const totals = effOk ? eff.data!.totals : undefined;
  const counts = effOk ? eff.data!.counts : undefined;
  const total = effOk ? eff.data!.total ?? rows.length : 0;
  const capsTotal = data?.summary ? data.summary.organization + data.summary.groups + data.summary.users : null;
  /** "3,629", or "1,000+" when the read stopped at its limit: the same figure as the Caps fact. */
  const capsLabel = capsTotal == null ? '' : `${capsTotal.toLocaleString('en-US')}${data?.truncated ? '+' : ''}`;
  const periodCaps = sortCaps((limits ?? []).filter((l) => l.period === period), directory);
  const sk = <Skeleton h={24} w={110} />;
  const refreshFailed = !!d.error && !!data;
  const exportNow = () => { void exportSpendCsv({ period, filter, q: q || undefined, sort }, total); };
  const nothingToExport = effOk && total === 0;

  /* ---------- the four facts ---------- */
  const facts = (
    <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
      <Fact label={`Spent ${PERIOD_NOUN[period]}`} shortLabel={`Spent · ${period === 'daily' ? 'today' : period === 'weekly' ? 'week' : 'month'}`} short={short}
        value={totals ? money(totals.spentUsd) : eff.error || (eff.data && !effOk) ? '—' : sk}
        sub={totals ? `${plural(totals.people, 'person', 'people')}${eff.data?.truncated ? '+' : ''} · meter estimate` : undefined} subShort={totals ? plural(totals.people, 'person', 'people') : undefined}
        hint={<>Sum of everyone&apos;s metered spend for the {period} period (every page of the gateway&apos;s <span className="font-mono">spend_limits/effective</span>, cached a minute): USD estimated from token counts at the meter&apos;s rates, not the invoice.</>} />
      <Fact label="At 75% of a cap or more" shortLabel="At 75%+" short={short}
        value={totals ? <span className={totals.near > 0 ? 'text-warn' : undefined}>{totals.near.toLocaleString('en-US')}</span> : eff.error || (eff.data && !effOk) ? '—' : sk}
        sub={totals ? (totals.highest ? `highest: ${shortName(totals.highest)} ${Math.round((totals.highest.utilization ?? 0) * 100)}%` : 'nobody has a cap') : undefined}
        subShort={totals ? (totals.highest ? `highest ${Math.round((totals.highest.utilization ?? 0) * 100)}%` : 'no caps') : undefined}
        hint="People whose spend this period is at least 75% of the cap that applies to them. Suspended people and $0 caps aren't counted. Claude Code warns people at 75% and 95%." />
      <Fact label="Caps" shortLabel="Caps" short={short} value={capsTotal != null ? `${capsTotal.toLocaleString('en-US')}${data?.truncated ? '+' : ''}` : capsFailed ? '—' : sk}
        sub={data?.summary ? [data.summary.users && plural(data.summary.users, 'person', 'people'), data.summary.groups && plural(data.summary.groups, 'group'), data.summary.organization && 'org'].filter(Boolean).join(' · ') || 'none' : capsFailed ? "couldn't read caps" : undefined}
        hint={<><div>Every cap the gateway enforces, all periods (the full list, not what&apos;s on screen). With several group caps, the {mode === 'min' ? 'lowest' : 'highest'} applies (group mode {mode}).</div>{data?.blockedMessage && <div>Blocked message (with 429 billing_error): &ldquo;{data.blockedMessage}&rdquo;</div>}</>} />
      {data ? <NewPeopleFact d={data} short={short} onOpen={() => setParams({ settings: '1' }, { push: true })} /> : <Fact label="New people get" shortLabel="New people" short={short} value={capsFailed ? '—' : sk} />}
    </div>
  );

  /* ---------- spend against caps ---------- */
  const pills = <Pills<SpendFilter> ariaLabel="Show people" value={filter} onChange={setFilter} className="flex-nowrap" options={FILTERS.map((f) => ({ id: f, label: FILTER_LABEL[f], count: counts?.[f] }))} />;
  const exportItem = { id: 'export', label: 'Export CSV', onSelect: exportNow, disabled: nothingToExport ? 'Nothing matches, so there is nothing to export.' : false as const };
  const toolbar = bp.phone ? (
    <div className="flex items-center gap-2">
      <label className="inline-flex min-w-0 items-center gap-1.5 text-sm text-fg-2">Show:
        <select aria-label="Show people" value={filter} onChange={(e) => setFilter(e.target.value as SpendFilter)} className="min-w-0 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg">
          {FILTERS.map((f) => <option key={f} value={f}>{FILTER_LABEL[f]}{counts ? ` ${counts[f].toLocaleString('en-US')}` : ''}</option>)}
        </select></label>
      <button type="button" aria-label="Search people" aria-expanded={searchOpen} onClick={() => setSearchOpen((o) => !o)} className="ml-auto grid h-8 w-8 place-items-center rounded-ctl border border-line text-fg-2 hover:text-fg"><Search size={14} aria-hidden /></button>
      <Menu icon align="right" label="More actions" items={[exportItem]} />
    </div>
  ) : null;
  const searchBox = (
    <input aria-label="Search people" value={qText} onChange={(e) => setQText(e.target.value)} placeholder={totals ? `Search ${totals.people.toLocaleString('en-US')} people…` : 'Search people…'}
      className={cn('rounded-ctl border border-line bg-panel-2 px-2 py-1 text-sm text-fg outline-none focus:border-accent', bp.phone ? 'w-full' : bp.narrow ? 'w-36' : 'w-48')} />
  );
  const headRight = bp.phone ? undefined : (
    <span className="flex items-center gap-2">
      {searchBox}
      {bp.narrow ? <Menu icon align="right" label="More actions" items={[exportItem]} />
        : <button type="button" onClick={exportNow} disabled={nothingToExport} title={nothingToExport ? 'Nothing matches, so there is nothing to export.' : undefined} className={OUTLINE}>Export CSV</button>}
    </span>
  );
  const effBody: ReactNode = (() => {
    if (eff.error && !eff.data) return <Unavailable title="Spend to date unavailable" message={errorText(eff.error)} action={<button type="button" className="text-accent" onClick={() => { void eff.refetch(); }}>Retry</button>} />;
    if (!eff.data) return <div aria-busy aria-label="Loading spend"><Rows n={8} /></div>;
    if (!effOk) return <Unavailable title="Spend to date unavailable" reason={eff.data.reason} message={eff.data.message} hint={eff.data.hint} action={<button type="button" className="text-accent" onClick={() => { void eff.refetch(); }}>Retry</button>} />;
    if (!rows.length) {
      const allN = totals?.people ?? 0;
      if (!allN) return <p className="rounded-ctl border border-dashed border-line-strong px-4 py-3 text-sm text-fg-2">Nobody to show: the directory is empty and no spend was recorded {PERIOD_NOUN[period]}.</p>;
      return (
        <p className="rounded-ctl border border-dashed border-line-strong px-4 py-3 text-center text-sm text-fg-2">
          {NOBODY[filter]}{q ? <> matches &ldquo;{q}&rdquo;</> : ' right now'}.{' '}
          {q && <button type="button" className="text-accent hover:underline" onClick={() => { setQText(''); setParams({ q: null, page: null }); }}>Clear search</button>}
          {q && filter !== 'all' && ' · '}
          {filter !== 'all' && <button type="button" className="text-accent hover:underline" onClick={() => setParams({ show: null, q: null, page: null })}>Show all {allN.toLocaleString('en-US')}</button>}
        </p>
      );
    }
    return bp.phone
      ? <SpendCards rows={rows} writable={writable} actions={actions} page={(eff.data.page ?? 1) - 1} total={total} onPage={(p) => setParams({ page: p > 0 ? String(p + 1) : null })} loading={eff.isPlaceholderData || eff.isFetching} />
      : <SpendTable rows={rows} writable={writable} actions={actions} compact={bp.narrow} total={total} page={(eff.data.page ?? 1) - 1} sort={sort} onSort={(s) => setParams({ sort: s === 'spend_desc' ? null : s, page: null })} onPage={(p) => setParams({ page: p > 0 ? String(p + 1) : null })} loading={eff.isPlaceholderData || eff.isFetching} />;
  })();
  const spendPanel = (
    <Panel title="Spend against caps" right={headRight} source="Everyone in the directory, plus anyone else with spend · gateway admin API · GET /v1/organizations/spend_limits/effective (every page, cached a minute)" className="min-w-0">
      <div className={cn('min-w-0', bp.wide && 'flex min-h-0 flex-1 flex-col')}>
        {toolbar}
        {bp.phone && searchOpen && <div className="mt-2">{searchBox}</div>}
        {!bp.phone && <div className="mb-3 -mx-1 overflow-x-auto px-1 pb-0.5">{pills}</div>}
        {eff.error && eff.data && effOk && (
          <p role="alert" className="mb-2 rounded-ctl border border-line border-l-[3px] border-l-bad px-3 py-1.5 text-xs text-fg-2"><b className="font-semibold text-fg">Couldn&apos;t refresh.</b> Showing data from {hhmm(eff.dataUpdatedAt) ?? 'earlier'} · <span className="font-mono">{errorText(eff.error)}</span> <button type="button" className="text-accent" onClick={() => { void eff.refetch(); }}>Retry</button></p>
        )}
        {eff.data?.truncated && <p className="mb-2 text-xs text-fg-3">Totals cover the first {totals?.people.toLocaleString('en-US')} people the gateway returned; past its page limit the walk stops.</p>}
        <div className={cn('min-w-0', bp.phone && 'mt-3', bp.wide && 'flex min-h-0 flex-1 flex-col')}>{effBody}</div>
      </div>
    </Panel>
  );

  /* ---------- caps and recent changes ---------- */
  const firstRun = !!data && (limits?.length ?? 0) === 0;
  const capsBody = capsFailed ? (
    <Unavailable title="Caps unavailable" message={errorText(d.error)} hint="Spend to date and the change history are read separately and still show." action={retryCaps} />
  ) : !data ? <Rows n={5} /> : firstRun ? (
    <div className="space-y-2 rounded-ctl border border-dashed border-line-strong px-4 py-3 text-sm text-fg-2">
      <p><b className="font-semibold text-fg">No caps yet.</b> Everyone can spend without limit. New people invited from the Admin Center get {data.defaultMonthlyCapUsd == null ? 'no cap' : `${money(data.defaultMonthlyCapUsd)} / month`}.</p>
      <button type="button" className={PRIMARY} disabled={!writable} title={!writable ? VIEWER : undefined} onClick={openSetCap}>Set a cap</button>
    </div>
  ) : !periodCaps.length ? (
    <p className="text-sm text-fg-2">No {period} caps. {plural(limits!.length, 'cap')} for other periods.</p>
  ) : (
    <>
      <table className="tbl dense" aria-label={`Caps · ${period}`}>
        <thead><tr><th scope="col">Applies to</th><th scope="col" className="text-right">{PERIODS.find((p) => p.id === period)!.label}</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{periodCaps.slice(0, RAIL_CAPS).map((l) => { const f = capFacts(l, directory); return (
          <tr key={l.id}>
            <td className="w-full max-w-0"><div className="truncate text-fg" title={f.name}>{f.name || <Mono>{l.scope.user_id ?? ''}</Mono>}</div><div className="truncate text-xs text-fg-3">{f.scope}{f.note ? ` · ${f.note}` : ''}</div></td>
            <td className="whitespace-nowrap text-right tabular-nums">{capAmount(l)}</td>
            <td className="w-8 text-right"><Menu icon align="right" label={`Cap actions for ${f.name || 'cap'}`} header={`${f.name} · ${l.period} ${capAmount(l)}`} items={capMenu(l, directory, writable, capActions)} /></td>
          </tr>
        ); })}</tbody>
      </table>
      {periodCaps.length > RAIL_CAPS && <p className="pt-2 text-xs text-fg-3">+ {(periodCaps.length - RAIL_CAPS).toLocaleString('en-US')} more · organization, then groups by size, then people</p>}
    </>
  );
  const allCapsLink = data && (limits?.length ?? 0) > 0 && <button type="button" className={linkBtn} onClick={() => setParams({ caps: 'all' }, { push: true })}>All {(limits?.length ?? 0).toLocaleString('en-US')}{data.truncated ? '+' : ''} caps →</button>;
  // The panel reads only the newest few (no total); the link says how many when it is known.
  const recentTotal = recent.data?.total ?? null;
  const recentAny = !!recent.data?.rows.length;
  const recentBody = recent.error && !recent.data ? (
    <div role="alert" className="text-sm text-fg-2"><p>Couldn&apos;t load the change history.</p><p className="break-words font-mono text-xs">{errorText(recent.error)}</p><button type="button" className="text-accent" onClick={() => { void recent.refetch(); }}>Retry</button></div>
  ) : !recent.data ? <Rows n={4} /> : recent.data.available === false ? (
    <Unavailable title="Change history unavailable" reason={recent.data.reason} message={recent.data.message} action={<button type="button" className="text-accent" onClick={() => { void recent.refetch(); }}>Retry</button>} />
  ) : !recent.data.rows.length ? (
    <p className="text-sm text-fg-2">No cap changes recorded yet. <button type="button" className="text-accent hover:underline disabled:text-fg-3 disabled:no-underline" disabled={!writable} title={!writable ? VIEWER : undefined} onClick={openSetCap}>Set a cap</button> to start the history.</p>
  ) : (
    <ol aria-label="Recent changes" className="divide-y divide-line/60">{recent.data.rows.slice(0, 6).map((r) => { const c = describeChange(r, emailOf); const at = r.created_at ?? r.at; return (
      <li key={String(r.id)} className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 py-2 text-sm">
        <span className="pt-0.5 text-xs tabular-nums text-fg-3">{whenShort(at)}</span>
        <button type="button" className="min-w-0 text-left hover:text-accent" onClick={() => openHistory(null, String(r.id))}><div className="line-clamp-2 break-words text-fg-2" title={typeof c.title === 'string' ? c.title : undefined}>{c.title}</div><div className="truncate text-xs text-fg-3">{c.detail}</div></button>
      </li>
    ); })}</ol>
  );
  const allChangesLink = recentAny && <button type="button" className={linkBtn} onClick={() => openHistory(null)}>{recentTotal != null ? `All ${recentTotal.toLocaleString('en-US')} changes →` : 'All changes →'}</button>;

  const capsPanel = bp.phone ? <Collapsed title="Caps" count={capsLabel || null}>{capsBody}{allCapsLink && <div className="pt-2">{allCapsLink}</div>}</Collapsed>
    : <Panel title={<>Caps <span className="ml-1 text-sm font-normal text-fg-3">{capsLabel}</span></>} right={allCapsLink} source="gateway admin API · GET /v1/organizations/spend_limits" queries={data?.queries} className="min-w-0"><Scroll label="Caps">{capsBody}</Scroll></Panel>;
  const changesPanel = bp.phone ? <Collapsed title="Recent changes" count={recentTotal}>{recentBody}{allChangesLink && <div className="pt-2">{allChangesLink}</div>}</Collapsed>
    : <Panel title="Recent changes" right={allChangesLink} source="gateway admin API · GET /v1/organizations/spend_limits/audit" className="min-w-0"><Scroll label="Recent changes">{recentBody}</Scroll></Panel>;

  const body = (
    <div className={cn('grid min-w-0 gap-4', bp.wide && 'min-h-0 flex-1 grid-cols-[minmax(0,1fr)_340px] grid-rows-[minmax(0,1fr)]')}>
      {spendPanel}
      <div className={cn('grid min-w-0 gap-4', bp.wide ? 'min-h-0 grid-rows-2' : !bp.phone && 'lg:grid-cols-2')}>{capsPanel}{changesPanel}</div>
    </div>
  );

  return (
    <Page actions={actionsBar}>
      {cap && data && <SetCapSheet open onClose={() => setCap(null)} initial={cap.initial} resumed={cap.resumed} lockScope={cap.lock} groups={groupNames} people={directory} limits={limits ?? null} groupLimitMode={mode} onViewChange={openHistory} />}
      {refreshFailed && (
        <p role="alert" className="rounded-card border border-line border-l-[3px] border-l-bad bg-panel px-4 py-2 text-sm text-fg-2"><b className="font-semibold text-fg">Couldn&apos;t refresh.</b> Showing data from {hhmm(d.dataUpdatedAt) ?? 'earlier'} · <span className="font-mono text-xs">{errorText(d.error)}</span> <button type="button" className="text-accent" onClick={() => { void d.refetch(); }}>Retry</button></p>
      )}
      {unknown.length > 0 && data?.meter && (
        <div className="flex items-center gap-2 rounded-card border border-line border-l-[3px] border-l-warn bg-panel px-4 py-2 text-sm text-fg-2">
          <AlertTriangle size={14} className="shrink-0 text-warn" aria-hidden />
          <span className="min-w-0"><Mono>{unknown.join(', ')}</Mono> {unknown.length === 1 ? 'is' : 'are'} metered at the default tier (${data.meter.defaultTier.inputPerMtok} / ${data.meter.defaultTier.outputPerMtok} per Mtok), not {unknown.length === 1 ? 'its' : 'their'} real rate, so spend and caps for {unknown.length === 1 ? 'it' : 'them'} are off until pricing overrides are added.</span>
          <InfoHint className="ml-auto" align="right"><div>{data.meter.note}</div></InfoHint>
        </div>
      )}
      {data?.meter?.checked === false && (
        <p role="status" className="rounded-card border border-line border-l-[3px] border-l-line-strong bg-panel px-4 py-2 text-sm text-fg-2">{data.meter.note}</p>
      )}
      {facts}
      {bp.wide ? <Fill deps={[!!eff.data, !!data, refreshFailed, unknown.length]} min={420}>{body}</Fill> : body}

      {data && <CapSettingsSheet key={settingsOpen ? 'open' : 'closed'} open={settingsOpen} onClose={closePanels} d={data} writable={writable} />}
      <AllCapsSheet open={capsOpen} onClose={closePanels} limits={limits ?? []} loading={!data && !d.error} error={capsFailed ? d.error : null} onRetry={() => { void d.refetch(); }} truncated={!!data?.truncated} directory={directory} writable={writable} phone={bp.phone} cards={bp.narrow} actions={capActions} />
      <CapHistorySheet open={historyOpen} onClose={closePanels} state={history} onState={onHistory} emailOf={emailOf} phone={bp.phone} onSetCap={writable ? () => { closePanels(); openSetCap(); } : undefined} />
    </Page>
  );
}

/* ---------- one fact card ---------- */
function Fact({ label, shortLabel, short, value, sub, subShort, hint, right }: { label: string; shortLabel: string; short: boolean; value: ReactNode; sub?: ReactNode; subShort?: ReactNode; hint?: ReactNode; right?: ReactNode }) {
  return (
    <section className="panel min-w-0 px-4 py-3" aria-label={label}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1"><span className="kicker truncate">{short ? shortLabel : label}</span>{hint && !short && <InfoHint>{hint}</InfoHint>}</span>
        {right}
      </div>
      <div className="mt-1.5 truncate text-lg font-semibold tabular-nums text-fg xl:text-2xl">{value}</div>
      {sub && <div className="mt-0.5 truncate text-sm text-fg-2">{short ? subShort ?? sub : sub}</div>}
    </section>
  );
}
function NewPeopleFact({ d, short, onOpen }: { d: QuotasResp; short: boolean; onOpen: () => void }) {
  const v = d.defaultMonthlyCapUsd;
  return <Fact label="New people get" shortLabel="New people" short={short} value={v == null ? 'no cap' : short ? `${money(v)} / mo` : `${money(v)} / month`}
    sub={`if tracking fails: ${d.failClosed ? 'stop requests' : 'keep working'}`} subShort={<button type="button" className={linkBtn} onClick={onOpen}>Settings ›</button>}
    hint="The monthly cap a person gets when they're invited from the Admin Center, and what the gateway does when it can't check spend."
    right={!short && <button type="button" className={linkBtn} onClick={onOpen}>Settings →</button>} />;
}
function Collapsed({ title, count, children }: { title: string; count: number | string | null; children: ReactNode }) {
  return (
    <details className="panel group min-w-0 px-4 py-3">
      <summary className="flex cursor-pointer list-none items-center justify-between text-md font-semibold text-fg"><span>{title}</span><span className="text-sm font-normal text-fg-3">{typeof count === 'number' ? count.toLocaleString('en-US') : count ?? ''} <span aria-hidden className="inline-block transition-transform group-open:rotate-90">▸</span></span></summary>
      <div className="pt-3">{children}</div>
    </details>
  );
}

/* ---------- configured facts (unavailable branch) ---------- */
function ConfiguredPanel({ d }: { d: QuotasResp }) {
  const retention = JSON.stringify(d.retention ?? {});
  return (
    <Panel title="Configured" subtitle="admin: block from gateway.yaml" source="gateway.yaml admin:">
      <KV rows={[
        ['Read keys', d.keyIds?.read?.length ? <span className="font-mono">{d.keyIds.read.join(', ')}</span> : 'none'],
        ['Write keys', d.keyIds?.write?.length ? <span className="font-mono">{d.keyIds.write.join(', ')}</span> : 'none'],
        ['Admin groups', d.adminGroups?.join(', ') || 'none'],
        ['Group limit mode', d.groupLimitMode],
        ['Fail closed', <StateChip state={d.failClosed} />],
        ['Blocked message', d.blockedMessage],
        ['Retention', retention === '{}' ? 'defaults' : retention],
        ['Pricing', d.pricing ? JSON.stringify(d.pricing) : 'list price'],
      ]} />
    </Panel>
  );
}

/* ---------- spend against caps: table (≥768) and cards (<768) ---------- */
function UsedCell({ r }: { r: EffectiveSpendRow }) {
  if (r.suspended) { const l = ACCESS_LABEL[r.access ?? 'suspended']; return <span title={l.detail}><Badge sev={r.access === 'suspended' || !r.access ? 'off' : 'bad'}>{l.short}</Badge></span>; }
  if (r.blocked) return <span className="whitespace-nowrap text-sm text-bad" title="The cap is $0, so every request is refused">blocked · $0 cap</span>;
  if (r.capUsd == null) return <span className="text-xs text-fg-3">no cap</span>;
  return <UtilBar value={r.utilization} label={`${r.email ?? r.userId} share of cap`} width="w-12" className="whitespace-nowrap" />;
}
function RowMenu({ r, writable, actions }: { r: EffectiveSpendRow; writable: boolean; actions: RowActions }) {
  const m = rowMenu(r, writable, actions);
  return <Menu icon align="right" label={`Actions for ${r.email ?? r.userId}`} header={m.header} items={m.items} />;
}
function SpendTable({ rows, writable, actions, compact, total, page, sort, onSort, onPage, loading }: {
  rows: EffectiveSpendRow[]; writable: boolean; actions: RowActions; compact: boolean; total: number; page: number; sort: SpendSort; onSort: (s: SpendSort) => void; onPage: (p: number) => void; loading: boolean;
}) {
  const cols = useMemo<ColumnDef<EffectiveSpendRow, unknown>[]>(() => {
    const person: ColumnDef<EffectiveSpendRow, unknown> = { id: 'person', header: compact ? 'Person' : 'Person · groups', meta: { className: 'w-full max-w-0' }, accessorFn: (r) => r.email ?? r.userId, cell: ({ row: { original: r } }) => (
      <span className="flex min-w-0 items-center gap-2.5">
        <Avatar name={r.email || r.name || r.userId} size={28} />
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-sm font-medium text-fg" title={r.email ?? r.userId}>{r.email ?? r.name ?? r.userId.slice(0, 8)}</span>
          {!compact && <span className="block truncate text-xs text-fg-3" title={r.groups.join(', ')}>{r.groups.length ? r.groups.slice(0, 2).join(' · ') + (r.groups.length > 2 ? ` +${r.groups.length - 2}` : '') : '—'}</span>}
        </span>
      </span>
    ) };
    const menu: ColumnDef<EffectiveSpendRow, unknown> = { id: 'menu', header: () => <span className="sr-only">Actions</span>, enableSorting: false, size: 44, cell: ({ row: { original: r } }) => <RowMenu r={r} writable={writable} actions={actions} /> };
    const used: ColumnDef<EffectiveSpendRow, unknown> = { id: 'used', header: 'Used', accessorFn: (r) => (measurable(r) ? r.utilization : -1), cell: ({ row: { original: r } }) => <UsedCell r={r} /> };
    if (compact) return [person,
      { id: 'spend', header: () => <span className="block text-right">Spend · cap</span>, accessorFn: (r) => r.spendUsd, cell: ({ row: { original: r } }) => <div className="whitespace-nowrap text-right"><span className="font-medium tabular-nums">{money(r.spendUsd)}</span><div className="text-xs text-fg-3">{r.capUsd == null ? 'no cap' : `of ${money(r.capUsd)}`}</div></div> },
      used, menu];
    return [person,
      { id: 'spend', header: () => <span className="block text-right">Spend</span>, accessorFn: (r) => r.spendUsd, cell: ({ row: { original: r } }) => <span className="block text-right font-medium tabular-nums">{money(r.spendUsd)}</span> },
      { id: 'cap', header: 'Cap · from', accessorFn: (r) => r.capUsd ?? -1, cell: ({ row: { original: r } }) => (r.capUsd == null ? <div><span className="text-fg-3">none</span></div> : <div className="whitespace-nowrap"><span className="tabular-nums">{money(r.capUsd)}</span><div className="max-w-[140px] truncate text-xs text-fg-3">{capFrom(r)}</div></div>) },
      used, menu];
  }, [compact, writable, actions]);
  const [key, dir] = sort.split('_') as [string, 'asc' | 'desc'];
  const colOf = Object.entries(COL_SORT).find(([, v]) => v === key)?.[0] ?? 'spend';
  return (
    <DataTable<EffectiveSpendRow> id="quota-spend-v3" label="Spend against caps" data={rows} columns={cols} rowId={(r) => r.userId} rowHref={(r) => `/access/people/${encodeURIComponent(r.userId)}`}
      server={{ total, page, pageSize: PAGE, onPage, loading, sort: { id: colOf, desc: dir === 'desc' }, onSort: (s) => onSort(s ? (`${COL_SORT[s.id] ?? 'spend'}_${s.desc ? 'desc' : 'asc'}` as SpendSort) : 'spend_desc'), sortLabel: SORT_LABEL[key] }} />
  );
}
function SpendCards({ rows, writable, actions, page, total, onPage, loading }: { rows: EffectiveSpendRow[]; writable: boolean; actions: RowActions; page: number; total: number; onPage: (p: number) => void; loading: boolean }) {
  const pages = Math.max(1, Math.ceil(total / PAGE));
  return (
    <div className="relative space-y-2">
      {loading && <div role="progressbar" aria-label="Loading" className="absolute inset-x-0 -top-1.5 z-10 h-0.5 animate-pulse bg-accent" />}
      <ul aria-label="Spend against caps" aria-busy={loading || undefined} className="space-y-2">
        {rows.map((r) => (
          <li key={r.userId} className="rounded-ctl border border-line px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <Avatar name={r.email || r.userId} size={24} />
              <button type="button" className="min-w-0 flex-1 truncate text-left text-sm font-medium text-fg" onClick={() => actions.open(r)}>{r.email ?? r.userId}</button>
              <RowMenu r={r} writable={writable} actions={actions} />
            </div>
            <div className="mt-1 flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 truncate text-fg-2"><b className="font-semibold tabular-nums text-fg">{money(r.spendUsd)}</b>{r.capUsd == null ? ' · no cap' : ` of ${money(r.capUsd)} · ${capFrom(r)}`}</span>
              <span className="shrink-0"><UsedCell r={r} /></span>
            </div>
          </li>
        ))}
      </ul>
      {pages > 1 && (
        <div className="flex items-center justify-between text-xs text-fg-3">
          <span className="tabular-nums">{page * PAGE + 1}–{Math.min(total, (page + 1) * PAGE)} of {total.toLocaleString('en-US')}</span>
          <span className="flex items-center gap-1">
            <button type="button" aria-label="Previous page" disabled={page <= 0} onClick={() => onPage(page - 1)} className="h-7 rounded border border-line px-2 disabled:opacity-40">‹</button>
            <span className="px-1 tabular-nums">Page {page + 1} of {pages}</span>
            <button type="button" aria-label="Next page" disabled={page + 1 >= pages} onClick={() => onPage(page + 1)} className="h-7 rounded border border-line px-2 disabled:opacity-40">›</button>
          </span>
        </div>
      )}
    </div>
  );
}
