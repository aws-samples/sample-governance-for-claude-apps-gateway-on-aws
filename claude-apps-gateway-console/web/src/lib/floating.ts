// Floating layers (menus, ⓘ popovers, pickers, the table column chooser): drawn in a layer above the page (a React
// portal into <body>), placed from the trigger's position, opened toward the side with room, kept 8 px inside the
// window, never taller than the room left (they scroll inside beyond that), and moved whenever anything scrolls or
// the window resizes. So no overflow box (a table's scroll area, a side sheet, the page's scroll area) and no screen
// edge can cut them. Phones (< 768 px) can keep their own bottom-sheet styles: then no inline position is set.
// z-index 65: above side sheets (50), the command palette and session dialog (60); below confirm dialogs (70) and
// notifications (80).
import { useCallback, useLayoutEffect, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

export type FloatAlign = 'start' | 'end';
export interface AnchorRect { top: number; bottom: number; left: number; right: number }
export interface Placement { top: number; left: number; maxHeight: number; side: 'below' | 'above' }

const MARGIN = 8;
const GAP = 4;
/** Below this much room a layer still opens at this height (it overlaps rather than shrinking to nothing). */
const MIN_ROOM = 120;

/**
 * Where a floating box of `size` goes next to `anchor` inside `view`. `align` is the preferred edge: 'start' lines the
 * box's left edge up with the anchor's, 'end' its right edge; the other one is used when the preferred one would run
 * past the window, and the result is clamped 8 px inside it. Below the anchor unless there's more room above.
 */
export function place(anchor: AnchorRect, size: { width: number; height: number }, view: { width: number; height: number }, align: FloatAlign = 'start', gap = GAP): Placement {
  const w = Math.min(size.width, Math.max(0, view.width - 2 * MARGIN));
  const startLeft = anchor.left, endLeft = anchor.right - w;
  const fitsStart = startLeft + w <= view.width - MARGIN, fitsEnd = endLeft >= MARGIN;
  let left = align === 'end' ? (fitsEnd || !fitsStart ? endLeft : startLeft) : (fitsStart || !fitsEnd ? startLeft : endLeft);
  left = Math.min(Math.max(left, MARGIN), Math.max(MARGIN, view.width - MARGIN - w));
  const below = view.height - anchor.bottom - gap - MARGIN, above = anchor.top - gap - MARGIN;
  const side: Placement['side'] = size.height <= below || below >= above ? 'below' : 'above';
  const room = Math.max(MIN_ROOM, side === 'below' ? below : above);
  const h = Math.min(size.height, room);
  let top = side === 'below' ? anchor.bottom + gap : anchor.top - gap - h;
  top = Math.min(Math.max(top, MARGIN), Math.max(MARGIN, view.height - MARGIN - h));
  return { top: Math.round(top), left: Math.round(left), maxHeight: Math.floor(room), side };
}

/** Phones keep bottom sheets for menus. */
export const isPhoneWidth = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767.98px)').matches;

/**
 * Position `floating` next to `anchor` while `open`. Returns the inline style for the floating element (fixed
 * position). Until the first measurement the layer sits off-screen but focusable, so a menu can move focus into it
 * on open. `phoneSheet`: below 768 px no inline position is returned and the element's own classes decide.
 */
export function useFloating(open: boolean, anchor: RefObject<HTMLElement>, floating: RefObject<HTMLElement>, opts: { align?: FloatAlign; gap?: number; phoneSheet?: boolean; /** px; the layer never grows taller (e.g. 60 % of the window) */ maxHeight?: () => number } = {}): { style: CSSProperties; side: Placement['side'] } {
  const { align = 'start', gap = GAP, phoneSheet = false, maxHeight } = opts;
  const [p, setP] = useState<Placement | null>(null);
  const [sheet, setSheet] = useState(() => phoneSheet && isPhoneWidth());
  const update = useCallback(() => {
    const onPhone = phoneSheet && isPhoneWidth();
    setSheet(onPhone);
    const a = anchor.current, f = floating.current;
    if (onPhone || !a || !f) return;
    const cap = maxHeight?.() ?? Infinity;
    const next = place(a.getBoundingClientRect(), { width: f.offsetWidth, height: Math.min(f.scrollHeight, cap) }, { width: window.innerWidth, height: window.innerHeight }, align, gap);
    if (next.maxHeight > cap) next.maxHeight = Math.floor(cap);
    setP((prev) => (prev && prev.top === next.top && prev.left === next.left && prev.maxHeight === next.maxHeight && prev.side === next.side ? prev : next));
  }, [anchor, floating, align, gap, phoneSheet, maxHeight]);
  useLayoutEffect(() => {
    if (!open) { setP(null); return; }
    update();
    window.addEventListener('resize', update);
    // Capture: a scroll in any box (a table, a sheet, the page) moves the trigger.
    window.addEventListener('scroll', update, true);
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => update());
    if (floating.current) ro?.observe(floating.current);
    return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); ro?.disconnect(); };
  }, [open, update]);
  if (sheet) return { style: {}, side: 'below' };
  return { style: p ? { position: 'fixed', top: p.top, left: p.left, maxHeight: p.maxHeight } : { position: 'fixed', top: 0, left: -10_000 }, side: p?.side ?? 'below' };
}

/** Render a floating layer into <body>, outside every overflow box. React events still bubble to the owner. */
export function FloatingPortal({ children }: { children: ReactNode }) {
  return typeof document === 'undefined' ? null : createPortal(children, document.body);
}
