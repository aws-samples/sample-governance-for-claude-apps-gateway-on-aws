// Pick people from the directory: search (email, username or group), checkboxes, and a per-row note
// (e.g. "Everyone (base) → Testers" or "$15.00 own cap"). Rows can be disabled with a reason ("already a member").
// The list is windowed: rows have a fixed height and only the ones in view (plus a few either side) are drawn, so a
// 5,000-person directory renders a few dozen nodes. At `max` selected, the rest are greyed with the reason.
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/components/ui';
import type { UserRow } from '@/lib/api';

const ROW = 34;
const VIEW = 272;
const OVERSCAN = 6;

export function PeoplePicker({ people, selected, onChange, note, disabledWhy, label = 'People', max = 200, chips, disabled }: {
  people: UserRow[]; selected: string[]; onChange: (usernames: string[]) => void;
  note?: (p: UserRow) => ReactNode; disabledWhy?: (p: UserRow) => string | null; label?: string; max?: number;
  /** Show the selection as removable chips above the search (Set a cap). */
  chips?: boolean;
  disabled?: boolean;
}) {
  const [q, setQ] = useState('');
  const [top, setTop] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return people.filter((p) => !t || (p.email ?? '').toLowerCase().includes(t) || p.username.toLowerCase().includes(t) || p.groups.some((g) => g.toLowerCase().includes(t)))
      .sort((a, b) => (a.email ?? a.username).localeCompare(b.email ?? b.username));
  }, [people, q]);
  const sel = useMemo(() => new Set(selected), [selected]);
  const full = selected.length >= max;
  const toggle = (u: string) => onChange(sel.has(u) ? selected.filter((x) => x !== u) : full ? selected : [...selected, u]);
  // jsdom and the first paint have no layout: assume the list's full height.
  const view = box.current?.clientHeight || VIEW;
  const start = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
  const end = Math.min(shown.length, Math.ceil((top + view) / ROW) + OVERSCAN);
  const byUser = useMemo(() => new Map(people.map((p) => [p.username, p])), [people]);
  return (
    <div className="space-y-1.5">
      {chips && selected.length > 0 && (
        <ul aria-label={`Selected ${label.toLowerCase()}`} className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
          {selected.map((u) => { const p = byUser.get(u); return (
            <li key={u} className="inline-flex max-w-full items-center gap-1 rounded-full border border-line bg-panel-2 py-0.5 pl-2.5 pr-1 text-xs text-fg">
              <span className="truncate">{p?.email ?? u}</span>
              <button type="button" disabled={disabled} aria-label={`Remove ${p?.email ?? u}`} onClick={() => toggle(u)} className="grid h-4 w-4 place-items-center rounded-full text-fg-3 hover:text-fg"><X size={11} aria-hidden /></button>
            </li>
          ); })}
        </ul>
      )}
      <input aria-label={`Search ${label.toLowerCase()}`} value={q} disabled={disabled} onChange={(e) => { setQ(e.target.value); setTop(0); if (box.current) box.current.scrollTop = 0; }}
        placeholder={`Search ${people.length.toLocaleString('en-US')} ${people.length === 1 ? 'person' : 'people'} by email or group`}
        className="w-full rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg outline-none focus:border-accent" />
      <div ref={box} onScroll={(e) => setTop(e.currentTarget.scrollTop)} style={{ maxHeight: VIEW }} className="overflow-y-auto rounded-ctl border border-line">
        {shown.length ? (
          <ul aria-label={label} className="relative" style={{ height: shown.length * ROW }}>
            {shown.slice(start, end).map((p, i) => {
              const on = sel.has(p.username);
              const why = disabledWhy?.(p) ?? (!on && full ? `Up to ${max} at a time` : null);
              return (
                <li key={p.username} aria-setsize={shown.length} aria-posinset={start + i + 1} style={{ top: (start + i) * ROW, height: ROW }}
                  className={cn('absolute inset-x-0 flex items-center gap-2 border-t border-line/60 px-3 text-sm first:border-t-0', why && 'text-fg-3')}>
                  <input type="checkbox" aria-label={p.email ?? p.username} disabled={disabled || !!why} checked={on} onChange={() => toggle(p.username)} className="accent-[var(--accent)]" />
                  <span className="min-w-0 flex-1 truncate">{p.email ?? p.username}</span>
                  <span className="shrink-0 text-xs text-fg-3">{why ?? note?.(p)}</span>
                </li>
              );
            })}
          </ul>
        ) : <p className="px-3 py-2 text-xs text-fg-3">Nobody matches.</p>}
      </div>
      {/* With chips, the caller's label carries the count ("People · 2 selected · up to 200"). */}
      {!chips && <p className={cn('text-xs', full ? 'text-fg-2' : 'text-fg-3')}>{selected.length} selected · up to {max}{full ? '. Remove someone to add another.' : ''}</p>}
    </div>
  );
}
