import { createContext, useContext, useLayoutEffect, useState, type RefObject } from 'react';

/**
 * Height that makes `ref` fill the rest of the page's scroll container (AppShell's <main>), so the page itself
 * stops scrolling and the panes inside `ref` scroll on their own. Only on wide screens (≥ `minWidth`), where the
 * panes sit side by side; on narrow screens it returns undefined and the page scrolls as usual.
 */
export function useFillHeight(ref: RefObject<HTMLElement | null>, deps: unknown[] = [], { bottom = 24, min = 360, minWidth = 1024 } = {}): number | undefined {
  const [h, setH] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const main = el.closest('main');
    const measure = () => {
      const wide = typeof window.matchMedia === 'function' ? window.matchMedia(`(min-width: ${minWidth}px)`).matches : false;
      if (!wide || !main) { setH(undefined); return; }
      const offset = el.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
      setH(Math.max(min, Math.floor(main.clientHeight - offset - bottom)));
    };
    measure();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    if (main && ro) ro.observe(main);
    // Content above the frame (banners, wrapping chips) can move it; re-measure when the page content resizes.
    const content = main?.firstElementChild;
    if (content && ro) ro.observe(content);
    window.addEventListener('resize', measure);
    return () => { ro?.disconnect(); window.removeEventListener('resize', measure); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, bottom, min, minWidth, ...deps]);
  return h;
}

/**
 * True inside a contained scroll pane. Viewers with their own max-height (Code, Json, DiffViewer) drop it there,
 * so a pane never shows a scrollbar inside a scrollbar.
 */
export const PaneContext = createContext(false);
export const useInPane = () => useContext(PaneContext);
