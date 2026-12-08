// A select for long option lists (70+ groups): a button showing the choice, and a popover with a search box and a
// scrolling list (ARIA combobox + listbox). Arrow keys move, Enter picks, Escape closes. Short lists keep <select>.
// The popover is a floating layer (lib/floating.ts), so a side sheet or a toolbar edge never cuts it.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from './ui';
import { FloatingPortal, useFloating } from '@/lib/floating';

export interface SearchSelectOption { value: string; label: string }
/** Past this many options, pages use SearchSelect instead of a plain <select>. */
export const SEARCH_SELECT_AFTER = 15;

export function SearchSelect({ label, value, options, onChange, placeholder = 'Search…', className, disabled }: {
  /** Accessible name, e.g. "Filter by group". */
  label: string; value: string; options: SearchSelectOption[]; onChange: (value: string) => void;
  placeholder?: string; className?: string; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const id = useId();
  const shown = useMemo(() => { const t = q.trim().toLowerCase(); return t ? options.filter((o) => o.label.toLowerCase().includes(t)) : options; }, [options, q]);
  const current = options.find((o) => o.value === value) ?? options[0];
  const { style } = useFloating(open, btn, pop, { align: 'start' });
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { const t = e.target as Node; if (!root.current?.contains(t) && !pop.current?.contains(t)) setOpen(false); };
    window.addEventListener('mousedown', h); return () => window.removeEventListener('mousedown', h);
  }, [open]);
  useEffect(() => { list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView?.({ block: 'nearest' }); }, [active]);
  const pick = (o: SearchSelectOption) => { onChange(o.value); setOpen(false); setQ(''); };
  const openList = () => { setOpen(true); setQ(''); setActive(Math.max(0, options.findIndex((o) => o.value === value))); };
  return (
    <div ref={root} className={cn('relative', className)}>
      <button ref={btn} type="button" aria-label={`${label}: ${current?.label ?? ''}`} aria-haspopup="listbox" aria-expanded={open} disabled={disabled}
        onClick={() => (open ? setOpen(false) : openList())}
        className="inline-flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-ctl border border-line bg-panel px-2 text-sm text-fg-2 hover:text-fg disabled:opacity-50">
        <span className="truncate">{current?.label}</span><ChevronDown size={13} className="shrink-0 text-fg-3" aria-hidden />
      </button>
      {open && (
        <FloatingPortal>
        <div ref={pop} style={style} className="fixed z-[65] flex w-72 max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-ctl border border-line-strong bg-panel p-2 shadow-pop">
          <input autoFocus role="combobox" aria-label={`Search ${label.toLowerCase()}`} aria-expanded aria-controls={id} aria-autocomplete="list"
            aria-activedescendant={shown[active] ? `${id}-${active}` : undefined} value={q} placeholder={placeholder}
            onChange={(e) => { setQ(e.target.value); setActive(0); }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(shown.length - 1, a + 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
              else if (e.key === 'Enter') { e.preventDefault(); if (shown[active]) pick(shown[active]); }
              else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
            }}
            className="mb-2 w-full rounded-ctl border border-line bg-panel-2 px-2 py-1 text-sm text-fg outline-none focus:border-accent" />
          <ul ref={list} id={id} role="listbox" aria-label={label} className="max-h-64 min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {shown.map((o, i) => (
              <li key={o.value || '_all'} id={`${id}-${i}`} data-i={i} role="option" aria-selected={o.value === value}
                onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(o)}
                className={cn('cursor-pointer truncate rounded px-2 py-1.5 text-sm', i === active ? 'bg-accent-soft text-accent' : 'text-fg-2', o.value === value && 'font-medium')}>{o.label}</li>
            ))}
            {!shown.length && <li className="px-2 py-1.5 text-sm text-fg-3">No match</li>}
          </ul>
          <p className="px-2 pt-1.5 text-xs text-fg-3">{shown.length === options.length ? `${options.length.toLocaleString('en-US')} options` : `${shown.length.toLocaleString('en-US')} of ${options.length.toLocaleString('en-US')}`}</p>
        </div>
        </FloatingPortal>
      )}
    </div>
  );
}
