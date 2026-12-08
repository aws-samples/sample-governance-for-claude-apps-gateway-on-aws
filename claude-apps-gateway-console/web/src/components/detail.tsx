import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useReducedMotion } from 'framer-motion';
import type { LucideIcon } from 'lucide-react';
import { IconTile, Panel, cn } from './ui';

export interface DetailNavItem { id: string; label: string }

/** Click handler for in-page `#id` links: smooth scroll inside <main> (instant under reduced motion) and keep the hash in the URL. */
export function useSectionJump() {
  const navigate = useNavigate();
  const { search } = useLocation();
  const reduced = useReducedMotion();
  return useCallback((id: string) => (e: MouseEvent) => {
    const el = document.getElementById(id);
    if (!el || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    navigate({ search, hash: `#${id}` }, { replace: true, preventScrollReset: true });
  }, [navigate, search, reduced]);
}

/**
 * Detail page body: sticky "On this page" rail on the left, one card per section on the right.
 * Scroll-spy watches the sections inside <main> (the app's scroll container) and marks the active link aria-current="location".
 */
export function DetailLayout({ sections, children }: { sections: DetailNavItem[]; children: ReactNode }) {
  const { hash } = useLocation();
  const jump = useSectionJump();
  const ids = sections.map((s) => s.id);
  const key = ids.join('|');
  const fromHash = hash.slice(1);
  const [active, setActive] = useState(ids.includes(fromHash) ? fromHash : ids[0]);

  useEffect(() => {
    const root = document.querySelector('main');
    const els = key.split('|').map((id) => document.getElementById(id)).filter((e): e is HTMLElement => !!e);
    if (!root || !els.length) return;
    const visible = new Set<string>();
    const pick = () => {
      // At the bottom the last sections can never reach the top band, so the last one wins.
      // A section the user jumped to (#hash) wins there while it is still on screen.
      if (root.scrollTop + root.clientHeight >= root.scrollHeight - 4) {
        const rb = root.getBoundingClientRect();
        const target = els.find((e) => `#${e.id}` === window.location.hash);
        const tr = target?.getBoundingClientRect();
        setActive(target && tr && tr.top >= rb.top - 8 && tr.top < rb.bottom ? target.id : els[els.length - 1].id);
        return;
      }
      const first = els.find((e) => visible.has(e.id));
      if (first) setActive(first.id);
    };
    const obs = new IntersectionObserver((entries) => {
      for (const en of entries) { if (en.isIntersecting) visible.add(en.target.id); else visible.delete(en.target.id); }
      pick();
    }, { root, rootMargin: '-15% 0px -70% 0px' });
    els.forEach((e) => obs.observe(e));
    root.addEventListener('scroll', pick, { passive: true });
    return () => { obs.disconnect(); root.removeEventListener('scroll', pick); };
  }, [key]);

  return (
    <div className="flex items-start gap-5">
      <nav aria-label="On this page" className="w-44 shrink-0 sticky top-4 self-start hidden md:block">
        <ul className="space-y-0.5 border-l border-line">
          {sections.map((s) => {
            const on = s.id === active;
            return (
              <li key={s.id}>
                <a href={`#${s.id}`} onClick={(e) => { setActive(s.id); jump(s.id)(e); }} aria-current={on ? 'location' : undefined}
                  className={cn('block -ml-px border-l-2 pl-3 pr-1 py-1 text-sm leading-snug', on ? 'border-accent text-accent font-semibold' : 'border-transparent text-fg-2 hover:text-fg')}>
                  {s.label}
                </a>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="flex-1 min-w-0 space-y-4">{children}</div>
    </div>
  );
}

/** One rail section as a card. `collapsed` renders a one-line card (title + summary) for empty or all-default sections. */
export function DetailSection({ id, title, icon, right, summary, collapsed, subtitle, note, children }: {
  id: string; title: string; icon?: LucideIcon; right?: ReactNode; summary?: ReactNode; collapsed?: boolean; subtitle?: string; note?: ReactNode; children?: ReactNode;
}) {
  // Stable outer element so the scroll-spy keeps observing it when a section flips between collapsed and expanded.
  return (
    <div id={id} className="scroll-mt-4">
      {collapsed ? (
        <section className="panel flex items-center gap-2.5 px-4 py-2.5 min-w-0">
          {icon && <IconTile icon={icon} />}
          <h2 className="text-sm font-semibold text-fg shrink-0">{title}</h2>
          {summary && <span className="text-xs text-fg-3 truncate min-w-0" title={typeof summary === 'string' ? summary : undefined}>{summary}</span>}
          {right && <span className="ml-auto shrink-0 flex items-center gap-2 text-xs text-fg-3">{right}</span>}
        </section>
      ) : <Panel icon={icon} title={title} subtitle={subtitle} right={right} note={note}>{children}</Panel>}
    </div>
  );
}

/** Scroll <main> to `location.hash` once, after the content above the target has rendered (`ready`). */
export function useHashScroll(ready: boolean) {
  const { hash } = useLocation();
  const done = useRef(false);
  useEffect(() => {
    if (!ready || done.current || !hash) return;
    const el = document.getElementById(decodeURIComponent(hash.slice(1)));
    if (!el) return;
    // Let the page fade-in and late layout settle first; mark done only once it ran (StrictMode re-runs effects).
    const t = window.setTimeout(() => { done.current = true; el.scrollIntoView({ block: 'start' }); }, 60);
    return () => window.clearTimeout(t);
  }, [ready, hash]);
}

/** Small KPI tile for changing numbers inside a section card (max four per row). */
export function Stat({ kicker, value, title, sub }: { kicker: string; value: ReactNode; title?: string; sub?: ReactNode }) {
  return (
    <div className="rounded-card border border-line bg-panel-2/40 px-3 py-2.5 min-w-0">
      <div className="kicker truncate">{kicker}</div>
      <div className="text-lg font-semibold tabular-nums mt-1.5 leading-none tracking-[-0.01em]" title={title}>{value}</div>
      {sub && <div className="mt-1 text-xs text-fg-3 truncate">{sub}</div>}
    </div>
  );
}

/** Sub-heading inside a section card (MCP: "Managed MCP servers", Desktop: "Tabs"…). */
export function SubHead({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return <div className="flex items-center justify-between gap-2 mb-1"><h3 className="kicker">{children}</h3>{right}</div>;
}
