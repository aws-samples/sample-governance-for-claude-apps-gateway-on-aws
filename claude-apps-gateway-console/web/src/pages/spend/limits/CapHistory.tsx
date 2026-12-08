// Cap history: the side panel behind "All N changes →", a row's ⋯ → Cap history and a
// notification's "View change". The API walks the gateway's audit list (cached a minute) and serves the total,
// filters (who: a person, or a group with its members' own caps; action; period) and pages. Filters live in the URL
// (?history=<who>&haction=&hperiod=&hpage=&hentry=), so Back and links work; ?hentry= highlights that entry.
// On phones (15) the action and period filters fold behind "Filters · N" and each entry is one column.
import { useEffect, useRef, useState, type Ref } from 'react';
import { ChevronDown, ChevronRight, SlidersHorizontal, X } from 'lucide-react';
import { useQuotaAudit, type AuditKind, type Period, type QuotaAuditRow } from '@/lib/api';
import { errorText } from '@/components/feedback';
import { Json, Pills, Rows, Sheet, Unavailable, cn } from '@/components/ui';
import { fmtDateTime } from '@/lib/format';
import { describeChange, plural } from './shared';

export interface HistoryState { who: string; action: 'all' | AuditKind; period: Period | null; page: number | null; entry: string | null }
const ACTIONS: Array<{ id: 'all' | AuditKind; label: string }> = [{ id: 'all', label: 'All' }, { id: 'set', label: 'Set' }, { id: 'changed', label: 'Changed' }, { id: 'removed', label: 'Removed' }];
const PAGER = 'inline-flex h-7 items-center gap-1 rounded-ctl border border-line px-2 text-xs text-fg-2 hover:text-fg disabled:opacity-40';

export function CapHistorySheet({ open, onClose, state, onState, emailOf, onSetCap, phone = false }: {
  open: boolean; onClose: () => void; state: HistoryState; onState: (patch: Partial<HistoryState>) => void;
  emailOf: (sub: string) => string | null; onSetCap?: () => void; phone?: boolean;
}) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [text, setText] = useState(state.who);
  useEffect(() => { setText(state.who); }, [state.who]);
  useEffect(() => { if (text === state.who) return; const t = setTimeout(() => onState({ who: text.trim(), page: null, entry: null }), 300); return () => clearTimeout(t); }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  const a = useQuotaAudit({ who: state.who || undefined, action: state.action, period: state.period ?? undefined, page: state.page ?? undefined, entry: state.page ? undefined : state.entry ?? undefined, limit: 25 }, { enabled: open });
  const d = a.data;
  const hit = useRef<HTMLLIElement>(null);
  useEffect(() => { if (state.entry && hit.current) hit.current.scrollIntoView({ block: 'center' }); }, [d, state.entry]);
  const filtered = !!state.who || state.action !== 'all' || !!state.period;
  const clear = () => { setText(''); onState({ who: '', action: 'all', period: null, page: null, entry: null }); };
  const page = d?.page ?? 1, pageCount = d?.pageCount ?? 1, total = d?.total ?? 0, limit = d?.limit ?? 25;
  const who = d?.who;
  const whoLabel = who?.type === 'group' ? `${who.label} and its ${plural(who.members.length, 'person', 'people')}` : who?.label;
  const active = (state.who ? 1 : 0) + (state.action !== 'all' ? 1 : 0) + (state.period ? 1 : 0);
  const showFilters = !phone || filtersOpen;
  const summary = phone && filtered
    ? `${plural(total, 'change')}${whoLabel ? ` for ${who?.type === 'user' ? whoLabel.split('@')[0] : whoLabel}` : ''} · newest first`
    : filtered ? `${total.toLocaleString('en-US')} of ${plural(d?.all ?? total, 'change')}${whoLabel ? ` · ${whoLabel}` : ''}` : `${plural(total, 'change')} · newest first · recorded by the gateway`;

  return (
    <Sheet open={open} onClose={onClose} title="Cap history" width={620} backLabel="Spend limits">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {state.who && who && who.type !== 'text' && text === state.who ? (
            <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-accent/30 bg-accent-soft py-0.5 pl-2.5 pr-1 text-sm text-accent">
              <span className="truncate">{who.label}</span>
              <button type="button" aria-label={`Clear ${who.label}`} onClick={() => { setText(''); onState({ who: '', page: null, entry: null }); }} className="grid h-5 w-5 place-items-center rounded-full hover:bg-panel"><X size={12} aria-hidden /></button>
            </span>
          ) : (
            <input aria-label="Person or group" value={text} onChange={(e) => setText(e.target.value)} placeholder="Person or group" className={cn('rounded-ctl border border-line bg-panel px-2.5 py-1 text-sm text-fg outline-none focus:border-accent', phone ? 'min-w-0 flex-1' : 'w-48')} />
          )}
          {phone && <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((o) => !o)} className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-ctl border border-line px-2.5 text-sm text-fg-2 hover:text-fg"><SlidersHorizontal size={14} aria-hidden />Filters{active ? ` · ${active}` : ''}</button>}
          {showFilters && <><Pills ariaLabel="Action" value={state.action} onChange={(v) => onState({ action: v, page: null })} options={ACTIONS.map((x) => ({ ...x, count: d?.counts?.[x.id] }))} className="flex-nowrap" />
          <label className="ml-auto inline-flex items-center gap-1 text-xs text-fg-3">Period
            <select aria-label="Period" value={state.period ?? ''} onChange={(e) => onState({ period: (e.target.value || null) as Period | null, page: null })} className="rounded-ctl border border-line bg-panel px-1.5 py-1 text-sm text-fg">
              <option value="">any</option><option value="daily">daily</option><option value="weekly">weekly</option><option value="monthly">monthly</option>
            </select></label></>}
        </div>

        {a.error && !d ? (
          <div role="alert" className="rounded-ctl border border-line border-l-[3px] border-l-bad px-3 py-2 text-sm">
            <p className="font-medium text-fg">Couldn&apos;t load the change history.</p>
            <p className="break-words font-mono text-xs text-fg-2">{errorText(a.error)}</p>
            <button type="button" className="mt-1 text-sm text-accent hover:underline" onClick={() => { void a.refetch(); }}>Retry</button>
          </div>
        ) : !d ? <div aria-busy><Rows n={8} /></div> : d.available === false ? (
          <Unavailable title="Change history unavailable" reason={d.reason} message={d.message} hint={d.hint} action={<button type="button" className="text-accent" onClick={() => { void a.refetch(); }}>Retry</button>} />
        ) : (
          <>
            {a.error && <p role="alert" className="text-xs text-bad">Couldn&apos;t refresh: {errorText(a.error)} <button type="button" className="text-accent" onClick={() => { void a.refetch(); }}>Retry</button></p>}
            <p className="text-xs text-fg-3">{summary}{d.truncated ? ' · the oldest entries are past the read limit' : ''}</p>
            {!d.rows.length ? (
              filtered ? (
                <div className="rounded-ctl border border-dashed border-line-strong px-4 py-3 text-sm text-fg-2">No changes match{state.who ? <> &ldquo;{state.who}&rdquo;</> : ' these filters'}. <button type="button" className="text-accent hover:underline" onClick={clear}>Clear filters</button></div>
              ) : (
                <div className="rounded-ctl border border-dashed border-line-strong px-4 py-3 text-sm text-fg-2">No cap changes recorded yet.{onSetCap && <> <button type="button" className="text-accent hover:underline" onClick={onSetCap}>Set a cap</button> to start the history.</>}</div>
              )
            ) : (
              <ol aria-label="Changes" className={cn('divide-y divide-line/60', a.isPlaceholderData && 'opacity-60')}>
                {d.rows.map((r) => <HistoryLine key={String(r.id)} r={r} emailOf={emailOf} phone={phone} highlight={!!state.entry && String(r.id) === state.entry} liRef={String(r.id) === state.entry ? hit : undefined} />)}
              </ol>
            )}
            {pageCount > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-fg-3">
                <span className="tabular-nums">{(page - 1) * limit + 1}–{Math.min(total, page * limit)} of {total.toLocaleString('en-US')}</span>
                <span className="flex items-center gap-1">
                  <button type="button" className={PAGER} disabled={page <= 1} onClick={() => onState({ page: page - 1 })}>‹ Newer</button>
                  <span className="px-1.5 tabular-nums">page {page} of {pageCount}</span>
                  <button type="button" className={PAGER} disabled={page >= pageCount} onClick={() => onState({ page: page + 1 })}>Older ›</button>
                </span>
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}

function HistoryLine({ r, emailOf, highlight, liRef, phone }: { r: QuotaAuditRow; emailOf: (sub: string) => string | null; highlight: boolean; liRef?: Ref<HTMLLIElement>; phone: boolean }) {
  const [open, setOpen] = useState(false);
  const c = describeChange(r, emailOf);
  const at = r.created_at ?? r.at;
  const { kind: _k, ...raw } = r; void _k;
  return (
    <li ref={liRef} aria-current={highlight || undefined} className={cn('grid gap-x-3 py-2 text-sm', !phone && 'grid-cols-[112px_minmax(0,1fr)]', highlight && '-mx-2 rounded-ctl bg-accent-soft px-2')}>
      {!phone && <span className="pt-0.5 text-xs tabular-nums text-fg-3" title={at ? fmtDateTime(at) : undefined}>{at ? `${at.slice(5, 10)} ${at.slice(11, 19)}` : '—'}</span>}
      <div className="min-w-0">
        <div className="text-fg-2">{c.title}</div>
        <div className="text-xs text-fg-3">{phone && at ? <span className="tabular-nums" title={fmtDateTime(at)}>{at.slice(5, 10)} {at.slice(11, 16)} · </span> : null}{c.detail}{highlight ? ' · opened from "View change"' : ''}</div>
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="mt-1 inline-flex items-center gap-1 text-xs text-accent">{open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}{open ? 'Hide record' : 'Record'}</button>
        {open && <div className="mt-1.5"><Json value={raw} maxH={260} /></div>}
      </div>
    </li>
  );
}
