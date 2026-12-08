// Menu button (WAI-ARIA APG "menu button" pattern): a button that opens a list of actions. Arrow keys move, Home/End
// jump, Enter/Space choose, Escape or Tab closes and focus returns to the button. Disabled items stay in the list with
// the reason under the label (aria-disabled, still focusable, so screen readers hear why). Destructive items go last,
// in red, after a separator.
// The list is a floating layer (lib/floating.ts): drawn above the page, opened toward the side with room and kept
// inside the window, so a ⋯ in a table's last column or a row near the bottom is never cut. Phones get a bottom sheet.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { cn } from '@/components/ui';
import { FloatingPortal, useFloating } from '@/lib/floating';

export interface MenuItem { id: string; label: ReactNode; onSelect: () => void; disabled?: string | false; danger?: boolean; hint?: ReactNode }
export type MenuEntry = MenuItem | { separator: true; id: string } | { heading: string; id: string };
const isItem = (e: MenuEntry): e is MenuItem => 'onSelect' in e;

/**
 * `icon`: a ⋯ row-menu trigger (needs `label` as a string for its accessible name); clicks never reach the row.
 * `align`: which edge of the button the list lines up with when there's room ('left' = start, 'right' = end).
 * `triggerClassName`: replaces the trigger's own look (e.g. an outlined ⋯ in a page header).
 */
export function Menu({ label, items, align = 'left', className, icon, header, triggerClassName }: { label: ReactNode; items: MenuEntry[]; align?: 'left' | 'right'; className?: string; icon?: boolean; header?: ReactNode; triggerClassName?: string }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const { style } = useFloating(open, btn, list, { align: align === 'right' ? 'end' : 'start', phoneSheet: true });
  const focusables = () => [...(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const close = (refocus = true) => { setOpen(false); if (refocus) btn.current?.focus(); };

  useEffect(() => {
    if (!open) return;
    focusables()[0]?.focus({ preventScroll: true });
    const out = (e: MouseEvent) => { if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', out);
    return () => document.removeEventListener('mousedown', out);
  }, [open]);

  const onKey = (e: React.KeyboardEvent) => {
    const els = focusables(); const i = els.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => { e.preventDefault(); els[(n + els.length) % els.length]?.focus(); };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(els.length - 1);
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Tab') close(false);
  };
  const choose = (it: MenuItem) => { if (it.disabled) return; close(); it.onSelect(); };

  return (
    // The portal is still inside this span in React's tree, so clicks and keys in the list stop here too.
    <span className={cn('relative inline-block', className)} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button ref={btn} type="button" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)} aria-label={icon && typeof label === 'string' ? label : undefined}
        onKeyDown={(e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); } }}
        className={triggerClassName ?? (icon ? 'inline-flex h-7 w-7 items-center justify-center rounded-ctl text-fg-3 hover:bg-panel-2 hover:text-fg' : 'inline-flex h-7 items-center gap-1 rounded-ctl border border-line bg-panel px-2.5 text-sm text-fg hover:bg-panel-2')}>
        {icon ? <MoreHorizontal size={16} aria-hidden /> : <>{label}<ChevronDown size={13} aria-hidden className={cn('transition-transform', open && 'rotate-180')} /></>}
      </button>
      {open && (
        <FloatingPortal>
          <div ref={list} id={id} role="menu" aria-label={typeof label === 'string' ? label : 'Actions'} onKeyDown={onKey} style={style}
            className={cn('fixed z-[65] min-w-[240px] max-w-[min(320px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-ctl border border-line-strong bg-panel p-1 shadow-pop',
              'phone:inset-x-0 phone:bottom-0 phone:top-auto phone:max-h-[75vh] phone:max-w-none phone:rounded-b-none phone:p-2 phone:pb-5')}>
            {header && <div role="presentation" className="px-2.5 pb-1 pt-1.5 text-xs text-fg-3">{header}</div>}
            {items.map((e) => {
              if ('separator' in e) return <div key={e.id} role="separator" className="my-1 border-t border-line" />;
              if ('heading' in e) return <div key={e.id} role="presentation" className="px-2.5 pb-0.5 pt-1.5 text-xs font-medium text-fg-3">{e.heading}</div>;
              if (!isItem(e)) return null;
              return (
                <div key={e.id} role="menuitem" tabIndex={-1} aria-disabled={e.disabled ? true : undefined}
                  onClick={() => choose(e)} onKeyDown={(k) => { if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); choose(e); } }}
                  className={cn('cursor-pointer rounded px-2.5 py-1.5 text-sm outline-none focus:bg-panel-2 hover:bg-panel-2',
                    e.disabled ? 'cursor-default text-fg-3' : e.danger ? 'text-bad' : 'text-fg')}>
                  <span className="block">{e.label}</span>
                  {(e.disabled || e.hint) && <span className="block text-xs text-fg-3">{e.disabled || e.hint}</span>}
                </div>
              );
            })}
          </div>
        </FloatingPortal>
      )}
    </span>
  );
}
