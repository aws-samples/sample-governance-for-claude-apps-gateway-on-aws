// An element's own width, kept up to date (ResizeObserver). Use the returned callback as the element's ref, so an
// element that mounts later (after data loads) is measured too. null before it's measured, and in test DOMs without
// ResizeObserver: callers treat null as "wide" so nothing folds there.
import { useCallback, useLayoutEffect, useState } from 'react';

export function useWidth<T extends HTMLElement = HTMLElement>(): [number | null, (el: T | null) => void] {
  const [el, setEl] = useState<T | null>(null);
  const [w, setW] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    setW(el.getBoundingClientRect().width || null);
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width || null));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  const ref = useCallback((x: T | null) => setEl(x), []);
  return [w, ref];
}
