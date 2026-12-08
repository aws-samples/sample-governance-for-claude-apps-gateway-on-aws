// Ask before leaving a page with work in flight, in the console's
// own dialog. The app uses <BrowserRouter>, which has no navigation blocker, so this guards the two ways out:
// - In-app links (sidebar, breadcrumbs, any <a href> to this origin): a capture-phase click listener on the document
//   runs before React Router's Link handler, cancels the click, asks, and navigates only if the admin confirms.
// - Browser Back (only while `back` is on): a duplicate history entry is pushed on top, so Back lands on the same URL
//   (the page stays mounted); the popstate then asks, and either goes back for real or restores the guard entry.
// Closing the tab is the browser's own beforeunload prompt (set by the page).
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';

const GUARD = '__leaveGuard';

export function useLeaveGuard(active: boolean, ask: () => Promise<boolean>, opts: { back?: boolean } = {}) {
  const navigate = useNavigate();
  const askRef = useRef(ask); askRef.current = ask;
  const asking = useRef(false);

  // Links.
  useEffect(() => {
    if (!active) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || a.target && a.target !== '_self' || a.hasAttribute('download')) return;
      const url = new URL(a.href, location.href);
      if (url.origin !== location.origin) return;
      const to = url.pathname + url.search + url.hash;
      if (to === location.pathname + location.search + location.hash) return;
      e.preventDefault(); e.stopPropagation();
      if (asking.current) return;
      asking.current = true;
      void askRef.current().then((ok) => { asking.current = false; if (ok) navigate(to); });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [active, navigate]);

  // Back.
  const guarded = useRef(false);
  const back = active && !!opts.back;
  useEffect(() => {
    if (!back) return;
    if (!guarded.current) { history.pushState({ ...(history.state ?? {}), [GUARD]: true }, '', location.href); guarded.current = true; }
    const onPop = () => {
      if (!guarded.current || (history.state as Record<string, unknown> | null)?.[GUARD]) return;
      // Back took us off the guard entry onto the same URL: ask.
      guarded.current = false;
      if (asking.current) return;
      asking.current = true;
      void askRef.current().then((ok) => {
        asking.current = false;
        if (ok) history.back();
        else { history.pushState({ ...(history.state ?? {}), [GUARD]: true }, '', location.href); guarded.current = true; }
      });
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      // No longer needed (saved, or unmounting through a confirmed link): drop the guard entry if it's still on top.
      if (guarded.current && (history.state as Record<string, unknown> | null)?.[GUARD]) { guarded.current = false; history.back(); }
      guarded.current = false;
    };
  }, [back]);
}
