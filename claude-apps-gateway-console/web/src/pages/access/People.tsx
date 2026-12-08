import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import type { ColumnDef } from '@tanstack/react-table';
import { AlertTriangle, ChevronRight, Download, Info, MonitorDown, UserPlus, UsersRound, UserX } from 'lucide-react';
import { ConnectSheet, InviteSheet } from '@/components/people/Onboarding';
import { ConsoleRoleBadge } from '@/components/people/ConsoleAccess';
import { useMe } from '@/lib/access';
import { PeopleActions } from '@/components/people/PeopleActions';
import { accessOf, REASON_LABEL, useOffboarding, type OffboardRecord } from '@/lib/offboarding';
import { ACCESS_LABEL, cantSignIn, capMeasurable } from '@shared/access';
import { toCsv } from '@shared/csv';
import { SetCapSheet } from '@/components/people/SetCapSheet';
import { BulkGroupSheet } from '@/components/groups/GroupSheets';
import { useGroups } from '@/lib/groups';
import type { TableSelection } from '@/components/DataTable';
import { useOnboarding } from '@/lib/onboarding';
import { matchesPerson } from '@/lib/people';
import { useApi, useQuotas, useUsers, useUsageClients, type ConfigResp, type SpendLimit, type UserRow, type UsageClientsUser, type UsersResp } from '@/lib/api';
import { Panel, Badge, Rows, Empty, Mono, UtilBar, Unavailable, PersonCell, UserStatusPill, StateChip, Pills, InfoHint, Provenance, cn } from '@/components/ui';
import { Fill } from '@/components/layout';
import { useWidth } from '@/lib/useWidth';
import { policyTitle } from '@/components/policy/summary';
import { Page } from '@/components/page';
import { DataTable } from '@/components/DataTable';
import { SEARCH_SELECT_AFTER, SearchSelect } from '@/components/SearchSelect';
import { hasOutdatedClient, isOutdated, OUTDATED_TIP } from '@/lib/clients';
import { keepRange } from '@/shell/nav';
import { ago, fmtPct, fmtUsd, fmtInt, fmtCompact, fmtDateTime } from '@/lib/format';

const FILTERS = ['all', 'active', 'cap', 'never', 'outdated', 'console', 'suspended', 'former'] as const;
type Filter = (typeof FILTERS)[number];
const isFilter = (s: string | null): s is Filter => (FILTERS as readonly string[]).includes(s ?? '');
const FILTER_LABEL: Record<Filter, string> = { all: 'All', active: 'Active', cap: 'Near or over cap', never: 'Never signed in', outdated: 'Outdated client', console: 'Admin Center access', suspended: 'Suspended', former: 'Former' };

/** People's "Rank by": one click to the sorts people reach for, over the exact list already loaded. Each is a column
 *  sort (header clicks still work; the select then says Custom), kept in the URL like any other sort. */
const RANK_PRESETS = [
  { id: 'mtd', label: 'Spend this month (meter) ↓', sort: { id: 'Month-to-date (meter)', desc: true } },
  { id: 'usd', label: 'Est. spend in range (telemetry) ↓', sort: { id: 'USD', desc: true } },
  { id: 'tokens', label: 'Tokens in range ↓', sort: { id: 'Tokens', desc: true } },
  { id: 'requests', label: 'Requests in range ↓', sort: { id: 'requests', desc: true } },
  { id: 'cap', label: 'Closest to their cap ↓', sort: { id: 'capUse', desc: true } },
  { id: 'seen', label: 'Last seen (newest first)', sort: { id: 'lastSeen', desc: true } },
  { id: 'email', label: 'Email A–Z', sort: { id: 'user', desc: false } },
] as const;
const DEFAULT_SORT = RANK_PRESETS[0].sort;
/** `sort=-USD` → { id: 'USD', desc: true } (DataTable's URL form); none → the default. */
const readSort = (v: string | null) => (v ? { id: v.replace(/^-/, ''), desc: v.startsWith('-') } : DEFAULT_SORT);
/** Rows in the table's order, for the CSV: the column's own value, empty values last (as the table puts them). */
function sortedLike<T>(rows: T[], sort: { id: string; desc: boolean }, cols: ColumnDef<T, unknown>[]): T[] {
  const c = cols.find((x) => x.id === sort.id) as { accessorFn?: (r: T, i: number) => unknown; accessorKey?: string } | undefined;
  if (!c) return rows;
  const val = (r: T, i: number) => (c.accessorFn ? c.accessorFn(r, i) : c.accessorKey ? (r as Record<string, unknown>)[c.accessorKey] : undefined);
  const vs = rows.map((r, i) => ({ r, v: val(r, i) }));
  return vs.sort((a, b) => {
    const ea = a.v == null || a.v === '', eb = b.v == null || b.v === '';
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
    const d = typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : String(a.v).localeCompare(String(b.v), undefined, { numeric: true });
    return sort.desc ? -d : d;
  }).map((x) => x.r);
}
const CSV_COLS = ['email', 'sub', 'status', 'console', 'groups', 'policy', 'requests', 'errors', 'tokens', 'usd', 'todayUsd', 'mtd', 'cap', 'signins', 'desktopFetches', 'managedFetches', 'client', 'lastSeen'] as const;
function peopleCsv(rows: UserRow[], clients: Map<string, UsageClientsUser>) {
  const line = (r: UserRow) => {
    const c = clients.get(r.sub)?.clients.map((x) => `${x.service ?? '?'} ${x.version ?? ''}`.trim()).join('; ') ?? '';
    const v: Record<(typeof CSV_COLS)[number], unknown> = {
      email: r.email, sub: r.sub, status: statusText(r), console: r.console ?? '', groups: r.groups.join(';'), policy: r.policyIndex,
      requests: r.activity?.requests ?? 0, errors: r.activity?.errors ?? 0, tokens: r.usage?.tokens ?? '', usd: r.usage?.cost ?? '', todayUsd: r.usage?.todayUsd ?? '',
      mtd: r.spend?.monthToDate ?? '', cap: r.spend?.cap ?? '', signins: r.activity?.sessions ?? 0, desktopFetches: r.activity?.bootstraps ?? 0, managedFetches: r.activity?.managed ?? 0,
      client: c, lastSeen: r.activity?.lastSeen ?? '',
    };
    return CSV_COLS.map((k) => v[k]);
  };
  return toCsv(CSV_COLS, rows.map(line));
}

/** One status per person, by the API's access (@shared/access): what the pill, the sort and the CSV all say. */
const statusText = (r: UserRow) => { const a = accessOf(r); return a !== 'active' && a !== 'invited' && a !== 'unknown' ? ACCESS_LABEL[a].label : r.neverSignedIn ? 'Never signed in' : r.status; };
/** Near or over a cap, counted like Spend limits' "At 75%+": only people who can sign in, never a $0 block. */
const nearCap = (u: UserRow) => capMeasurable(accessOf(u)) && !u.spend?.blocked && u.spend?.cap !== 0 && u.spend?.cap != null && (u.spend?.utilization ?? 0) >= 0.75;
const uses = (r: UserRow) => { const d = (r.activity?.bootstraps ?? 0) > 0, c = (r.activity?.managed ?? 0) > 0; return d && c ? 'Desktop · CLI' : d ? 'Desktop' : c ? 'CLI' : ''; };
const dash = <span className="text-fg-3 text-xs">—</span>;

/**
 * Bulk action bar over the table while rows are selected (admin only): the monthly cap stays one click away; every
 * other action (console access, invites, suspend, restore, remove) lives in Actions, which confirms anything that
 * removes access. The console admin and you are never offboarded; those rows say why in the menu and the sheet.
 */
function BulkBar({ selected, people, capsEnforced, onClear, groups }: { selected: Set<string>; people: UserRow[]; capsEnforced: boolean; onClear: () => void; groups: { names: string[]; writable: boolean; limits: SpendLimit[] | null; groupLimitMode: string } }) {
  const [capOpen, setCapOpen] = useState(false);
  const [groupOp, setGroupOp] = useState<'add' | 'remove' | null>(null);
  const chosen = people.filter((p) => selected.has(p.username));
  const n = selected.size;
  const btn = 'inline-flex items-center h-7 px-2.5 rounded-ctl border border-line bg-panel text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
  if (!n) return null;
  return (
    <div className="mb-2">
      <div role="toolbar" aria-label="Bulk actions" className="flex flex-wrap items-center gap-2 rounded-ctl border border-line bg-accent-soft px-3 py-1.5 text-sm">
        <span className="font-medium text-fg tabular-nums">{n} selected</span>
        <span className="text-fg-3" aria-hidden>·</span>
        {capsEnforced && <button type="button" className={btn} onClick={() => setCapOpen(true)}>Spend cap…</button>}
        {groups.writable && <button type="button" className={btn} onClick={() => setGroupOp('add')}>Add to group…</button>}
        {groups.writable && chosen.some((p) => p.groups.some((g) => groups.names.includes(g))) && <button type="button" className={btn} onClick={() => setGroupOp('remove')}>Remove from group…</button>}
        <PeopleActions people={chosen} capsEnforced={capsEnforced} onDone={onClear} />
        <button type="button" className="ml-auto text-sm text-fg-2 hover:text-fg" onClick={onClear}>Clear selection</button>
      </div>
      {capOpen && <SetCapSheet open onClose={() => setCapOpen(false)} initial={{ scope: 'user', users: chosen.filter((p) => !cantSignIn(accessOf(p))).map((p) => p.sub) }} leftOut={chosen.filter((p) => cantSignIn(accessOf(p))).length} lockScope groups={groups.names} people={people} limits={groups.limits} groupLimitMode={groups.groupLimitMode} />}
      {groupOp && <BulkGroupSheet open onClose={() => { setGroupOp(null); onClear(); }} mode={groupOp} chosen={chosen} groups={groups.names} people={people} />}
    </div>
  );
}

/** People the console removed or whose invite it revoked: kept from the offboarding records, newest first. */
function FormerTable({ records, personHref }: { records: OffboardRecord[]; personHref: (sub: string) => string }) {
  const cols = useMemo<ColumnDef<OffboardRecord, unknown>[]>(() => [
    { id: 'person', header: 'Person', accessorFn: (r) => r.email ?? r.sub, cell: ({ row: { original: r } }) => <Link to={personHref(r.sub)} className="hover:[&_span]:text-accent"><PersonCell email={r.email} sub={r.sub} hideSub /></Link> },
    { id: 'state', header: 'Outcome', accessorFn: (r) => r.state, cell: ({ row: { original: r } }) => <Badge sev="off">{r.state === 'removed' ? 'Removed' : 'Invite revoked'}</Badge> },
    { id: 'when', header: 'When', accessorFn: (r) => r.removedAt ?? undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="whitespace-nowrap text-fg-2" title={r.removedAt ?? undefined}>{r.removedAt ? fmtDateTime(r.removedAt) : dash}</span> },
    { id: 'by', header: 'By', accessorFn: (r) => r.removedBy ?? undefined, cell: ({ row: { original: r } }) => <span className="text-fg-2">{r.removedBy ?? dash}</span> },
    { id: 'reason', header: 'Reason', accessorFn: (r) => (r.reason ? REASON_LABEL[r.reason] : undefined), sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="text-fg-2" title={r.note ?? undefined}>{r.reason ? REASON_LABEL[r.reason] : dash}{r.note && <span className="ml-1 text-fg-3">· {r.note.length > 40 ? `${r.note.slice(0, 40)}…` : r.note}</span>}</span> },
    { id: 'spend', header: right('Spend at offboarding', 'Gateway meter, month to date, when they were suspended'), accessorFn: (r) => r.spendAtOffboard?.spendUsd, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums">{r.spendAtOffboard ? fmtUsd(r.spendAtOffboard.spendUsd) : dash}</span> },
    { id: 'groups', header: 'Groups', accessorFn: (r) => (r.groups.length ? r.groups.join(',') : undefined), sortUndefined: 'last', cell: ({ row: { original: r } }) => r.groups.length ? <div className="flex flex-wrap gap-1">{r.groups.map((g) => <Badge key={g} sev="off">{g}</Badge>)}</div> : dash },
  ], [personHref]);
  return (
    <DataTable id="people-former" urlState="" data={records} columns={cols} rowHref={(r) => personHref(r.sub)} defaultSort={{ id: 'when', desc: true }}
      searchable="Search email or sub…" searchFn={(r, q) => (r.email ?? '').toLowerCase().includes(q) || r.sub.includes(q)}
      empty={<Empty title="Nobody removed yet" detail="People you remove, or whose invite you revoke, stay listed here with who did it, when and why." />} />
  );
}
/** Past this many groups the filter is a searchable list instead of a plain select. */
const GROUP_SELECT_MAX = SEARCH_SELECT_AFTER;
const right = (label: string, title?: string) => () => <span className="block text-right" title={title}>{label}</span>;

/** People directory: segment filter, searchable table; every row opens the Person page. */
export function People() {
  const [inviting, setInviting] = useState(false);
  const [connect, setConnect] = useState(false);
  const onboarding = useOnboarding();
  const me = useMe();
  // Only the admin, on a console that allows people management, gets row checkboxes and the bulk bar.
  const canManage = me.role === 'admin' && !!onboarding.data?.writable;
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [sp, setSp] = useSearchParams();
  const { search } = useLocation();
  const filter: Filter = isFilter(sp.get('filter')) ? (sp.get('filter') as Filter) : 'all';
  // Group filter: policy groups only, from /groups; applied on top of the segment filter.
  const gr = useGroups();
  const quotas = useQuotas();
  const policyGroups = useMemo(() => (gr.data?.groups ?? []).map((g) => g.name), [gr.data]);
  const groupFilter = sp.get('group');
  // A new filter or group starts the list at page 1 (the tables keep page, sort and search in the URL).
  const setGroupFilter = (g: string) => { const n = new URLSearchParams(sp); if (g) n.set('group', g); else n.delete('group'); n.delete('page'); setSp(n, { replace: true }); };
  // The ranking stays across filters; Former is a different table with its own columns, so its sort doesn't carry.
  const setFilter = (f: Filter) => { const n = new URLSearchParams(sp); if (f === 'all') n.delete('filter'); else n.set('filter', f); n.delete('page'); if (f === 'former' || filter === 'former') n.delete('sort'); setSp(n, { replace: true }); };
  const sort = readSort(sp.get('sort'));
  const preset = RANK_PRESETS.find((p) => p.sort.id === sort.id && p.sort.desc === sort.desc)?.id ?? 'custom';
  const setPreset = (id: string) => {
    const p = RANK_PRESETS.find((x) => x.id === id); if (!p) return;
    const n = new URLSearchParams(sp);
    if (p.id === RANK_PRESETS[0].id) n.delete('sort'); else n.set('sort', `${p.sort.desc ? '-' : ''}${p.sort.id}`);
    n.delete('page'); setSp(n, { replace: true });
  };
  useEffect(() => { setSelected(new Set()); }, [filter, groupFilter]);
  const selection = useMemo<TableSelection<UserRow> | undefined>(() => canManage ? {
    selected, onChange: setSelected, rowId: (r) => r.username, label: (r) => r.email ?? r.sub,
  } : undefined, [canManage, selected]);
  const q = useUsers();
  const off = useOffboarding();
  const former = useMemo(() => (off.data?.records ?? []).filter((r) => r.state === 'removed' || r.state === 'invite_revoked'), [off.data]);
  const uc = useUsageClients();
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  const clients = useMemo(() => new Map((uc.data?.users ?? []).filter((u) => u.sub).map((u) => [u.sub as string, u])), [uc.data]);
  const newest = uc.data?.newestVersions ?? {};
  const personHref = (sub: string) => keepRange(`/access/people/${encodeURIComponent(sub)}`, search);

  // Spend bars are scaled against each person's cap, or against the fleet's largest spender when caps are off,
  // so rows are comparable at a glance either way.
  const maxSpend = useMemo(() => Math.max(0, ...(q.data?.users ?? []).map((u) => u.spend?.monthToDate ?? 0)), [q.data]);
  const policies = useMemo(() => Object.fromEntries((c.data?.policies ?? []).map((p) => [p.index, policyTitle(p)])), [c.data]);

  // Six columns carry the row; the rest are available in Columns and on the Person page.
  // Accessors return undefined when there is no data, so autoHideEmpty can drop all-empty columns and sorts put them last.
  // The table's own width: below 1200 px Groups folds under Policy, below 1000 px Last seen under Requests, so every
  // key column stays in view without sideways scrolling (measured: 57–217 px too wide at 1024–1440 before).
  const [boxW, toolbar] = useWidth<HTMLDivElement>();
  const foldGroups = boxW != null && boxW < 1200;
  const foldSeen = boxW != null && boxW < 1000;
  // Everyone on one policy ("#0 Everyone (base)" on all 500 rows in the scale test): the column
  // shows groups only and the policy is said once, above the table.
  const samePolicy = useMemo(() => { const u = q.data?.users ?? []; return u.length > 1 && u.every((x) => x.policyIndex === u[0].policyIndex) ? { index: u[0].policyIndex } : null; }, [q.data]);
  const cols = useMemo<ColumnDef<UserRow, unknown>[]>(() => [
    { id: 'user', header: 'Person', accessorFn: (r) => r.name || r.email || r.sub, cell: ({ row: { original: r } }) => {
      const cs = clients.get(r.sub)?.clients ?? [];
      const outdated = cs.some((x) => isOutdated(x, newest));
      return (
        <Link to={personHref(r.sub)} className={cn('flex items-center gap-2 min-w-0 hover:[&_span]:text-accent', foldGroups && 'flex-wrap gap-y-1')} title={`sub ${r.sub}`}>
          <PersonCell email={r.email} name={r.name} sub={r.sub} hideSub />
          <ConsoleRoleBadge role={r.console} />
          {outdated && <span title={OUTDATED_TIP} className="text-accent shrink-0"><AlertTriangle size={12} aria-label="Outdated client" /></span>}
        </Link>
      );
    } },
    { id: 'status', header: 'Status', accessorFn: statusText, cell: ({ row: { original: r } }) => <span title={r.neverSignedIn && accessOf(r) === 'active' ? 'No sign-in on record: not on the gateway\'s spend meter, no session in the last 30 days and no activity in the selected range' : r.neverSignedIn === null ? 'Couldn\'t check sign-ins over the last 30 days (the log query took too long), so this person isn\'t counted as never signed in' : undefined}><UserStatusPill enabled={r.enabled} neverSignedIn={r.neverSignedIn} status={r.status} access={r.access} /></span> },
    { id: 'policy', header: samePolicy ? 'Groups' : foldGroups ? 'Policy · groups' : 'Policy', ...(samePolicy ? { accessorFn: (r: UserRow) => (r.groups.length ? r.groups.join(',') : undefined) } : { accessorKey: 'policyIndex' as const }), sortUndefined: 'last' as const, cell: ({ getValue, row: { original: r } }) => samePolicy ? (
      r.groups.length ? <span className="block truncate text-sm text-fg-2" title={r.groups.join(', ')}>{r.groups.join(' · ')}</span> : <span className="text-fg-3">none</span>
    ) : <>
      {getValue() != null ? <Link to={keepRange(`/access/policies/${String(getValue())}`, search)} className="text-sm text-fg-2 hover:text-accent whitespace-nowrap"><span className="font-mono text-fg-3">#{String(getValue())}</span> {policies[Number(getValue())] ?? ''}</Link> : <Badge sev="bad">none</Badge>}
      {/* Narrow tables: Groups folds in here instead of running past the edge. */}
      {foldGroups && r.groups.length > 0 && <span className="block truncate text-xs text-fg-3" title={r.groups.join(', ')}>{r.groups.join(' · ')}</span>}
    </> },
    { id: 'Month-to-date (meter)', header: () => <span title="Gateway spend meter, month to date — the figure caps are enforced against. Bar = share of the cap, or of the largest spender when no cap is set.">Spend MTD</span>, accessorFn: (r) => r.spend?.monthToDate, sortUndefined: 'last', cell: ({ row: { original: r } }) => {
      if (!r.spend) return dash;
      // Suspended or $0 cap: a share of $0 is meaningless, so show spend against the top spender and say why it's blocked.
      const a = accessOf(r);
      const off = cantSignIn(a);
      const blocked = !!r.spend.blocked || r.spend.cap === 0;
      const capped = r.spend.cap != null && !blocked && !off;
      const frac = capped ? (r.spend.utilization ?? 0) : maxSpend ? r.spend.monthToDate / maxSpend : 0;
      const bar = <UtilBar value={frac} label={`${r.email ?? r.sub} ${capped ? 'cap utilization' : 'share of top spender'}`} width={foldGroups ? 'w-full' : 'w-24'} neutral={!capped} />;
      const note = (
        <span className={cn('text-xs text-fg-3 whitespace-nowrap', !foldGroups && 'w-16')} title={off ? ACCESS_LABEL[a].detail : blocked ? 'Their cap is $0, so every request is refused' : undefined}>
          {a === 'suspended' ? 'suspended' : a === 'signin_off' ? 'sign-in off' : a === 'suspend_incomplete' ? 'not finished' : blocked ? 'blocked' : capped ? `of ${fmtUsd(r.spend.cap!, 0)}` : 'no cap'}
        </span>
      );
      // Narrow tables: figure and cap on one line, the bar under them (the one-line form needs ~260 px).
      if (foldGroups) return <div className="min-w-[120px] space-y-1"><div className="flex items-baseline gap-1.5"><span className="tabular-nums text-sm">{fmtUsd(r.spend.monthToDate)}</span>{note}</div>{bar}</div>;
      return (
        <div className="flex items-center gap-2 min-w-[180px]">
          {bar}
          <span className="tabular-nums text-sm w-16 text-right">{fmtUsd(r.spend.monthToDate)}</span>
          {note}
        </div>
      );
    } },
    // Telemetry and cap-use columns (hidden by default) sit next to Spend MTD, so a "Rank by" that shows one shows it in view.
    { id: 'USD', header: right('Telemetry USD', "Claude Code's own list-price estimate, same as Usage (selected range)"), accessorFn: (r) => r.usage?.cost, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums">{r.usage ? fmtUsd(r.usage.cost) : dash}</span> },
    { id: 'Tokens', header: right('Tokens', 'Prompt + completion + cache read/write tokens from Claude Code / Desktop telemetry (selected range)'), accessorFn: (r) => r.usage?.tokens, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums" title={r.usage ? fmtInt(r.usage.tokens) : undefined}>{r.usage ? fmtCompact(r.usage.tokens) : dash}</span> },
    { id: 'Sessions', header: right('Sessions', 'Claude Code and Desktop sessions from telemetry (selected range)'), accessorFn: (r) => r.usage?.sessions || undefined, sortUndefined: 'last', cell: ({ getValue }) => <span className="block text-right tabular-nums">{getValue() == null ? dash : fmtInt(Number(getValue()))}</span> },
    { id: 'Today', header: right('Today', 'Telemetry USD since 00:00 UTC'), accessorFn: (r) => r.usage?.todayUsd ?? undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums">{r.usage?.todayUsd != null ? fmtUsd(r.usage.todayUsd) : dash}</span> },
    { id: 'capUse', header: right('Cap used', 'Spend this month (gateway meter) as a share of the cap that applies; empty with no cap or a $0 cap'), accessorFn: (r) => (r.spend?.cap ? r.spend.utilization ?? undefined : undefined), sortUndefined: 'last', cell: ({ getValue }) => <span className={cn('block text-right tabular-nums', Number(getValue()) >= 1 ? 'text-bad' : Number(getValue()) >= 0.75 ? 'text-warn' : 'text-fg-2')}>{getValue() == null ? dash : fmtPct(Number(getValue()), 1)}</span> },
    { id: 'requests', header: right('Requests', 'Model requests in the selected range. Dot = error rate: green < 1%, amber < 5%, red ≥ 5%.'), accessorFn: (r) => r.activity?.requests, sortUndefined: 'last', cell: ({ row: { original: r } }) => {
      const a = r.activity;
      if (!a) return <span className="block text-right">{dash}</span>;
      const rate = a.requests ? a.errors / a.requests : 0;
      const dot = rate >= 0.05 ? 'bg-bad' : rate >= 0.01 ? 'bg-warn' : 'bg-ok';
      return <span className="block text-right"><span className="flex items-center justify-end gap-2 tabular-nums" title={`${fmtPct(a.errors, a.requests)} errors (${a.errors})`}><span className={cn('inline-block h-1.5 w-1.5 rounded-full', dot)} aria-hidden />{fmtInt(a.requests)}</span>{foldSeen && <span className="block whitespace-nowrap text-xs text-fg-3">{ago(a.lastSeen)}</span>}</span>;
    } },
    { id: 'lastSeen', header: 'Last seen', accessorFn: (r) => r.activity?.lastSeen || undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className="text-fg-2 whitespace-nowrap">{ago(r.activity?.lastSeen)}</span> },
    // Secondary columns: hidden by default, one click away in Columns.
    { id: 'groups', header: 'Groups', accessorFn: (r) => (r.groups.length ? r.groups.join(',') : undefined), sortUndefined: 'last', cell: ({ row: { original: r } }) => r.groups.length ? <div className="flex flex-wrap gap-1">{r.groups.map((g) => <Badge key={g} sev="info">{g}</Badge>)}</div> : dash },
    { id: 'client', header: 'Client', accessorFn: (r) => clients.get(r.sub)?.clients.map((x) => `${x.service ?? ''} ${x.version ?? ''}`).join(' ') || undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => {
      const cs = clients.get(r.sub)?.clients ?? [];
      return cs.length ? <div className="flex flex-wrap gap-1">{cs.map((x, i) => <Badge key={i} sev={isOutdated(x, newest) ? 'info' : 'off'} mono>{x.service ?? '?'}{x.version ? ` ${x.version}` : ''}</Badge>)}</div> : dash;
    } },
    { id: 'Uses', header: () => <span title="Desktop = /user/bootstrap fetches · CLI = /managed/settings fetches (selected range)">Uses</span>, accessorFn: (r) => uses(r) || undefined, sortUndefined: 'last', cell: ({ getValue }) => getValue() ? <span className="text-sm">{String(getValue())}</span> : dash },
    { id: 'errorRate', header: right('Error rate'), accessorFn: (r) => (r.activity?.requests ? r.activity.errors / r.activity.requests : undefined), sortUndefined: 'last', cell: ({ row: { original: r } }) => <span className={cn('block text-right tabular-nums', r.activity && r.activity.errors / Math.max(1, r.activity.requests) >= 0.05 ? 'text-bad' : 'text-fg-2')}>{r.activity?.requests ? fmtPct(r.activity.errors, r.activity.requests) : dash}</span> },
    { id: 'signins', header: right('Sign-ins'), accessorFn: (r) => r.activity?.sessions, sortUndefined: 'last', cell: ({ getValue }) => <span className="block text-right tabular-nums">{getValue() == null ? dash : String(getValue())}</span> },
    { id: 'desktopFetches', header: right('Desktop fetches'), accessorFn: (r) => r.activity?.bootstraps, sortUndefined: 'last', cell: ({ getValue }) => <span className="block text-right tabular-nums">{getValue() == null ? dash : String(getValue())}</span> },
    // personHref only depends on search
  ], [clients, newest, search, maxSpend, policies, foldGroups, foldSeen, samePolicy]);

  const d = q.data;
  const counts = useMemo(() => {
    const users = d?.users ?? [];
    return {
      all: users.length,
      active: users.filter((u) => u.activity?.requests).length,
      cap: users.filter(nearCap).length,
      never: users.filter((u) => u.neverSignedIn).length,
      outdated: users.filter((u) => hasOutdatedClient(clients.get(u.sub), newest)).length,
      console: users.filter((u) => u.console).length,
      suspended: users.filter((u) => cantSignIn(accessOf(u))).length,
      former: former.length,
    };
  }, [d, clients, newest, former]);
  const rows = useMemo(() => {
    const users = d?.users ?? [];
    switch (filter) {
      case 'active': return users.filter((u) => u.activity?.requests);
      case 'cap': return users.filter(nearCap);
      case 'never': return users.filter((u) => u.neverSignedIn);
      case 'outdated': return users.filter((u) => hasOutdatedClient(clients.get(u.sub), newest));
      case 'console': return users.filter((u) => u.console);
      case 'suspended': return users.filter((u) => cantSignIn(accessOf(u)));
      default: return users;
    }
  }, [d, filter, clients, newest]);
  const shownRows = useMemo(() => (groupFilter ? rows.filter((u) => u.groups.includes(groupFilter)) : rows), [rows, groupFilter]);

  const exportCsv = () => {
    const b = new Blob([peopleCsv(sortedLike(shownRows, sort, cols), clients)], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `gateway-people-${filter}-${new Date().toISOString().slice(0, 19)}.csv`; a.click();
  };
  // Outdated needs client telemetry; without it the count would read as a confident 0.
  const outdatedKnown = !!uc.data && !uc.data.error;
  const options = FILTERS.map((f) => ({ id: f, label: FILTER_LABEL[f], count: !d ? undefined : f === 'outdated' && !outdatedKnown ? undefined : f === 'former' && !off.data ? undefined : counts[f] }));
  const errStatus = (q.error as { status?: number } | null)?.status;
  const unchecked = (d?.users ?? []).filter((u) => u.neverSignedIn === null).length;

  const note = d && <>{d.telemetryCapped && <>CloudWatch returns at most {d.telemetryCapped.seriesLimit.toLocaleString('en-US')} series per telemetry query; this list is asked in parts so everyone is counted, but a part that can&apos;t be split further still reached that, so some people&apos;s Tokens, USD and Today may be missing (Spend MTD, from the gateway&apos;s meter, counts everyone). </>}Tokens / USD = Claude Code&apos;s list-price telemetry estimate for the selected range. Today = telemetry USD since 00:00 UTC. Month-to-date = gateway spend meter (what caps enforce). Client = from telemetry; &quot;outdated&quot; compares against the newest version seen across your users.{!d.usageAvailable && ' No telemetry in this range, so Tokens/USD are empty.'}{!d.spendAvailable && <> Spend meter unavailable; see <Link to="/spend/limits" className="text-accent">Spend limits</Link>.</>}{unchecked > 0 && ` Sign-ins over the last 30 days couldn't be checked for ${unchecked.toLocaleString('en-US')} ${unchecked === 1 ? 'person' : 'people'} (the log query took too long); they aren't counted as never signed in.`}</>;
  const actions = (
    <>
    <button type="button" onClick={() => setConnect(true)} className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-ctl bg-panel border border-line text-sm text-fg-2 hover:text-fg hover:border-line-strong" title="Claude Desktop configuration files and steps for new people">
      <MonitorDown size={12} aria-hidden /> How people connect
    </button>
    <button type="button" onClick={exportCsv} disabled={!d} className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-ctl bg-panel border border-line text-sm text-fg-2 hover:text-fg hover:border-line-strong disabled:opacity-40" title="Download the currently filtered rows as CSV">
      <Download size={12} aria-hidden /> Export CSV
    </button>
    {onboarding.data?.writable && (
      <button type="button" onClick={() => setInviting(true)} className="inline-flex items-center gap-1.5 h-8 px-3 rounded-ctl bg-accent text-sm font-medium text-accent-fg">
        <UserPlus size={13} aria-hidden /> Add people
      </button>
    )}
    <InviteSheet open={inviting} onClose={() => setInviting(false)} />
    <ConnectSheet open={connect} onClose={() => setConnect(false)} />
    </>
  );

  return (
    <Page actions={actions}>
      {q.error ? (
        <Unavailable title="User directory unavailable" reason={errStatus ? `HTTP ${errStatus}` : undefined} message="Cognito ListUsers or the audit log could not be read."  hint="People, activity and spend appear once the API can reach Cognito and CloudWatch again." />
      ) : (
        // Filters, search and the pager stay in view; the rows scroll under the sticky header.
        <Fill mode="max">
        <Panel className="pt-3">
          <div ref={toolbar} className="flex shrink-0 items-center gap-2 pb-3 flex-wrap">
            <Pills<Filter> ariaLabel="Filter people" options={options} value={filter} onChange={setFilter} />
            {policyGroups.length > 0 && filter !== 'former' && (
              policyGroups.length > GROUP_SELECT_MAX
                ? <SearchSelect label="Filter by group" className="w-56" value={groupFilter ?? ''} onChange={setGroupFilter} placeholder="Search groups…"
                    options={[{ value: '', label: 'All groups' }, ...policyGroups.map((g) => ({ value: g, label: `Group: ${g}` }))]} />
                : <select aria-label="Filter by group" value={groupFilter ?? ''} onChange={(e) => setGroupFilter(e.target.value)} className="h-8 rounded-ctl border border-line bg-panel px-2 text-sm text-fg-2">
                    <option value="">All groups</option>{policyGroups.map((g) => <option key={g} value={g}>Group: {g}</option>)}
                  </select>
            )}
            {filter !== 'former' && (
              <label className="inline-flex items-center gap-2 text-xs text-fg-3">
                Rank by
                <select aria-label="Rank by" value={preset} onChange={(e) => setPreset(e.target.value)} className="h-8 rounded-ctl border border-line bg-panel px-2 text-sm text-fg">
                  {RANK_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                  {preset === 'custom' && <option value="custom" disabled>Custom (column header)</option>}
                </select>
              </label>
            )}
            <InfoHint>Suspended = sign-in off and Claude requests blocked; Restore undoes it. Former = removed or invite revoked, kept from the offboarding records. Active = made a model request in the range. Near or over cap = at or above 75% of the effective monthly cap. Never signed in = no sign-in on record: not on the gateway's spend meter, no session in 30 days, no activity in the range. Outdated client = from telemetry, older than the newest version seen.</InfoHint>
            {uc.data?.error && <span className="inline-flex items-center gap-1 text-sm text-fg-3"><Info size={12} aria-hidden /> client telemetry unavailable</span>}
            {samePolicy && <span className="text-xs text-fg-3">Everyone gets {samePolicy.index != null ? <Link to={keepRange(`/access/policies/${samePolicy.index}`, search)} className="text-accent hover:underline"><span className="font-mono">#{samePolicy.index}</span> {policies[samePolicy.index] ?? ''}</Link> : 'no policy (gateway defaults)'}</span>}
            <Provenance source="Cognito ListUsers · audit log · CloudWatch telemetry · spend meter" note={note} queries={d?.queries} className="ml-auto" />
          </div>
          {canManage && filter !== 'former' && <BulkBar selected={selected} people={d?.users ?? []} capsEnforced={!!onboarding.data?.capsEnforced} onClear={() => setSelected(new Set())}
            groups={{ names: policyGroups, writable: !!gr.data?.writable && !gr.data.managedElsewhere, limits: quotas.data?.limits ?? null, groupLimitMode: gr.data?.groupLimitMode ?? 'min' }} />}
          {filter === 'former' ? (off.error ? <Unavailable title="Offboarding records unavailable" message="The Admin Center couldn't read its offboarding records from the config bucket." /> : !off.data ? <Rows n={4} /> : <FormerTable records={former} personHref={personHref} />)
          : !d ? <Rows n={6} /> : (
            <DataTable id="people-v2" urlState="" columnChooser autoHideEmpty data={shownRows} columns={cols} rowHref={(r) => personHref(r.sub)} selection={selection} forceHidden={[...(foldGroups || samePolicy ? ['groups'] : []), ...(foldSeen ? ['lastSeen'] : [])]}
              defaultSort={DEFAULT_SORT}
              defaultHidden={[...(policyGroups.length ? [] : ['groups']), 'client', 'Uses', 'errorRate', 'Tokens', 'USD', 'Today', 'Sessions', 'capUse', 'signins', 'desktopFetches']}
              searchable="Search name, email or group…" searchFn={matchesPerson}
              empty={<Empty title={filter === 'all' ? 'No users in the pool' : 'No users match this filter'} action={filter !== 'all' ? <button type="button" className="text-accent" onClick={() => setFilter('all')}>Show all</button> : undefined} />} />
          )}
        </Panel>
        </Fill>
      )}
      {d && (d.groups.length === 0 && d.orphans.length === 0
        ? <p className="text-xs text-fg-3 px-1">No Cognito groups · no orphaned principals{!d.groupsClaimConfigured && <> · <span title="oidc.groups_claim is not set, so every user resolves to the base policy">groups claim not set</span></>}</p>
        : (
        <details className="group">
          <summary className="cursor-pointer select-none text-sm text-fg-2 hover:text-fg list-none flex items-center gap-2"><ChevronRight size={12} className="transition-transform group-open:rotate-90" aria-hidden /> More: groups and orphans <span className="text-fg-3 tabular-nums">({d.groups.length} groups · {d.orphans.length} orphans)</span></summary>
          <div className="mt-3 grid gap-4 xl:grid-cols-2 items-start">
            <Panel icon={UsersRound} title={`Cognito groups → policies (${d.groups.length})`} subtitle="Cognito groups that select a policy per user" source="Cognito ListGroups · gateway.yaml managed.policies"
              note="Groups referenced by managed.policies[].match.groups select a policy per user."
              right={<span className="inline-flex items-center gap-1.5" title="oidc.groups_claim">Groups claim <StateChip state={d.groupsClaimConfigured} onLabel="Set" offLabel="Not set" />{!d.groupsClaimConfigured && <span className="inline-flex items-center gap-1 text-warn"><AlertTriangle size={11} aria-hidden /> all users get the base policy</span>}</span>}>
              {d.groups.length === 0 ? <Empty title="No Cognito groups" detail="Create groups (e.g. power-users, restricted) and reference them in managed.policies[].match.groups to vary models, tools and caps per user set." /> : (
                <DataTable<UsersResp['groups'][number]> id="people-cognito-groups" label="Cognito groups" dense data={d.groups} rowId={(g) => g.name} pagerWhenNeeded
                  searchable={d.groups.length > 10 ? 'Search groups…' : undefined} searchFn={(g, t) => g.name.toLowerCase().includes(t) || (g.description ?? '').toLowerCase().includes(t)}
                  columns={[
                    { id: 'name', header: 'Group', accessorFn: (g) => g.name, cell: ({ row: { original: g } }) => <span className="font-mono">{g.name}</span> },
                    { id: 'description', header: 'Description', enableSorting: false, cell: ({ row: { original: g } }) => <span className="text-fg-2">{g.description ?? '—'}</span> },
                    { id: 'policies', header: 'Policies', enableSorting: false, cell: ({ row: { original: g } }) => (g.usersInPolicy.length ? g.usersInPolicy.map((i) => <Link key={i} to={keepRange(`/access/policies/${i}`, search)} className="mr-1"><Badge sev="info" mono>#{i}</Badge></Link>) : <span className="text-fg-3">not referenced</span>) },
                  ]} />
              )}
            </Panel>
            <Panel icon={UserX} title={`Orphans (${d.orphans.length})`} subtitle="Deleted principals with recent activity in the audit log" source="Audit log · Cognito ListUsers">
              {d.orphans.length === 0 ? <Empty title="None" detail="Every principal seen in the audit log exists in Cognito." /> : (
                <DataTable<UsersResp['orphans'][number]> id="people-orphans" label="Orphans" dense data={d.orphans} rowId={(o) => o.sub} rowHref={(o) => personHref(o.sub)} pagerWhenNeeded defaultSort={{ id: 'lastSeen', desc: true }}
                  searchable={d.orphans.length > 10 ? 'Search email or sub…' : undefined} searchFn={(o, t) => (o.email ?? '').toLowerCase().includes(t) || o.sub.includes(t)}
                  columns={[
                    { id: 'who', header: 'Principal', accessorFn: (o) => o.email ?? o.sub, cell: ({ row: { original: o } }) => <span><Link to={personHref(o.sub)} className="text-accent">{o.email ?? <Mono>{o.sub}</Mono>}</Link>{o.former && <Badge sev="off" className="ml-2">Former</Badge>}</span> },
                    // null when the audit log has no request count for them (seen live: it crashed the whole page)
                    { id: 'requests', header: 'Requests', accessorFn: (o) => o.requests ?? undefined, sortDescFirst: true, sortUndefined: 'last', cell: ({ row: { original: o } }) => (o.requests == null ? dash : <span className="tabular-nums">{o.requests.toLocaleString('en-US')}</span>) },
                    { id: 'lastSeen', header: 'Last seen', accessorFn: (o) => o.lastSeen ?? undefined, sortUndefined: 'last', cell: ({ row: { original: o } }) => ago(o.lastSeen) },
                  ]} />
              )}
            </Panel>
          </div>
        </details>
      ))}
    </Page>
  );
}
