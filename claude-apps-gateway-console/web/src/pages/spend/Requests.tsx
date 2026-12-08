// Models & spend › Cap requests (/spend/requests): people's requests for a higher monthly cap, pending
// first, and the decision. Approve this month only (reverts at the next month),
// as a standing cap, or with no cap; or deny, with a note they see. Viewers read; the admin decides. The database
// panel sets how soon the requests database pauses when idle.
// Built for hundreds waiting (the 500-person scale test): the queue pages, searches names,
// emails and reasons, and filters by team; the admin selects requests across pages and approves or denies them in one
// go, each for the amount its person asked; the inbox lists the newest notices with Show more and marks read only the
// ones it showed.
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { ColumnDef } from '@tanstack/react-table';
import { BellRing, CheckCircle2, Database, Gauge, Inbox as InboxIcon, Wand2, X, XCircle } from 'lucide-react';
import { NoticeList } from '@/pages/me/MySpend';
import { Page } from '@/components/page';
import { Badge, Empty, KV, Panel, PersonCell, Pills, Rows, Sheet, Unavailable, cn } from '@/components/ui';
import { DataTable, type TableSelection } from '@/components/DataTable';
import { SearchSelect, SEARCH_SELECT_AFTER } from '@/components/SearchSelect';
import { errorText } from '@/components/feedback';
import { BTN, PRIMARY } from '@/components/policy/edit/DraftsPanel';
import { useIsAdmin } from '@/lib/access';
import { ago, fmtDateTime, fmtUsd } from '@/lib/format';
import { useWidth } from '@/lib/useWidth';
import {
  PRESET_LABEL, SOURCE_LABEL, STATUS_LABEL, TYPE_LABEL, decider, usd, utcDay, useApprovalRules, useSaveRules, useAdminInbox, useBulkDecide, useDbSettings, useDecide, useMarkAllRead, useMarkRead, useRequestDetail, useRequestQueue, useSaveWarnings, useSetPausePreset, useWarningSettings,
  type ApprovalRules, type ApprovalType, type BulkApproval, type BulkResult, type QueueRow, type RequestStatus, type RulesInput,
} from '@/lib/quota';

const STATUS_SEV = { pending: 'info', approved: 'ok', auto_approved: 'ok', denied: 'bad', cancelled: 'off', expired: 'off' } as const;
const VIEWS: Array<{ id: string; label: string; status: string }> = [
  { id: 'pending', label: 'Waiting', status: 'pending' }, { id: 'decided', label: 'Decided', status: 'approved,auto_approved,denied' },
  { id: 'all', label: 'All', status: '' },
];
/** A moment in UTC, labelled ("Nov 30, 22:47 UTC"), as Logs, cap history and the month's reset are. */
const when = (iso: string) => `${new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })} UTC`;
/** Rows per page of the queue: the API's default page. */
const PAGE = 50;
/** Where the cap a request was filed against came from, in the admin's words (SOURCE_LABEL speaks to the person). */
const SOURCE_SHORT: Record<QueueRow['currentSource'], string> = { user: 'own cap', rbac_group: 'group cap', organization: 'organization default', none: 'no cap' };
const personName = (r: QueueRow) => r.person?.name || r.person?.email || r.sub;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
/** How much more a month the request asks for than the cap it was filed against. */
const increaseOf = (r: QueueRow) => (r.currentCapCents == null ? 0 : Math.max(0, r.requestedCapCents - r.currentCapCents));
const ACTION_BTN = 'inline-flex h-7 items-center rounded-ctl border border-line bg-panel px-2.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';

export function Requests() {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const { id } = useParams();
  const admin = useIsAdmin();
  const view = VIEWS.find((v) => v.id === sp.get('view')) ?? VIEWS[0];
  const q = sp.get('q') ?? '', team = sp.get('team') ?? '';
  const page = Math.max(1, Math.floor(Number(sp.get('page'))) || 1);
  /** View changes replace the history entry (Back leaves the page); a new filter starts again at page 1. */
  const setParams = (patch: Record<string, string | null>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) { if (v == null || v === '') n.delete(k); else n.set(k, v); }
    setSp(n, { replace: true });
  };
  // Search: typed here, debounced into the URL and so into the API query (name, email, reason).
  const [qText, setQText] = useState(q);
  useEffect(() => { setQText(q); }, [q]);
  useEffect(() => { if (qText.trim() === q) return; const t = setTimeout(() => setParams({ q: qText.trim() || null, page: null }), 300); return () => clearTimeout(t); }, [qText]); // eslint-disable-line react-hooks/exhaustive-deps
  const queue = useRequestQueue({ status: view.status, team, q, page });
  const data = queue.data;
  const rows = useMemo(() => data?.rows ?? [], [data]);
  // The selection lives across pages, searches and filters until it's decided or cleared; each picked row is kept as
  // it was shown, so the bulk sheet can list requests that are no longer on this page.
  const [picked, setPicked] = useState<Map<string, QueueRow>>(() => new Map());
  const [bulk, setBulk] = useState<'approved' | 'denied' | null>(null);
  const selectable = admin && view.id !== 'decided';
  const selection = useMemo<TableSelection<QueueRow> | undefined>(() => (selectable ? {
    selected: new Set(picked.keys()),
    onChange: (next) => setPicked((prev) => { const m = new Map<string, QueueRow>(); for (const k of next) { const r = prev.get(k) ?? rows.find((x) => x.id === k); if (r) m.set(k, r); } return m; }),
    rowId: (r) => r.id, label: personName, canSelect: (r) => (r.status === 'pending' ? true : 'Already decided'),
  } : undefined), [selectable, picked, rows]);
  // A page past the end (its last requests were just decided, or a filter shortened the list): show the last page.
  useEffect(() => {
    if (data && !data.rows.length && data.total > 0 && page > 1) setParams({ page: String(Math.max(1, Math.ceil(data.total / (data.limit || PAGE)))) });
  }, [data, page]); // eslint-disable-line react-hooks/exhaustive-deps
  // Requests decided elsewhere (the single-request sheet, another admin) leave the selection when they show as decided.
  useEffect(() => {
    const done = rows.filter((r) => r.status !== 'pending' && picked.has(r.id));
    if (done.length) setPicked((prev) => { const m = new Map(prev); for (const r of done) m.delete(r.id); return m; });
  }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const chosen = useMemo(() => [...picked.values()], [picked]);
  const onThisPage = chosen.filter((r) => rows.some((x) => x.id === r.id)).length;
  const teams = data?.teams ?? [];
  const filtered = !!(q || team);
  const search = sp.toString();
  // Below this width (a 1280 px screen) teams move under the person, so the reason and the age stay in view.
  const [boxW, boxRef] = useWidth<HTMLDivElement>();
  const narrow = boxW != null && boxW < 1100;
  const teamsOf = (r: QueueRow) => (r.person?.teams ?? []).join(', ');
  const cols = useMemo<ColumnDef<QueueRow, unknown>[]>(() => [
    { id: 'person', header: 'Person', enableSorting: false, cell: ({ row: { original: r } }) => (
      <div className="min-w-0">
        <PersonCell email={r.person?.email ?? null} name={r.person?.name ?? null} sub={r.sub} hideSub={!!r.person?.email} />
        {narrow && teamsOf(r) && <div className="truncate pl-[38px] text-xs text-fg-3" title={teamsOf(r)}>{teamsOf(r)}</div>}
      </div>
    ) },
    { id: 'teams', header: 'Teams', enableSorting: false, cell: ({ row: { original: r } }) => { const t = r.person?.teams ?? []; return t.length ? <span className="block max-w-[10rem] truncate text-fg-2" title={t.join(', ')}>{t.join(', ')}</span> : <span className="text-fg-3">none</span>; } },
    { id: 'asked', header: 'Asked for', enableSorting: false, cell: ({ row: { original: r } }) => (
      <div className="whitespace-nowrap tabular-nums"><div className="font-medium text-fg">{usd(r.requestedCapCents)}</div>
        <div className="text-xs text-fg-3">{increaseOf(r) ? `+${usd(increaseOf(r))} · ` : ''}{r.wantsTemporary ? 'this month only' : 'standing'}</div></div>
    ) },
    // The cap and the spend when they asked, in one cell: the spend reads against the cap it was under.
    { id: 'had', header: 'When they asked', enableSorting: false, cell: ({ row: { original: r } }) => (
      <div className="whitespace-nowrap tabular-nums"><div className="text-fg-2">{usd(r.currentCapCents)} <span className="text-xs text-fg-3">{SOURCE_SHORT[r.currentSource]}</span></div><div className="text-xs text-fg-3">{usd(r.currentSpendCents)} spent</div></div>
    ) },
    { id: 'why', header: 'Why', enableSorting: false, meta: { className: 'w-full max-w-0' }, cell: ({ row: { original: r } }) => <span className="block truncate text-fg-2" title={r.justification}>{r.justification}</span> },
    { id: 'status', header: 'Status', enableSorting: false, cell: ({ row: { original: r } }) => <Badge sev={STATUS_SEV[r.status]}>{STATUS_LABEL[r.status]}</Badge> },
    { id: 'filed', header: 'Filed', enableSorting: false, cell: ({ row: { original: r } }) => <span className="whitespace-nowrap text-fg-3" title={fmtDateTime(r.createdAt)}>{ago(r.createdAt)}</span> },
  ], [narrow]); // eslint-disable-line react-hooks/exhaustive-deps
  // Every row under Waiting is waiting: no Status column there.
  const folded = [...(view.id === 'pending' ? ['status'] : []), ...(narrow ? ['teams'] : [])];
  const toolbar = (
    <div ref={boxRef} className="mb-3 flex flex-wrap items-center gap-2">
      <input type="search" aria-label="Search requests" value={qText} onChange={(e) => setQText(e.target.value)} placeholder="Search name, email or reason…"
        className="w-64 max-w-full rounded-ctl border border-line bg-panel-2 px-2 py-1 text-sm text-fg outline-none focus:border-accent" />
      {teams.length > 0 && (teams.length > SEARCH_SELECT_AFTER
        ? <SearchSelect label="Filter by team" className="w-56" value={team} onChange={(v) => setParams({ team: v || null, page: null })} placeholder="Search teams…" options={[{ value: '', label: 'All teams' }, ...teams.map((t) => ({ value: t, label: t }))]} />
        : (
          <select aria-label="Filter by team" value={team} onChange={(e) => setParams({ team: e.target.value || null, page: null })} className="h-8 rounded-ctl border border-line bg-panel px-2 text-sm text-fg-2">
            <option value="">All teams</option>{teams.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        ))}
      {filtered && <button type="button" className="text-sm text-accent" onClick={() => { setQText(''); setParams({ q: null, team: null, page: null }); }}>Clear filters</button>}
      {data && <span className="ml-auto text-xs tabular-nums text-fg-3">{plural(data.total, 'request')}{filtered ? ' match' : ''}</span>}
    </div>
  );
  return (
    <Page>
      <Panel icon={InboxIcon} title="Cap requests" subtitle={data?.pending != null ? `${data.pending.toLocaleString('en-US')} waiting` : undefined}
        right={<Pills ariaLabel="Show" options={VIEWS.map((v) => ({ id: v.id, label: v.label }))} value={view.id} onChange={(v) => setParams({ view: v === 'pending' ? null : v, page: null })} />}
        source="Admin Center requests database · gateway admin API">
        {toolbar}
        {chosen.length > 0 && (
          <div role="toolbar" aria-label="Bulk decisions" className="mb-2 flex flex-wrap items-center gap-2 rounded-ctl border border-line bg-accent-soft px-3 py-1.5 text-sm">
            <span className="font-medium tabular-nums text-fg">{chosen.length.toLocaleString('en-US')} selected</span>
            {chosen.length > onThisPage && <span className="text-fg-3">({(chosen.length - onThisPage).toLocaleString('en-US')} on other pages)</span>}
            <span className="text-fg-3" aria-hidden>·</span>
            <span className="tabular-nums text-fg-2">+{usd(chosen.reduce((n, r) => n + increaseOf(r), 0))} a month as asked</span>
            <button type="button" className={ACTION_BTN} onClick={() => setBulk('approved')}>Approve…</button>
            <button type="button" className={ACTION_BTN} onClick={() => setBulk('denied')}>Deny…</button>
            <button type="button" className="ml-auto text-sm text-fg-2 hover:text-fg" onClick={() => setPicked(new Map())}>Clear selection</button>
          </div>
        )}
        {queue.error && !data ? <Unavailable title="Requests unavailable" message={errorText(queue.error)} /> : !data ? <Rows n={5} /> : (
          <DataTable<QueueRow> id="requests-v2" label="Cap requests" data={rows} columns={cols} rowId={(r) => r.id} selection={selection} forceHidden={folded}
            rowHref={(r) => `/spend/requests/${r.id}${search ? `?${search}` : ''}`}
            server={{ total: data.total, page: page - 1, pageSize: data.limit || PAGE, onPage: (p) => setParams({ page: p > 0 ? String(p + 1) : null }), loading: queue.isPlaceholderData || queue.isFetching }}
            pagerWhenNeeded
            empty={filtered
              ? <Empty title="No requests match" detail="Try another name, email, reason or team." action={<button type="button" className="text-accent" onClick={() => { setQText(''); setParams({ q: null, team: null, page: null }); }}>Clear filters</button>} />
              : <Empty title={view.id === 'pending' ? 'Nothing waiting' : 'No requests'} detail="People ask from My spend, or from the link in the message the gateway shows when they reach their cap." />} />
        )}
      </Panel>
      <AdminInbox />
      <RulesPanel />
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <WarningsPanel />
        <DatabasePanel />
      </div>
      <DecisionSheet id={id ?? null} onClose={() => navigate({ pathname: '/spend/requests', search })} />
      <BulkDecisionSheet outcome={bulk} rows={chosen} search={search} onClose={() => setBulk(null)}
        onDecided={(ids) => setPicked((prev) => { const m = new Map(prev); for (const k of ids) m.delete(k); return m; })} />
    </Page>
  );
}

/**
 * Approve or deny the selected requests together. Each is decided for the amount its person asked, as a single
 * decision would be; the sheet sends them in parts and then lists, per request, what happened. A cap someone changed
 * since the person asked is left for the admin to open, and "No cap" is never given in bulk.
 */
function BulkDecisionSheet({ outcome, rows, search, onClose, onDecided }: { outcome: 'approved' | 'denied' | null; rows: QueueRow[]; search: string; onClose: () => void; onDecided: (ids: string[]) => void }) {
  const run = useBulkDecide();
  const [type, setType] = useState<BulkApproval>('as_asked');
  const [note, setNote] = useState('');
  const [done, setDone] = useState(0);
  const [results, setResults] = useState<BulkResult[] | null>(null);
  // The rows as they were when the sheet opened: deciding takes them out of the selection, the list stays.
  const [list, setList] = useState<QueueRow[]>([]);
  useEffect(() => { if (outcome) { setType('as_asked'); setNote(''); setDone(0); setResults(null); setList(rows); run.reset(); } }, [outcome]); // eslint-disable-line react-hooks/exhaustive-deps
  const approving = outcome === 'approved';
  const temporary = (r: QueueRow) => type === 'this_period' || (type === 'as_asked' && r.wantsTemporary);
  const nTemp = list.filter(temporary).length;
  const byId = useMemo(() => new Map((results ?? []).map((x) => [x.id, x])), [results]);
  const failed = (results ?? []).filter((x) => !x.ok);
  const ordered = results ? [...list].sort((a, b) => Number(byId.get(a.id)?.ok ?? false) - Number(byId.get(b.id)?.ok ?? false)) : list;
  const verb = approving ? 'Approve' : 'Deny';
  const go = async () => {
    try {
      const rs = await run.run(list.map((r) => r.id), { outcome: approving ? 'approved' : 'denied', ...(approving ? { approvalType: type } : {}), ...(note.trim() ? { note: note.trim() } : {}) }, setDone);
      setResults(rs);
      // Decided now, or never decidable from here (decided by someone else, gone): out of the selection.
      onDecided(rs.filter((x) => x.ok || x.code === 'decided' || x.code === 'not_found').map((x) => x.id));
    } catch { /* run.error says why */ }
  };
  const title = results ? `${approving ? 'Approved' : 'Denied'} ${(results.length - failed.length).toLocaleString('en-US')} of ${plural(list.length, 'request')}` : `${verb} ${plural(list.length, 'request')}`;
  const types: Array<{ id: BulkApproval; label: string }> = [{ id: 'as_asked', label: 'As each asked' }, { id: 'this_period', label: 'This month only' }, { id: 'standing', label: 'Standing cap' }];
  const footer = results
    ? <div className="flex justify-end"><button type="button" className={PRIMARY} onClick={onClose}>Done</button></div>
    : (
      <div className="flex items-center justify-end gap-2">
        <button type="button" className={BTN} disabled={run.busy} onClick={onClose}>Cancel</button>
        <button type="button" className={PRIMARY} disabled={run.busy || !list.length} aria-busy={run.busy || undefined} onClick={() => { void go(); }}>
          {run.busy ? `${approving ? 'Approving' : 'Denying'}… ${done.toLocaleString('en-US')} of ${list.length.toLocaleString('en-US')}` : `${verb} ${plural(list.length, 'request')}`}
        </button>
      </div>
    );
  return (
    <Sheet open={!!outcome} onClose={onClose} title={title} busy={run.busy} dirty={!results && note.trim() ? 'your note' : undefined} footer={footer} backLabel="Cap requests">
      <div className="space-y-4">
        {!results && (
          <>
            <KV rows={[
              ['Requests', plural(list.length, 'person', 'people')],
              ...(approving ? [['A month, in all', <span key="i" className="tabular-nums">+{usd(list.reduce((n, r) => n + increaseOf(r), 0))}</span>] as [string, ReactNode]] : []),
            ]} />
            {approving && (
              <div className="space-y-2">
                <Pills ariaLabel="Approve as" options={types} value={type} onChange={setType} />
                <p className="text-xs text-fg-3">{type === 'as_asked'
                  ? `${plural(nTemp, 'request')} for this month only (back to what they had at the start of next month), ${plural(list.length - nTemp, 'standing cap')}.`
                  : type === 'this_period' ? 'Each is raised now and goes back to what they had at the start of next month.' : 'Each amount they asked for becomes their own monthly cap.'}
                  {' '}Everyone gets the amount they asked for; a cap that changed since they asked is left for you to open. No cap (an exemption) is decided one request at a time.</p>
              </div>
            )}
            <label className="block text-sm"><span className="text-fg-2">{approving ? 'Note to them (optional)' : 'Why (they see this)'}</span>
              <textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder={approving ? undefined : 'For example: the budget for this month is committed.'}
                className="mt-1 block w-full rounded-ctl border border-line bg-panel px-2 py-1.5" />
            </label>
            {run.error && <p role="alert" className="text-sm text-bad">{run.error}</p>}
          </>
        )}
        {results && failed.length > 0 && (
          <p role="status" className="text-sm text-fg-2">{plural(failed.length, 'request')} {failed.length === 1 ? 'was' : 'were'} not decided. Those still waiting stay selected; open one to decide it on its own.</p>
        )}
        <ul aria-label="Requests in this decision" className="max-h-[55vh] divide-y divide-line/60 overflow-y-auto rounded-ctl border border-line">
          {ordered.map((r) => {
            const res = byId.get(r.id);
            return (
              <li key={r.id} className="flex items-start gap-3 px-3 py-2 text-sm">
                {res && (res.ok ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-ok" aria-label="Decided" /> : <XCircle size={15} className="mt-0.5 shrink-0 text-bad" aria-label="Not decided" />)}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-fg" title={r.person?.email ?? r.sub}>{personName(r)}</div>
                  {res && !res.ok
                    ? <div className="text-xs text-bad">{res.message ?? 'Not decided.'} <Link to={`/spend/requests/${r.id}${search ? `?${search}` : ''}`} className="text-accent" onClick={onClose}>Open</Link></div>
                    : <div className="truncate text-xs text-fg-3" title={r.justification}>{r.justification}</div>}
                </div>
                <div className="shrink-0 text-right tabular-nums">
                  <div className="text-fg-2">{usd(r.currentCapCents)} → <b className="font-semibold text-fg">{usd(r.requestedCapCents)}</b></div>
                  {approving && <div className="text-xs text-fg-3">{temporary(r) ? 'this month only' : 'standing'}</div>}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </Sheet>
  );
}

function DecisionSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  const d = useRequestDetail(id);
  const admin = useIsAdmin();
  const decide = useDecide();
  const [type, setType] = useState<ApprovalType>('this_period');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const r = d.data?.request;
  const pending = r?.status === 'pending';
  const capUsd = amount === '' ? undefined : Number(amount);
  const amountBad = type !== 'exempt' && capUsd !== undefined && (!Number.isFinite(capUsd) || capUsd <= 0);
  const expected = d.data?.live ? { capUsd: d.data.live.capUsd, source: d.data.live.source } : undefined;
  const act = async (outcome: 'approved' | 'denied') => {
    if (!id) return;
    try {
      await decide.run(id, { outcome, ...(outcome === 'approved' ? { approvalType: type, ...(capUsd !== undefined && type !== 'exempt' ? { capUsd } : {}) } : {}), note: note.trim() || undefined, expected });
      setNote(''); setAmount(''); onClose();
    } catch { /* decide.error shows it */ }
  };
  const types = useMemo(() => (['this_period', 'standing', 'exempt'] as ApprovalType[]).map((t) => ({ id: t, label: TYPE_LABEL[t] })), []);
  return (
    <Sheet open={!!id} onClose={onClose} title="Cap request" busy={decide.busy} dirty={note || amount ? 'your decision' : undefined}>
      {!d.data ? (d.error ? <Unavailable title="Request unavailable" message={errorText(d.error)} /> : <Rows n={6} />) : (
        <div className="space-y-5">
          <KV rows={[
            ['Person', <PersonCell key="p" email={d.data.person?.email ?? null} name={d.data.person?.name ?? null} sub={r!.sub} hideSub={!!d.data.person?.email} />],
            ['Teams', d.data.person?.teams.length ? d.data.person.teams.join(', ') : 'none'],
            ['Asked for', <span key="a" className="font-medium">{usd(r!.requestedCapCents)} a month{r!.wantsTemporary ? ' (this month only)' : ''}</span>],
            ['When filed', `${usd(r!.currentCapCents)} (${SOURCE_LABEL[r!.currentSource]}), ${usd(r!.currentSpendCents)} spent`],
            ['Now', d.data.live ? `${d.data.live.capUsd == null ? 'no cap' : fmtUsd(d.data.live.capUsd)} (${SOURCE_LABEL[d.data.live.source]}${d.data.live.sourceGroup ? `: ${d.data.live.sourceGroup}` : ''}), ${fmtUsd(d.data.live.spendUsd ?? 0)} spent` : 'No meter row'],
            ['Status', <Badge key="s" sev={STATUS_SEV[r!.status as RequestStatus]}>{STATUS_LABEL[r!.status as RequestStatus]}</Badge>],
          ]} />
          <div><h3 className="text-xs uppercase tracking-wide text-fg-3">Why</h3><p className="mt-1 text-sm whitespace-pre-wrap break-words">{r!.justification}</p></div>
          {r!.ruleOutcome && <p className="text-xs text-fg-3">Rules: {r!.ruleOutcome.reasons.join('; ') || 'no reasons recorded'}.</p>}
          {d.data.decision && (
            <div className="rounded-ctl border border-line p-3 text-sm">
              <p><span className="font-medium">{d.data.decision.outcome === 'approved' ? 'Approved' : 'Denied'}</span> by {decider(d.data.decision.decidedBy)} on {when(d.data.decision.createdAt)}{d.data.decision.approvalType ? `: ${TYPE_LABEL[d.data.decision.approvalType]}${d.data.decision.capCents != null ? `, ${usd(d.data.decision.capCents)}` : ''}` : ''}.</p>
              {d.data.decision.note && <p className="mt-1 text-fg-2">{d.data.decision.note}</p>}
            </div>
          )}
          {d.data.temporary && <p className="text-sm text-fg-2">A this-month-only cap of {d.data.temporary.setUsd == null ? 'no cap' : fmtUsd(d.data.temporary.setUsd)} is in force until {utcDay(d.data.temporary.until)} (UTC).</p>}
          {pending && admin && (
            <div className="space-y-3 border-t border-line pt-4">
              <Pills ariaLabel="Approve as" options={types} value={type} onChange={setType} />
              <p className="text-xs text-fg-3">{type === 'this_period' ? 'Raise it now; at the start of next month it goes back to what they had.' : type === 'standing' ? 'The new amount becomes their own monthly cap.' : 'They get no cap at all (it overrides group and organization caps).'}</p>
              {type !== 'exempt' && (
                <label className="block text-sm"><span className="text-fg-2">Cap (USD a month)</span>
                  <input inputMode="decimal" value={amount} placeholder={((r!.requestedCapCents) / 100).toFixed(2)} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
                    className={cn('mt-1 block w-40 rounded-ctl border bg-panel px-2 py-1.5 tabular-nums', amountBad ? 'border-bad' : 'border-line')} />
                </label>
              )}
              <label className="block text-sm"><span className="text-fg-2">Note to them (optional)</span>
                <textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 block w-full rounded-ctl border border-line bg-panel px-2 py-1.5" />
              </label>
              {decide.error && <p role="alert" className="text-sm text-bad">{decide.error}</p>}
              <div className="flex gap-2">
                <button type="button" className={PRIMARY} disabled={decide.busy || amountBad} onClick={() => act('approved')}>{decide.busy ? 'Saving…' : 'Approve'}</button>
                <button type="button" className={BTN} disabled={decide.busy} onClick={() => act('denied')}>Deny</button>
              </div>
            </div>
          )}
          {pending && !admin && <p className="text-sm text-fg-3">You have view-only access: the admin decides.</p>}
          {d.data.history.length > 0 && (
            <div><h3 className="text-xs uppercase tracking-wide text-fg-3">Their earlier requests</h3>
              <ul className="mt-1 divide-y divide-line text-sm">{d.data.history.map((h) => <li key={h.id} className="flex gap-3 py-1.5"><span className="text-fg-3">{when(h.createdAt)}</span><span className="tabular-nums">{usd(h.requestedCapCents)}</span><Badge sev={STATUS_SEV[h.status]}>{STATUS_LABEL[h.status]}</Badge></li>)}</ul>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

/** How many notices the inbox shows at first; each Show more adds twice as many. */
const INBOX_STEP = 10;
/** True once the element has been on screen (a quarter of it). Without IntersectionObserver (tests, old browsers): at once. */
function useSeen<T extends Element>(): [RefObject<T>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (seen || !ref.current) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setSeen(true); io.disconnect(); } }, { threshold: 0.25 });
    io.observe(ref.current);
    return () => io.disconnect();
  });
  return [ref, seen];
}
/** The API lists at most this many of the newest. */
const INBOX_MAX = 200;
/**
 * The admin's notifications: digests of new, withdrawn and automatically approved requests, temporary caps that
 * couldn't be restored. Newest first, INBOX_STEP at a time. Only the notices on screen are marked read (after a
 * moment), never ones that are only loaded; Mark all read covers the rest. Viewers read them without marking.
 */
function AdminInbox() {
  const [shown, setShown] = useState(INBOX_STEP);
  const inbox = useAdminInbox(true, Math.max(50, Math.min(INBOX_MAX, shown)));
  const admin = useIsAdmin(); const mark = useMarkRead('admin'); const markAll = useMarkAllRead('admin');
  const rows = inbox.data?.rows ?? [];
  const visible = rows.slice(0, shown);
  const unreadShown = visible.filter((n) => !n.readAt);
  // Marked read 2 s after the panel is on screen (it sits below the queue), with the count each showed: a digest that
  // gathers more in the meantime stays unread.
  const [box, onScreen] = useSeen<HTMLDivElement>();
  const key = unreadShown.map((n) => `${n.id}:${n.count ?? 1}`).join(',');
  useEffect(() => {
    if (!admin || !onScreen || !unreadShown.length) return;
    const t = setTimeout(() => mark.run(unreadShown.map((n) => n.id), Object.fromEntries(unreadShown.map((n) => [n.id, n.count ?? 1]))).catch(() => undefined), 2000);
    return () => clearTimeout(t);
  }, [admin, onScreen, key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!inbox.data || rows.length === 0) return null;
  const total = inbox.data.total ?? rows.length;
  const listable = Math.min(total, INBOX_MAX);
  const unread = inbox.data.unread;
  const right = admin && unread > unreadShown.length
    ? <button type="button" className="text-sm text-accent disabled:text-fg-3" disabled={markAll.busy} onClick={() => { void markAll.run().catch(() => undefined); }}>Mark all read</button>
    : undefined;
  return (
    <Panel icon={BellRing} title="Notifications" subtitle={unread ? `${unread.toLocaleString('en-US')} new` : undefined} right={right}>
      <div ref={box}><NoticeList rows={visible} linkable /></div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-fg-3">
        <span className="tabular-nums">{visible.length.toLocaleString('en-US')} of {total.toLocaleString('en-US')}{total > INBOX_MAX && visible.length >= INBOX_MAX ? ` · the newest ${INBOX_MAX} are listed; notices are kept 90 days` : ''}</span>
        {visible.length < listable && <button type="button" className="text-sm text-accent" onClick={() => setShown((n) => Math.min(listable, n + INBOX_STEP * 2))}>Show more</button>}
      </div>
    </Panel>
  );
}

/* ---------- automatic approval ---------- */
type RuleDraft = { enabled: boolean; maxCap: string; maxInc: string; maxPct: string; maxAuto: string; maxReq: string; teams: string[] };
const toDraft = (r: ApprovalRules): RuleDraft => ({ enabled: r.enabled, maxCap: r.maxCapUsd == null ? '' : String(r.maxCapUsd), maxInc: r.maxIncreaseUsd == null ? '' : String(r.maxIncreaseUsd),
  maxPct: r.maxIncreasePct == null ? '' : String(r.maxIncreasePct), maxAuto: String(r.maxAutoPerPersonPerPeriod), maxReq: String(r.maxRequestsPerPeriod), teams: [...r.excludedTeams] });
/** The draft as the API takes it, or what's wrong with it (the API checks the same things). */
function checkDraft(d: RuleDraft, lim: ApprovalRules['limits']): { ok: true; value: RulesInput } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const money = (s: string, label: string) => { if (!s.trim()) return null; const n = Number(s); if (!Number.isFinite(n) || n <= 0 || n > lim.maxCapUsd) { problems.push(`${label}: more than $0 and at most $${lim.maxCapUsd.toLocaleString()}.`); return null; } return Math.round(n * 100) / 100; };
  const whole = (s: string, lo: number, hi: number, label: string) => { const n = Number(s); if (!s.trim() || !Number.isInteger(n) || n < lo || n > hi) { problems.push(`${label}: a whole number from ${lo} to ${hi}.`); return lo; } return n; };
  const maxCapUsd = money(d.maxCap, 'New cap'); const maxIncreaseUsd = money(d.maxInc, 'Increase');
  const maxIncreasePct = d.maxPct.trim() ? whole(d.maxPct, 1, lim.maxIncreasePct, 'Increase in percent') : null;
  const maxAutoPerPersonPerPeriod = whole(d.maxAuto, 1, lim.maxAutoPerPersonPerPeriod, 'Automatic approvals per person');
  const maxRequestsPerPeriod = whole(d.maxReq, 1, lim.maxRequestsPerPeriod, 'Requests per person');
  if (d.enabled && !d.maxCap.trim() && !d.maxInc.trim() && !d.maxPct.trim()) problems.push('Set at least one limit, or every request would be approved automatically.');
  return problems.length ? { ok: false, problems } : { ok: true, value: { enabled: d.enabled, maxCapUsd, maxIncreaseUsd, maxIncreasePct, maxAutoPerPersonPerPeriod, maxRequestsPerPeriod, excludedTeams: d.teams } };
}
const sameDraft = (a: RuleDraft, b: RuleDraft) => JSON.stringify(a) === JSON.stringify(b);
const dollars = (n: number) => `$${n.toLocaleString(undefined, { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** One line per rule, as the admin reads them. */
function ruleLines(r: ApprovalRules): string[] {
  const inc = [r.maxIncreaseUsd != null && `${dollars(r.maxIncreaseUsd)}`, r.maxIncreasePct != null && `${r.maxIncreasePct}% of their current cap`].filter(Boolean) as string[];
  return [
    r.maxCapUsd != null ? `The new cap is at most ${dollars(r.maxCapUsd)} a month.` : 'Any new cap (no limit on the amount).',
    inc.length ? `The increase is at most ${inc.join(' and at most ')}${inc.length > 1 ? ' (the lower wins)' : ''}.` : 'Any increase.',
    `At most ${r.maxAutoPerPersonPerPeriod} automatic approval${r.maxAutoPerPersonPerPeriod === 1 ? '' : 's'} per person a month.`,
    r.excludedTeams.length ? `Never for ${r.excludedTeams.join(', ')}: an admin decides.` : 'No groups are left out.',
  ];
}
function Field({ id, label, hint, prefix, suffix, value, onChange, width = 'w-28' }: { id: string; label: string; hint?: string; prefix?: string; suffix?: string; value: string; onChange: (v: string) => void; width?: string }) {
  return (
    <label htmlFor={id} className="block text-sm">
      <span className="text-fg-2">{label}</span>
      <span className="mt-1 flex items-center gap-1.5">
        <span className="relative">
          {prefix && <span className="pointer-events-none absolute inset-y-0 left-2.5 grid place-items-center text-fg-3" aria-hidden>{prefix}</span>}
          <input id={id} inputMode="decimal" autoComplete="off" value={value} onChange={(e) => onChange(e.target.value.replace(/[^0-9.]/g, ''))}
            className={cn('h-9 rounded-ctl border border-line bg-panel pr-2 text-sm tabular-nums text-fg focus:border-accent focus:outline-none', prefix ? 'pl-6' : 'pl-2.5', width)} />
        </span>
        {suffix && <span className="text-fg-3">{suffix}</span>}
      </span>
      {hint && <span className="mt-1 block text-xs text-fg-3">{hint}</span>}
    </label>
  );
}
/** Automatic approval: when a request is approved without an admin. The admin changes it (with
 * people management on, since an approval writes the cap); viewers read it. */
function RulesPanel() {
  const r = useApprovalRules(); const admin = useIsAdmin(); const save = useSaveRules();
  const [draft, setDraft] = useState<RuleDraft | null>(null); const [team, setTeam] = useState('');
  if (!r.data) return null;
  const cur = r.data;
  const checked = draft ? checkDraft(draft, cur.limits) : null;
  const set = (k: keyof RuleDraft, v: RuleDraft[keyof RuleDraft]) => setDraft((d) => (d ? { ...d, [k]: v } : d));
  const addTeam = () => { const t = team.trim(); if (draft && t && !draft.teams.includes(t) && draft.teams.length < cur.limits.maxExcludedTeams) { set('teams', [...draft.teams, t]); setTeam(''); } };
  const stop = () => { setDraft(null); setTeam(''); save.reset(); };
  const submit = async () => { if (!checked?.ok) return; try { await save.run(checked.value, cur.version); stop(); } catch { /* shown below */ } };
  const status = <Badge sev={cur.enabled && cur.canChange ? 'ok' : 'off'}>{cur.enabled ? (cur.canChange ? 'On' : 'On, not acting') : 'Off'}</Badge>;
  return (
    <Panel icon={Wand2} title="Automatic approval" subtitle="Requests within these limits skip the queue" right={status}
      note="Checked when someone files a request. Within every limit, the cap is written straight away and the person and the admin inbox are told; otherwise the request waits here with the reason. Never automatic: removing a cap (an exemption). Each save is a new version, and each automatic approval records the version that approved it.">
      {!draft ? (
        <div className="space-y-3 pt-1">
          {!cur.canChange && <p className="rounded-ctl bg-panel-2 px-3 py-2 text-sm text-fg-2">People management is off on this Admin Center, so requests aren't approved automatically and these rules can't be changed. An automatic approval writes the cap, like any cap change.</p>}
          {cur.enabled
            ? <ul className="space-y-1 text-sm text-fg-2">{ruleLines(cur).map((l) => <li key={l} className="flex gap-2"><span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-fg-3" aria-hidden />{l}</li>)}</ul>
            : <p className="text-sm text-fg-2">Every request waits for an admin.</p>}
          <p className="text-xs text-fg-3">Each person may file up to {cur.maxRequestsPerPeriod} requests a month, automatic or not. {cur.updatedBy ? `Version ${cur.version}, set by ${cur.updatedBy}${cur.updatedAt ? ` on ${when(cur.updatedAt)}` : ''}.` : 'The defaults: nothing changed yet.'}</p>
          {admin && cur.canChange && <button type="button" className={BTN} onClick={() => setDraft(toDraft(cur))} aria-label="Change automatic approval">Change</button>}
        </div>
      ) : (
        <div className="space-y-5 pt-1">
          <label className="flex items-center gap-2 text-sm font-medium text-fg">
            <input type="checkbox" checked={draft.enabled} onChange={(e) => set('enabled', e.target.checked)} className="accent-[var(--accent)]" /> Approve automatically when a request is within these limits
          </label>
          <div className={cn('grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-4', !draft.enabled && 'opacity-60')}>
            <Field id="rule-cap" label="New cap at most" prefix="$" suffix="a month" value={draft.maxCap} onChange={(v) => set('maxCap', v)} hint="Empty: no limit" />
            <Field id="rule-inc" label="Increase at most ($)" prefix="$" value={draft.maxInc} onChange={(v) => set('maxInc', v)} hint="Empty: no limit" />
            <Field id="rule-pct" label="Increase at most (%)" suffix="of the current cap" value={draft.maxPct} onChange={(v) => set('maxPct', v.replace(/\./g, ''))} width="w-20" hint="With both, the lower wins" />
            <Field id="rule-auto" label="Automatic approvals per person" suffix="a month" value={draft.maxAuto} onChange={(v) => set('maxAuto', v.replace(/\./g, ''))} width="w-20" />
          </div>
          <div className={cn(!draft.enabled && 'opacity-60')}>
            <div className="text-sm text-fg-2">Never automatic for these groups</div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              {draft.teams.map((t) => (
                <span key={t} className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-panel-2 px-3 text-sm text-fg">{t}
                  <button type="button" onClick={() => set('teams', draft.teams.filter((x) => x !== t))} aria-label={`Remove ${t}`} className="-mr-1 grid h-5 w-5 place-items-center rounded-full text-fg-3 hover:bg-panel hover:text-fg"><X size={12} aria-hidden /></button>
                </span>
              ))}
              <input value={team} onChange={(e) => setTeam(e.target.value.slice(0, 128))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addTeam(); } }} placeholder="Group name" aria-label="Add a group"
                className="h-8 w-40 rounded-ctl border border-line bg-panel px-2.5 text-sm text-fg focus:border-accent focus:outline-none" />
              <button type="button" className={BTN} onClick={addTeam} disabled={!team.trim() || draft.teams.includes(team.trim())}>Add</button>
            </div>
          </div>
          <div className="border-t border-line pt-4">
            <Field id="rule-req" label="Requests per person a month" suffix="automatic or not" value={draft.maxReq} onChange={(v) => set('maxReq', v.replace(/\./g, ''))} width="w-20" />
          </div>
          {checked && !checked.ok && <ul className="space-y-0.5 text-xs text-warn">{checked.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
          {save.error && <p role="alert" className="text-sm text-bad">{save.error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={PRIMARY} onClick={submit} disabled={save.busy || !checked?.ok || sameDraft(draft, toDraft(cur))}>{save.busy ? 'Saving…' : 'Save'}</button>
            <button type="button" className={BTN} onClick={stop} disabled={save.busy}>Cancel</button>
            <span className="text-xs text-fg-3">Applies to requests filed after you save; waiting requests stay with you.</span>
          </div>
        </div>
      )}
    </Panel>
  );
}

/** The warning thresholds people see on My spend; the admin changes them, viewers read them. */
function WarningsPanel() {
  const w = useWarningSettings(); const admin = useIsAdmin(); const save = useSaveWarnings();
  const [draft, setDraft] = useState<number[] | null>(null); const [add, setAdd] = useState('');
  if (!w.data) return null;
  const { thresholds: cur, defaults, max, version } = w.data;
  const list = draft ?? cur;
  const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  const n = Number(add);
  const addProblem = !add ? null : !Number.isInteger(n) || n < 1 || n > 100 ? 'A whole percentage from 1 to 100.' : list.includes(n) ? `${n}% is already there.` : list.length >= max ? `At most ${max} thresholds.` : null;
  const doAdd = () => { if (add && !addProblem) { setDraft([...list, n].sort((a, b) => a - b)); setAdd(''); } };
  const stop = () => { setDraft(null); setAdd(''); save.reset(); };
  const submit = async () => { if (!draft) return; try { await save.run(draft, version); stop(); } catch { /* shown below */ } };
  const pct = (xs: number[]) => xs.map((t) => `${t}%`).join(', ');
  return (
    <Panel icon={Gauge} title="Cap warnings" subtitle="When people see a warning on My spend"
      note="A person sees a warning on My spend, and a mark on their cap ring, once their spend passes one of these shares of their own cap. Reaching the cap is always shown. Claude Code shows its own warnings; this doesn't change them.">
      <div className="space-y-3 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          {list.length === 0 ? <span className="text-sm text-fg-2">Off: no warnings before the cap.</span> : list.map((t) => (
            <span key={t} className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-panel-2 px-3 text-sm font-medium tabular-nums text-fg">
              {t}%
              {draft && <button type="button" onClick={() => setDraft(list.filter((x) => x !== t))} aria-label={`Remove ${t}%`} className="-mr-1 grid h-5 w-5 place-items-center rounded-full text-fg-3 hover:bg-panel hover:text-fg"><X size={12} aria-hidden /></button>}
            </span>
          ))}
          {draft && list.length < max && (
            <span className="inline-flex items-center gap-1.5">
              <input value={add} onChange={(e) => setAdd(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } }}
                inputMode="numeric" placeholder="%" aria-label="Add a threshold (percent)" aria-invalid={!!addProblem}
                className="h-8 w-16 rounded-ctl border border-line bg-panel px-2 text-sm tabular-nums text-fg focus:border-accent focus:outline-none" />
              <button type="button" className={BTN} onClick={doAdd} disabled={!add || !!addProblem}>Add</button>
            </span>
          )}
        </div>
        <p className={cn('text-xs', addProblem ? 'text-warn' : 'text-fg-3')}>
          {addProblem ?? (draft ? `Shares of each person's own cap, up to ${max}.` : w.data.updatedBy ? `Set by ${w.data.updatedBy}${w.data.updatedAt ? ` on ${when(w.data.updatedAt)}` : ''}.` : `The defaults (${pct(defaults)}): nothing changed yet.`)}
        </p>
        {save.error && <p role="alert" className="text-sm text-bad">{save.error}</p>}
        {admin && (
          <div className="flex flex-wrap items-center gap-2">
            {!draft ? <button type="button" className={BTN} onClick={() => setDraft(cur)} aria-label="Change cap warnings">Change</button> : <>
              <button type="button" className={PRIMARY} onClick={submit} disabled={save.busy || same(draft, cur)}>{save.busy ? 'Saving…' : 'Save'}</button>
              <button type="button" className={BTN} onClick={stop} disabled={save.busy}>Cancel</button>
              {!same(draft, defaults) && <button type="button" className="text-sm text-accent hover:underline" onClick={() => setDraft([...defaults])}>Use the defaults ({pct(defaults)})</button>}
            </>}
          </div>
        )}
      </div>
    </Panel>
  );
}
function DatabasePanel() {
  const db = useDbSettings(); const admin = useIsAdmin(); const set = useSetPausePreset();
  if (!db.data) return null;
  if (!db.data.available) return <Panel icon={Database} title="Requests database"><p className="text-sm text-fg-3">{db.data.reason}</p></Panel>;
  const cur = db.data.state?.preset ?? null;
  return (
    <Panel icon={Database} title="Requests database" subtitle="Aurora Serverless v2: it pauses when idle and wakes on the next request (about 15 seconds)." note={db.data.note} source={db.data.state?.clusterId}>
      <div className="space-y-2 pt-1">
        <p className="text-sm text-fg-2">Pause after: <span className="font-medium text-fg">{cur ? PRESET_LABEL[cur] : 'a value set outside the Admin Center'}</span> idle · status {db.data.state?.status}</p>
        <div className="flex flex-wrap gap-2">
          {db.data.presets.map((p) => (
            <button key={p.preset} type="button" disabled={!admin || set.busy || p.preset === cur} onClick={() => set.run(p.preset).catch(() => undefined)}
              className={cn(BTN, p.preset === cur && 'border-accent text-accent')} title={!admin ? 'View only' : undefined}>
              {PRESET_LABEL[p.preset]} <span className="text-xs text-fg-3">~${p.estimateUsdPerMonth.toFixed(0)}/mo</span>
            </button>
          ))}
        </div>
        {set.error && <p role="alert" className="text-sm text-bad">{set.error}</p>}
      </div>
    </Panel>
  );
}
