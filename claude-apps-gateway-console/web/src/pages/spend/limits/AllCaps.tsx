// All caps: every cap the gateway enforces, in a side panel. Scope filter with counts,
// search, ⋯ per row (Change… · Remove… · Cap history), paging at 25, and "Showing the first 1,000 caps" when the
// API hit the gateway's read limit. On phones: cards, the scope filter as a select and search behind ⌕. While the
// caps load it shows placeholder rows; if they can't be read it says so with Retry (never "No caps yet").
import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { errorText } from '@/components/feedback';
import type { ColumnDef } from '@tanstack/react-table';
import { DataTable } from '@/components/DataTable';
import { Menu, type MenuEntry } from '@/components/Menu';
import { Pills, Rows, Sheet, Mono, Unavailable } from '@/components/ui';
import type { SpendLimit, UserRow } from '@/lib/api';
import { money } from '@/lib/caps';
import { plural, VIEWER } from './shared';
import { accessOf } from '@/lib/offboarding';
import { ACCESS_LABEL, cantSignIn } from '@shared/access';

export type ScopeFilter = 'all' | 'user' | 'rbac_group' | 'organization';
const SCOPES: Array<{ id: ScopeFilter; label: string }> = [{ id: 'all', label: 'All' }, { id: 'user', label: 'People' }, { id: 'rbac_group', label: 'Groups' }, { id: 'organization', label: 'Everyone' }];
const ORDER: Record<SpendLimit['scope']['type'], number> = { organization: 0, rbac_group: 1, user: 2 };

export interface CapRowActions { change: (l: SpendLimit) => void; remove: (l: SpendLimit) => void; history: (who: string) => void }
/** Name, scope line and note of a cap, from the directory (id → email) and group membership. */
export function capFacts(l: SpendLimit, directory: UserRow[]) {
  if (l.scope.type === 'organization') return { name: 'Everyone', scope: 'organization', note: null as string | null, who: '', locked: false };
  if (l.scope.type === 'rbac_group') { const g = l.scope.rbac_group_id ?? ''; const n = directory.filter((u) => u.groups.includes(g)).length; return { name: g, scope: 'group', note: directory.length ? plural(n, 'person', 'people') : null, who: g, locked: false }; }
  const u = directory.find((x) => x.sub === l.scope.user_id);
  const a = u ? accessOf(u) : null;
  const note = !u ? (directory.length ? 'not in the directory' : null) : a && a !== 'active' && a !== 'invited' && a !== 'unknown' ? ACCESS_LABEL[a].label.toLowerCase() : u.neverSignedIn ? 'never signed in' : null;
  return { name: u?.email ?? l.scope.user_id ?? '', scope: 'person', note, who: u?.email ?? l.scope.user_id ?? '', locked: !!a && cantSignIn(a) };
}
/** Organization, then groups by size, then people by amount. */
export function sortCaps(limits: SpendLimit[], directory: UserRow[]): SpendLimit[] {
  const size = (l: SpendLimit) => (l.scope.type === 'rbac_group' ? directory.filter((u) => u.groups.includes(l.scope.rbac_group_id ?? '')).length : 0);
  return [...limits].sort((a, b) => ORDER[a.scope.type] - ORDER[b.scope.type] || size(b) - size(a) || (b.amountUsd ?? Infinity) - (a.amountUsd ?? Infinity));
}
export function capMenu(l: SpendLimit, directory: UserRow[], writable: boolean, a: CapRowActions): MenuEntry[] {
  const f = capFacts(l, directory);
  // Someone who can't sign in: their cap belongs to offboarding (Restore or Finish suspending on their page), so no edits.
  const history: MenuEntry = { id: 'history', label: 'Cap history', onSelect: () => a.history(f.who) };
  if (f.locked) return [history];
  return [
    { id: 'change', label: 'Change…', onSelect: () => a.change(l), disabled: !writable ? VIEWER : false },
    { id: 'remove', label: 'Remove…', onSelect: () => a.remove(l), disabled: !writable ? VIEWER : false },
    { separator: true, id: 's' },
    history,
  ];
}
export const capAmount = (l: SpendLimit) => (l.amountUsd == null ? 'unlimited' : money(l.amountUsd));

export function AllCapsSheet({ open, onClose, limits, loading = false, error = null, onRetry, truncated, directory, writable, phone, cards = phone, actions }: {
  open: boolean; onClose: () => void; limits: SpendLimit[]; loading?: boolean; error?: unknown; onRetry?: () => void; truncated: boolean; directory: UserRow[]; writable: boolean; phone: boolean; /** Cards instead of the table (the 480 px panel below 1024). */ cards?: boolean; actions: CapRowActions;
}) {
  // Scope, search and the table's page live in the URL (caps-*), so Back from a person and a reload keep the view.
  const [sp, setSp] = useSearchParams();
  const scope: ScopeFilter = (SCOPES.some((x) => x.id === sp.get('caps-scope')) ? sp.get('caps-scope') : 'all') as ScopeFilter;
  const q = sp.get('caps-q') ?? '';
  const setView = (k: 'caps-scope' | 'caps-q', v: string) => setSp((prev) => { const n = new URLSearchParams(prev); if (!v || (k === 'caps-scope' && v === 'all')) n.delete(k); else n.set(k, v); n.delete('caps-page'); return n; }, { replace: true });
  const setScope = (v: ScopeFilter) => setView('caps-scope', v);
  const setQ = (v: string) => setView('caps-q', v);
  const [searchOpen, setSearchOpen] = useState(false);
  const [more, setMore] = useState(25);
  const counts = useMemo(() => ({ all: limits.length, user: limits.filter((l) => l.scope.type === 'user').length, rbac_group: limits.filter((l) => l.scope.type === 'rbac_group').length, organization: limits.filter((l) => l.scope.type === 'organization').length }), [limits]);
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return sortCaps(limits, directory).filter((l) => (scope === 'all' || l.scope.type === scope) && (!t || capFacts(l, directory).name.toLowerCase().includes(t) || (l.scope.user_id ?? '').includes(t)));
  }, [limits, directory, scope, q]);
  const cols = useMemo<ColumnDef<SpendLimit, unknown>[]>(() => [
    { id: 'who', header: 'Applies to', enableSorting: false, meta: { className: 'w-full max-w-0' }, cell: ({ row: { original: l } }) => { const f = capFacts(l, directory); return <div className="min-w-0"><div className="truncate text-fg" title={f.name}>{f.name || <Mono>{l.scope.user_id ?? ''}</Mono>}</div><div className="text-xs text-fg-3">{f.scope}</div></div>; } },
    { id: 'period', header: 'Period', enableSorting: false, cell: ({ row: { original: l } }) => <span className="text-fg-2">{l.period}</span> },
    { id: 'amount', header: () => <span className="block text-right">Amount</span>, enableSorting: false, cell: ({ row: { original: l } }) => <span className="block text-right tabular-nums">{capAmount(l)}</span> },
    { id: 'note', header: 'Note', enableSorting: false, cell: ({ row: { original: l } }) => <span className="text-xs text-fg-3">{capFacts(l, directory).note ?? (l.amountUsd === 0 ? 'blocked · $0 cap' : '—')}</span> },
    { id: 'menu', header: () => <span className="sr-only">Actions</span>, enableSorting: false, size: 44, cell: ({ row: { original: l } }) => { const f = capFacts(l, directory); return <Menu icon align="right" label={`Cap actions for ${f.name || 'cap'}`} header={`${f.name} · ${l.period} ${capAmount(l)}`} items={capMenu(l, directory, writable, actions)} />; } },
  ], [directory, writable, actions]);
  return (
    <Sheet open={open} onClose={onClose} title="All caps" width={720} backLabel="Spend limits">
      {error ? <Unavailable title="Caps unavailable" message={errorText(error)} action={onRetry && <button type="button" className="text-accent" onClick={onRetry}>Retry</button>} />
      : loading ? <div aria-busy aria-label="Loading caps"><Rows n={8} /></div> : (
      <div className="space-y-3">
        <p className="text-xs text-fg-3">{plural(limits.length, 'cap')} · every cap the gateway enforces</p>
        {truncated && <p role="status" className="rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2 text-sm text-fg-2">Showing the first {limits.length.toLocaleString('en-US')} caps: that&apos;s as many as the Admin Center reads from the gateway. Search and filters apply to these.</p>}
        <div className="flex flex-wrap items-center gap-2">
          {phone ? (
            <label className="inline-flex items-center gap-1.5 text-sm text-fg-2">Show:
              <select aria-label="Show caps" value={scope} onChange={(e) => setScope(e.target.value as ScopeFilter)} className="rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg">
                {SCOPES.map((s) => <option key={s.id} value={s.id}>{s.label} {counts[s.id]}</option>)}
              </select></label>
          ) : <Pills ariaLabel="Show caps" value={scope} onChange={setScope} options={SCOPES.map((s) => ({ ...s, count: counts[s.id] }))} />}
          {phone && <button type="button" aria-label="Search caps" aria-expanded={searchOpen || !!q} onClick={() => setSearchOpen((o) => !o)} className="ml-auto grid h-8 w-8 place-items-center rounded-ctl border border-line text-fg-2 hover:text-fg"><Search size={14} aria-hidden /></button>}
          {(!phone || searchOpen || !!q) && <input aria-label="Search caps" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search caps…" className={phone ? 'w-full rounded-ctl border border-line bg-panel-2 px-2 py-1 text-sm text-fg outline-none focus:border-accent' : 'ml-auto w-44 rounded-ctl border border-line bg-panel-2 px-2 py-1 text-sm text-fg outline-none focus:border-accent'} />}
        </div>
        {!rows.length ? <p className="rounded-ctl border border-dashed border-line-strong px-4 py-3 text-sm text-fg-2">{limits.length ? <>No caps match{q ? <> &ldquo;{q}&rdquo;</> : ''}. <button type="button" className="text-accent hover:underline" onClick={() => { setQ(''); setScope('all'); }}>Clear</button></> : 'No caps yet. Everyone can spend without limit.'}</p>
          : cards ? (
            <><ul aria-label="Caps" className="space-y-2">{rows.slice(0, more).map((l) => { const f = capFacts(l, directory); return (
              <li key={l.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 rounded-ctl border border-line px-3 py-2 text-sm">
                <span className="truncate font-medium text-fg">{f.name}</span>
                <Menu icon align="right" label={`Cap actions for ${f.name || 'cap'}`} header={`${f.name} · ${l.period} ${capAmount(l)}`} items={capMenu(l, directory, writable, actions)} />
                <span className="col-span-2 text-xs text-fg-3">{f.scope} · {l.period} · <b className="font-semibold text-fg">{capAmount(l)}</b>{f.note ? ` · ${f.note}` : ''}</span>
              </li>
            ); })}</ul>
            <p className="flex items-center justify-between text-xs text-fg-3"><span>{rows.length > more ? `${plural(more, 'cap')} of ${rows.length.toLocaleString('en-US')}` : plural(rows.length, 'cap')}</span>{rows.length > more && <button type="button" className="text-accent" onClick={() => setMore((m) => m + 25)}>Show 25 more</button>}</p></>
          ) : <DataTable<SpendLimit> id="all-caps-v1" urlState="caps-" label="All caps" data={rows} columns={cols} rowId={(l) => l.id} pageSize={25} pagerWhenNeeded />}
      </div>
      )}
    </Sheet>
  );
}
