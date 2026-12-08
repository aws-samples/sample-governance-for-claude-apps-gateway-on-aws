// Contained scrolling. <Fill> sizes itself to the rest of the viewport on wide screens, so the page header stays
// put; <Scroll> regions inside it scroll on their own. Below 1024 px both are plain blocks and the page scrolls.
import { createContext, useContext, useRef, type CSSProperties, type ReactNode } from 'react';
import { PaneContext, useFillHeight } from '@/lib/useFillHeight';

// Local copy of ui.cn: ui.tsx imports this file, so importing back would be a cycle.
const cn = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ');

const FillActive = createContext(false);
/** True when an ancestor <Fill> is sizing to the viewport (wide screens). Panel and DataTable flex to fit inside it. */
export const useFillActive = () => useContext(FillActive);

/**
 * `mode="height"` fills the viewport exactly (side-by-side panes: section list + section, versions + diff).
 * `mode="max"` only caps the height, so a short list keeps its natural size and a long one scrolls inside.
 * `deps`: values that move the frame (data loading, banners appearing) so it re-measures.
 */
export function Fill({ children, className, mode = 'height', deps = [], style, min }: { children: ReactNode; className?: string; mode?: 'height' | 'max'; deps?: unknown[]; style?: CSSProperties; /** smallest height in px before the page scrolls instead (default 360) */ min?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const h = useFillHeight(ref, deps, min ? { min } : undefined);
  const size: CSSProperties | undefined = h === undefined ? undefined : mode === 'height' ? { height: h } : { maxHeight: h };
  return (
    <FillActive.Provider value={h !== undefined}>
      <div ref={ref} style={{ ...style, ...size }} className={cn(h !== undefined && 'flex min-h-0 flex-col', className)}>{children}</div>
    </FillActive.Provider>
  );
}

/** A region that scrolls on its own inside <Fill>. Keyboard users can focus it to scroll with the arrow keys. */
export function Scroll({ children, className, label, x }: { children: ReactNode; className?: string; label?: string; /** also scroll sideways (wide tables) */ x?: boolean }) {
  const active = useContext(FillActive);
  return (
    <PaneContext.Provider value={active}>
      <div tabIndex={active ? 0 : undefined} aria-label={active ? label : undefined} role={active && label ? 'region' : undefined}
        className={cn('min-w-0', x && 'overflow-x-auto', active && cn('min-h-0 flex-1 overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-accent/30', x ? 'overflow-auto' : 'overflow-y-auto'), className)}>
        {children}
      </div>
    </PaneContext.Provider>
  );
}
