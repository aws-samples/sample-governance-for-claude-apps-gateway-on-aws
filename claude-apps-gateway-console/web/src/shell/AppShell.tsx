import { useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Menu, Moon, Sun, RefreshCw, Rows3, Rows4, Search } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Sidebar } from './Sidebar';
import { CommandPalette } from './CommandPalette';
import { LocationTracker } from './nav';
import { ConfirmHost, Toaster } from '@/components/feedback';
import { useHealthSummary } from '@/lib/api';
import { cn } from '@/components/ui';
import { useDensity } from '@/lib/density';

type Theme = 'dark' | 'light';
/** `?theme=light|dark` wins once (used by screenshots and shared links), then the stored choice, then light. */
function initialTheme(): Theme {
  const q = new URLSearchParams(window.location.search).get('theme');
  if (q === 'light' || q === 'dark') return q;
  const stored = localStorage.getItem('console.theme');
  return stored === 'dark' || stored === 'light' ? stored : 'light';
}

function HealthPill() {
  const h = useHealthSummary();
  const d = h.data;
  const sev = !d ? 'off' : d.label === 'Healthy' ? 'ok' : d.label === 'Degraded' ? 'warn' : 'bad';
  const dot = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad', off: 'bg-fg-3' }[sev];
  const text = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', off: 'text-fg-3' }[sev];
  return (
    <span className={cn('chip h-8 px-3 bg-panel-2 border border-line', text)} title={d?.reasons.length ? d.reasons.join('; ') : d ? 'All gateway tasks are running and healthy' : 'Checking gateway health…'} aria-live="polite">
      <span className={cn('h-2 w-2 rounded-full shrink-0', dot, sev === 'ok' && 'shadow-[0_0_0_3px_color-mix(in_srgb,var(--ok)_25%,transparent)]')} aria-hidden />
      <span className="font-semibold">{d?.label ?? '…'}</span>
    </span>
  );
}

/**
 * Content width by page type on large monitors: lists, tables and logs use the width (up to
 * 2400 px), dashboards up to 1920 px, editors and reading pages stay at 1600 px. Below about 1840 px it makes no
 * difference.
 */
const TABLE_PAGES = new Set(['/activity/logs', '/access/people', '/access/groups', '/access/policies', '/spend/models', '/spend/limits', '/platform/deployment', '/clients/apps']);
const DASH_PAGES = new Set(['/', '/activity/health', '/spend/usage', '/spend/cost', '/access/network', '/clients/telemetry', '/clients/rollout', '/platform/security']);
export const pageWidthClass = (path: string) => (TABLE_PAGES.has(path) ? 'max-w-[2400px]' : DASH_PAGES.has(path) ? 'max-w-[1920px]' : 'max-w-[1600px]');

/** Shell: sidebar + top bar (⌘K, health, refresh, theme). Pages render their own header through components/page.tsx. */
export function AppShell({ children }: { children: ReactNode }) {
  const loc = useLocation();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('console.sidebar') === 'collapsed' || window.innerWidth < 1200);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 768);
  const [drawer, setDrawer] = useState(false);
  // Rail below 1200 px, drawer below 768 px; ⌘\ / Ctrl+\ toggles the rail. Only a toggle is remembered: the
  // automatic rail on a small window isn't the person's choice, so a later visit on a large monitor opens in full.
  const toggle = () => setCollapsed((c) => { const n = !c; localStorage.setItem('console.sidebar', n ? 'collapsed' : 'open'); return n; });
  useEffect(() => {
    let wide = window.innerWidth >= 1200;
    const onResize = () => {
      const w = window.innerWidth;
      setNarrow(w < 768);
      if (wide && w < 1200) setCollapsed(true);
      if (!wide && w >= 1200 && localStorage.getItem('console.sidebar') !== 'collapsed') setCollapsed(false);
      wide = w >= 1200;
    };
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === '\\') { e.preventDefault(); toggle(); } if (e.key === 'Escape') setDrawer(false); };
    window.addEventListener('resize', onResize); window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('resize', onResize); window.removeEventListener('keydown', onKey); };
  }, []);
  useEffect(() => { setDrawer(false); }, [loc.pathname]);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  useEffect(() => { document.documentElement.classList.toggle('light', theme === 'light'); document.documentElement.classList.toggle('dark', theme === 'dark'); localStorage.setItem('console.theme', theme); }, [theme]);
  const [density, setDensity] = useDensity();
  const qc = useQueryClient();

  return (
    <div className="h-full flex">
      {!narrow && <Sidebar collapsed={collapsed} onToggle={toggle} />}
      {narrow && drawer && (
        <div className="fixed inset-0 z-40 flex" role="dialog" aria-modal="true" aria-label="Navigation">
          <Sidebar collapsed={false} onToggle={() => {}} drawer onClose={() => setDrawer(false)} />
          <button type="button" className="flex-1 bg-black/30" aria-label="Close navigation" onClick={() => setDrawer(false)} />
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col h-full">
        <header className="h-14 shrink-0 bg-panel border-b border-line flex items-center gap-3 px-6 sticky top-0 z-30">
          {narrow && <button type="button" onClick={() => setDrawer(true)} className="h-8 w-8 grid place-items-center rounded-ctl border border-line text-fg-2 hover:text-fg" aria-label="Open navigation"><Menu size={15} /></button>}
          <button onClick={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }))} className="hidden md:flex items-center gap-2 h-8 px-3 rounded-ctl bg-panel-2 border border-line text-xs text-fg-3 hover:text-fg w-80"><Search size={12} /> Jump to a page, person or policy <kbd className="ml-auto font-mono text-xs bg-panel px-1 rounded border border-line">⌘K</kbd></button>
          <div className="ml-auto flex items-center gap-2">
            <HealthPill />
            <button onClick={() => qc.invalidateQueries()} className="h-8 w-8 grid place-items-center rounded-ctl bg-panel-2 border border-line text-fg-2 hover:text-fg" title="Refresh all" aria-label="Refresh all"><RefreshCw size={13} /></button>
            {/* Table density (lib/density.ts). */}
            <button type="button" onClick={() => setDensity(density === 'compact' ? 'comfortable' : 'compact')} aria-pressed={density === 'compact'}
              className="h-8 w-8 grid place-items-center rounded-ctl bg-panel-2 border border-line text-fg-2 hover:text-fg aria-pressed:text-accent"
              title={density === 'compact' ? 'Compact tables: on (show roomier rows)' : 'Compact tables: off (fit more rows)'} aria-label="Compact tables">{density === 'compact' ? <Rows4 size={13} /> : <Rows3 size={13} />}</button>
            <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} className="h-8 w-8 grid place-items-center rounded-ctl bg-panel-2 border border-line text-fg-2 hover:text-fg" title="Toggle theme" aria-label="Toggle theme">{theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}</button>
          </div>
        </header>
        <main className="flex-1 overflow-y-auto">
          <div className={cn('mx-auto p-6', pageWidthClass(loc.pathname))}>
            {/* Keyed on theme too, so Recharts re-reads the runtime color tokens after a toggle. The 150 ms shift never hides content. */}
            <motion.div key={loc.pathname + theme} initial={{ y: 4 }} animate={{ y: 0 }} transition={{ duration: 0.15 }}>
              {children}
            </motion.div>
          </div>
        </main>
      </div>
      <ConfirmHost /><Toaster /><CommandPalette /><LocationTracker />
    </div>
  );
}
