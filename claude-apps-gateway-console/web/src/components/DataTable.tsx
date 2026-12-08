import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { flexRender, getCoreRowModel, getPaginationRowModel, getSortedRowModel, useReactTable, type ColumnDef, type PaginationState, type SortingState, type VisibilityState } from '@tanstack/react-table';
import { ChevronDown, ChevronUp, ChevronLeft, ChevronRight, ChevronsUpDown, Columns3 } from 'lucide-react';
import { cn, Empty } from './ui';
import { Scroll, useFillActive } from './layout';
import { FloatingPortal, useFloating } from '@/lib/floating';

const storageKey = (id?: string) => (id ? 'console.table.' + id : null);
/** Stored hidden columns, or `null` when this table has never been customised. */
function loadHidden(id?: string): VisibilityState | null {
  const k = storageKey(id);
  if (!k) return null;
  const raw = localStorage.getItem(k);
  if (raw == null) return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? (v as VisibilityState) : {}; } catch { return {}; }
}

/** Row checkboxes for bulk actions. `canSelect` returning a string disables that row's box and uses it as the reason. */
export interface TableSelection<T> {
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  rowId: (row: T) => string;
  label: (row: T) => string;
  canSelect?: (row: T) => true | string;
}
const SELECT_COL = '_select';
const selectColumn = <T,>(sel: TableSelection<T>): ColumnDef<T, unknown> => ({
  id: SELECT_COL, enableSorting: false, enableHiding: false, size: 36,
  header: ({ table }) => {
    const page = table.getRowModel().rows.map((r) => r.original).filter((r) => (sel.canSelect?.(r) ?? true) === true);
    const ids = page.map(sel.rowId);
    const on = ids.filter((i) => sel.selected.has(i)).length;
    return (
      <input type="checkbox" aria-label="Select all rows on this page" disabled={!ids.length} checked={!!ids.length && on === ids.length}
        ref={(el) => { if (el) el.indeterminate = on > 0 && on < ids.length; }}
        onChange={(e) => { const n = new Set(sel.selected); for (const i of ids) { if (e.target.checked) n.add(i); else n.delete(i); } sel.onChange(n); }}
        className="accent-[var(--accent)]" />
    );
  },
  cell: ({ row }) => {
    const ok = sel.canSelect?.(row.original) ?? true;
    const id = sel.rowId(row.original);
    return (
      // A label around the box gives it a bigger target, and the row link ignores clicks on it.
      <label className="-m-1 inline-flex cursor-pointer p-1" title={ok === true ? undefined : ok}>
        <input type="checkbox" aria-label={`Select ${sel.label(row.original)}`} disabled={ok !== true}
          checked={ok === true && sel.selected.has(id)}
          onChange={(e) => { const n = new Set(sel.selected); if (e.target.checked) n.add(id); else n.delete(id); sel.onChange(n); }}
          className="accent-[var(--accent)] disabled:opacity-40" />
      </label>
    );
  },
});

/**
 * Paging and sorting done by the API (spend list at scale): `data` is the current page only. The pager shows
 * "1–25 of 4,812 · sorted by spend" and "Page 1 of 193"; header clicks ask the caller to sort.
 */
export interface ServerPaging {
  total: number;
  /** 0-based. */
  page: number;
  pageSize: number;
  onPage: (page: number) => void;
  sort?: { id: string; desc: boolean } | null;
  onSort?: (sort: { id: string; desc: boolean } | null) => void;
  /** "spend" → "sorted by spend". */
  sortLabel?: string;
  /** A newer page is loading: the old rows stay, with a thin progress line. */
  loading?: boolean;
}

/** `meta: { className }` on a column def styles its th and td, e.g. 'w-full max-w-0' for the column that takes the
 *  remaining width and truncates (so long values never make the table scroll sideways). */
const colClass = <T,>(c: ColumnDef<T, unknown>) => (c.meta as { className?: string } | undefined)?.className;
const isEmptyValue = (v: unknown) => v == null || v === '' || (Array.isArray(v) && v.length === 0);
const colId = <T,>(c: ColumnDef<T, unknown>): string | undefined => c.id ?? ((c as { accessorKey?: string }).accessorKey);
export const PAGE_SIZES = [10, 25, 50, 100] as const;
const n0 = (n: number) => n.toLocaleString('en-US');
/** `sort=spend` ascending, `sort=-spend` descending. */
const readSort = (v: string | null): SortingState | null => (v ? [{ id: v.replace(/^-/, ''), desc: v.startsWith('-') }] : null);
const writeSort = (s: SortingState) => (s[0] ? `${s[0].desc ? '-' : ''}${s[0].id}` : '');

/**
 * Entity table: client-side sort + pagination. `id` persists hidden columns in localStorage.
 * Directory extras: `defaultHidden` (used until the user customises columns), `autoHideEmpty` (hide columns with no
 * value in any row; still listed in Columns as "(empty)") and `rowHref` (row click navigates; clicks on links/buttons inside pass through).
 */
export function DataTable<T>({ data, columns: baseColumns, onRow, pageSize = 25, empty, dense, searchable, searchFn, id, columnChooser, rowClass, defaultHidden, autoHideEmpty, rowHref, defaultSort, selection, pagerWhenNeeded, server, label, rowId, urlState, forceHidden }: {
  data: T[]; columns: ColumnDef<T, unknown>[]; onRow?: (row: T) => void; pageSize?: number; empty?: ReactNode; dense?: boolean; searchable?: string; searchFn?: (row: T, q: string) => boolean;
  id?: string; columnChooser?: boolean; rowClass?: (row: T) => string | undefined;
  defaultHidden?: string[]; autoHideEmpty?: boolean; rowHref?: (row: T) => string;
  /** Columns folded into another cell at this width (the page shows their value there). The sort column still shows. */
  forceHidden?: string[];
  /** Initial sort, shown with its arrow so the ordering is visible without a click. */
  defaultSort?: { id: string; desc?: boolean };
  /** Leading checkbox column for bulk actions (the caller renders the action bar). */
  selection?: TableSelection<T>;
  /** Hide the row count and pager while every row fits on one page (short lists like the model catalog). */
  pagerWhenNeeded?: boolean;
  /** The API pages and sorts; `data` is one page. Other callers keep client-side paging and sorting. */
  server?: ServerPaging;
  /** Accessible name of the table. */
  label?: string;
  /** Stable row ids (React keys) instead of the index. */
  rowId?: (row: T) => string;
  /**
   * Keep page, sort, search and rows per page in the URL, so Back from a row, a reload and a shared link come back
   * to the same view. The value prefixes the parameter names: '' → page, sort, q, rows; 'caps-' → caps-page, … for a
   * second table on the same page. Without it the view lives in memory (fine for short lists).
   */
  urlState?: string;
}) {
  const columns = useMemo(() => (selection ? [selectColumn(selection), ...baseColumns] : baseColumns), [selection, baseColumns]);
  const navigate = useNavigate();
  const inFill = useFillActive();
  const [sp, setSp] = useSearchParams();
  const inUrl = urlState !== undefined && !server;
  const key = (k: 'page' | 'sort' | 'q' | 'rows') => `${urlState ?? ''}${k}`;
  /** Every view change replaces the history entry: Back leaves the list instead of stepping through its pages. */
  const writeUrl = (patch: Partial<Record<'page' | 'sort' | 'q' | 'rows', string | null>>) => setSp((prev) => {
    const n = new URLSearchParams(prev);
    for (const [k, v] of Object.entries(patch)) { if (v == null || v === '') n.delete(key(k as 'page')); else n.set(key(k as 'page'), v); }
    return n;
  }, { replace: true });
  const initialSort: SortingState = defaultSort ? [{ id: defaultSort.id, desc: !!defaultSort.desc }] : [];
  const [localSorting, setLocalSorting] = useState<SortingState>(initialSort);
  const sorting = inUrl ? readSort(sp.get(key('sort'))) ?? initialSort : localSorting;
  const setSorting = (u: SortingState | ((old: SortingState) => SortingState)) => {
    const next = typeof u === 'function' ? u(sorting) : u;
    if (!inUrl) { setLocalSorting(next); setLocalPage(0); return; }
    writeUrl({ sort: writeSort(next) === writeSort(initialSort) ? null : writeSort(next) || null, page: null });
  };
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(() => loadHidden(id) ?? Object.fromEntries((defaultHidden ?? []).map((c) => [c, false])));
  const [localQ, setLocalQ] = useState('');
  const q = inUrl ? sp.get(key('q')) ?? '' : localQ;
  const setQ = (v: string) => { if (inUrl) writeUrl({ q: v || null, page: null }); else { setLocalQ(v); setLocalPage(0); } };
  const [localPs, setLocalPs] = useState(pageSize);
  const urlRows = Number(sp.get(key('rows')));
  const ps = inUrl ? ((PAGE_SIZES as readonly number[]).includes(urlRows) ? urlRows : pageSize) : localPs;
  const setPs = (n: number) => { if (inUrl) writeUrl({ rows: n === pageSize ? null : String(n), page: null }); else { setLocalPs(n); setLocalPage(0); } };
  const [localPage, setLocalPage] = useState(0);
  const askedPage = inUrl ? Math.max(0, (Math.floor(Number(sp.get(key('page')))) || 1) - 1) : localPage;
  const setPage = (i: number) => { if (inUrl) writeUrl({ page: i > 0 ? String(i + 1) : null }); else setLocalPage(i); };
  const [chooser, setChooser] = useState(false);
  const chooserRef = useRef<HTMLDivElement>(null);
  const chooserBtn = useRef<HTMLButtonElement>(null);
  const chooserPop = useRef<HTMLDivElement>(null);
  const { style: chooserStyle } = useFloating(chooser, chooserBtn, chooserPop, { align: 'end' });
  const rows = useMemo(() => (q && searchFn ? data.filter((r) => searchFn(r, q.toLowerCase())) : data), [data, q, searchFn]);
  // Columns whose accessor yields nothing for every row (computed over all data, not the search result).
  const emptyCols = useMemo(() => {
    const out = new Set<string>();
    if (!autoHideEmpty || !data.length) return out;
    for (const c of columns) {
      const cid = colId(c);
      const fn = (c as { accessorFn?: (r: T, i: number) => unknown }).accessorFn;
      const key = (c as { accessorKey?: string }).accessorKey;
      if (!cid || (!fn && !key)) continue;
      if (data.every((r, i) => isEmptyValue(fn ? fn(r, i) : (r as Record<string, unknown>)[key!]))) out.add(cid);
    }
    return out;
  }, [autoHideEmpty, data, columns]);
  // Explicit user choices win over auto-hide. The column the list is sorted by is always shown, so the order is
  // visible: picking a sort (a header, or a page's "Rank by") on a hidden column brings it back.
  const sortedId = (server ? server.sort?.id : sorting[0]?.id) ?? null;
  const folded = (forceHidden ?? []).join('|');
  const visibility = useMemo<VisibilityState>(() => ({ ...Object.fromEntries([...emptyCols].map((c) => [c, false])), ...columnVisibility, ...Object.fromEntries((folded ? folded.split('|') : []).map((c) => [c, false])), ...(sortedId ? { [sortedId]: true } : {}) }), [emptyCols, columnVisibility, sortedId, folded]);
  const serverSorting: SortingState = server?.sort ? [{ id: server.sort.id, desc: server.sort.desc }] : [];
  // The page asked for, kept inside the list as it is now: a refresh or a filter that shortens the list shows its
  // last page instead of an empty one, and never moves the reader back to page 1.
  const lastPage = Math.max(0, Math.ceil(rows.length / ps) - 1);
  const pagination: PaginationState = { pageIndex: Math.min(askedPage, lastPage), pageSize: ps };
  const table = useReactTable({
    data: rows, columns, getRowId: rowId ? (r) => rowId(r) : undefined,
    state: { sorting: server ? serverSorting : sorting, columnVisibility: visibility, pagination: server ? { pageIndex: 0, pageSize: Math.max(1, rows.length) } : pagination },
    onSortingChange: server ? (u) => { const next = typeof u === 'function' ? u(serverSorting) : u; server.onSort?.(next[0] ? { id: next[0].id, desc: next[0].desc } : null); } : setSorting,
    onColumnVisibilityChange: (u) => setColumnVisibility((prev) => (typeof u === 'function' ? u({ ...Object.fromEntries([...emptyCols].map((c) => [c, false])), ...prev }) : u)),
    getCoreRowModel: getCoreRowModel(),
    // Background refetches (every minute) hand the table new data; TanStack would reset to page 1 each time.
    autoResetPageIndex: false,
    ...(server ? { manualSorting: true, manualPagination: true, enableSortingRemoval: false, sortDescFirst: true }
      : { getSortedRowModel: getSortedRowModel(), getPaginationRowModel: getPaginationRowModel(), onPaginationChange: (u: PaginationState | ((o: PaginationState) => PaginationState)) => { const next = typeof u === 'function' ? u(pagination) : u; if (next.pageSize !== ps) setPs(next.pageSize); else setPage(next.pageIndex); } }),
  });
  const pg = table.getState().pagination;
  const serverPages = server ? Math.max(1, Math.ceil(server.total / server.pageSize)) : 0;
  useEffect(() => {
    const k = storageKey(id);
    if (!k) return;
    const hidden = Object.fromEntries(Object.entries(columnVisibility).filter(([c, v]) => v === false && !emptyCols.has(c)));
    // '{}' (not removal) once defaults exist, so "show everything" survives a reload instead of re-applying defaultHidden.
    if (Object.keys(hidden).length || defaultHidden?.length) localStorage.setItem(k, JSON.stringify(hidden)); else localStorage.removeItem(k);
  }, [columnVisibility, id, emptyCols, defaultHidden]);
  useEffect(() => {
    if (!chooser) return;
    const h = (e: globalThis.MouseEvent) => { const t = e.target as Node; if (!chooserRef.current?.contains(t) && !chooserPop.current?.contains(t)) setChooser(false); };
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setChooser(false);
    window.addEventListener('mousedown', h); window.addEventListener('keydown', k);
    return () => { window.removeEventListener('mousedown', h); window.removeEventListener('keydown', k); };
  }, [chooser]);
  if (!data.length) return <>{empty ?? <Empty title="No rows" />}</>;
  const pageCount = table.getPageCount();
  const clickRow = (e: MouseEvent, row: T) => {
    if (rowHref) {
      if ((e.target as HTMLElement).closest('a, button, input, label')) return;
      navigate(rowHref(row));
    }
    onRow?.(row);
  };
  return (
    <div className={cn('min-w-0', inFill && 'flex min-h-0 flex-1 flex-col')}>
      {(searchable || columnChooser) && (
        <div className="flex items-center justify-between gap-3 pb-2 text-xs text-fg-3">
          {searchable ? <input type="search" aria-label={searchable.replace(/…$/, '')} value={q} onChange={(e) => setQ(e.target.value)} placeholder={searchable} className="bg-panel-2 border border-line rounded-ctl px-2 py-1 text-sm text-fg w-64 max-w-full outline-none focus:border-accent" /> : <span />}
          {columnChooser && (
            <div className="relative" ref={chooserRef}>
              <button ref={chooserBtn} type="button" aria-haspopup="true" aria-expanded={chooser} onClick={() => setChooser((c) => !c)} className="inline-flex items-center gap-1.5 h-7 px-2 rounded-ctl bg-panel-2 border border-line text-fg-2 hover:text-fg"><Columns3 size={12} /> Columns</button>
              {chooser && (
                <FloatingPortal><div ref={chooserPop} role="group" aria-label="Visible columns" style={chooserStyle} className="fixed z-[65] min-w-[180px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-ctl bg-panel border border-line-strong shadow-pop p-2 space-y-1">
                  {table.getAllLeafColumns().filter((c) => c.id !== SELECT_COL).map((c) => {
                    const h = c.columnDef.header;
                    return (
                      <label key={c.id} className={cn('flex items-center gap-2 px-1 py-0.5 text-sm text-fg-2', c.id === sortedId ? 'cursor-not-allowed' : 'hover:text-fg cursor-pointer')} title={c.id === sortedId ? 'The list is sorted by this column. Sort by another to hide it.' : undefined}>
                        <input type="checkbox" checked={c.getIsVisible()} disabled={c.id === sortedId} onChange={c.getToggleVisibilityHandler()} className="accent-[var(--accent)] disabled:opacity-60" />
                        <span className="truncate">{typeof h === 'string' ? h : c.id}{emptyCols.has(c.id) && <span className="text-fg-3"> (empty)</span>}</span>
                      </label>
                    );
                  })}
                </div></FloatingPortal>
              )}
            </div>
          )}
        </div>
      )}
      {/* Inside a <Fill>, rows scroll here under the sticky header and the pager stays in view. */}
      <Scroll x label="Table rows" className="relative rounded-ctl border border-line">
        {server?.loading && <div role="progressbar" aria-label="Loading" className="absolute inset-x-0 top-0 z-20 h-0.5 animate-pulse bg-accent" />}
        <table className={cn('tbl', dense && 'dense')} aria-label={label} aria-busy={server?.loading || undefined}>
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>{hg.headers.map((h) => (
                <th key={h.id} scope="col" aria-sort={h.column.getIsSorted() === 'asc' ? 'ascending' : h.column.getIsSorted() === 'desc' ? 'descending' : 'none'} style={{ width: h.getSize() !== 150 ? h.getSize() : undefined }} className={cn(h.column.getCanSort() && 'cursor-pointer select-none', colClass(h.column.columnDef))} onClick={h.column.getToggleSortingHandler()}>
                  <span className="inline-flex items-center gap-1">{flexRender(h.column.columnDef.header, h.getContext())}{h.column.getIsSorted() === 'asc' ? <ChevronUp size={11} /> : h.column.getIsSorted() === 'desc' ? <ChevronDown size={11} /> : h.column.getCanSort() ? <ChevronsUpDown size={11} className="text-fg-3/60" aria-hidden /> : null}</span>
                </th>))}</tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((r) => (
              <tr key={r.id} className={cn((onRow || rowHref) && 'rowlink', dense && '[&>td]:py-1', rowClass?.(r.original))} onClick={(e) => clickRow(e, r.original)}>
                {r.getVisibleCells().map((c) => <td key={c.id} className={colClass(c.column.columnDef)}>{flexRender(c.column.columnDef.cell, c.getContext())}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
      {server ? (!(pagerWhenNeeded && server.total <= server.pageSize) && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-2 text-xs text-fg-3">
          <span className="tabular-nums">{server.total ? server.page * server.pageSize + 1 : 0}–{Math.min(server.total, (server.page + 1) * server.pageSize)} of {server.total.toLocaleString('en-US')}{server.sortLabel ? ` · sorted by ${server.sortLabel}` : ''}</span>
          <div className="flex items-center gap-1">
            <button type="button" aria-label="Previous page" disabled={server.page <= 0} onClick={() => server.onPage(server.page - 1)} className="h-6 w-6 grid place-items-center rounded border border-line text-fg-2 hover:text-fg disabled:opacity-40 disabled:hover:text-fg-2"><ChevronLeft size={12} /></button>
            <span className="px-2 tabular-nums">Page {server.page + 1} of {serverPages.toLocaleString('en-US')}</span>
            <button type="button" aria-label="Next page" disabled={server.page + 1 >= serverPages} onClick={() => server.onPage(server.page + 1)} className="h-6 w-6 grid place-items-center rounded border border-line text-fg-2 hover:text-fg disabled:opacity-40 disabled:hover:text-fg-2"><ChevronRight size={12} /></button>
          </div>
        </div>
      )) : !(pagerWhenNeeded && rows.length <= pg.pageSize) && <div className="flex shrink-0 items-center justify-between gap-3 pt-2 text-xs text-fg-3">
        <div className="flex items-center gap-2">
          <span className="tabular-nums">{rows.length ? n0(pg.pageIndex * pg.pageSize + 1) : 0}–{n0(Math.min(rows.length, (pg.pageIndex + 1) * pg.pageSize))} of {n0(rows.length)}</span>
          <span aria-hidden>·</span>
          <span>Rows</span>
          <select aria-label="Rows per page" value={ps} onChange={(e) => setPs(+e.target.value)} className="bg-panel-2 border border-line rounded px-1 py-0.5 text-fg">{PAGE_SIZES.map((n) => <option key={n}>{n}</option>)}</select>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Previous page" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()} className="h-6 w-6 grid place-items-center rounded border border-line text-fg-2 hover:text-fg disabled:opacity-40 disabled:hover:text-fg-2"><ChevronLeft size={12} /></button>
          <span className="px-2 tabular-nums">{n0(pg.pageIndex + 1)}{pageCount > 1 && <span className="text-fg-3"> / {n0(pageCount)}</span>}</span>
          <button type="button" aria-label="Next page" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()} className="h-6 w-6 grid place-items-center rounded border border-line text-fg-2 hover:text-fg disabled:opacity-40 disabled:hover:text-fg-2"><ChevronRight size={12} /></button>
        </div>
      </div>}
    </div>
  );
}
