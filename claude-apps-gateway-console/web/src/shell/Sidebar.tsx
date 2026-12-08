import { Link, useLocation } from 'react-router-dom';
import { Eye, LogOut, Pencil, PanelLeftClose, PanelLeftOpen, ShieldCheck, X, type LucideIcon } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import { signOut } from '@/lib/auth';
import { useMe } from '@/lib/access';
import { useWaitingCount } from '@/lib/quota';
import { useApi, useConfigState } from '@/lib/api';
import { cn } from '@/components/ui';
import { OVERVIEW, SECTIONS, keepRange, useNavMatch, type SubPage } from './nav';
import type { ConfigIntegrity, Meta, SavedState, Severity } from '@shared/types';

interface NavBadge { text: string; sev: Severity; title: string }

/**
 * Badges only for setup steps and for status that is exact whenever it's read (the running image carries its config
 * hash). No finding counts: nothing re-checks findings between page loads. Counts of people or models are on the pages.
 * They reuse the pages' own query keys, so they cost no extra requests.
 */
function deploymentBadge(state: SavedState | undefined, integrity: ConfigIntegrity | undefined): NavBadge | undefined {
  if (state?.status === 'ahead') return { text: `${state.ahead} ahead`, sev: 'info', title: `${state.ahead} saved version${state.ahead === 1 ? '' : 's'} not running yet` };
  if (state?.status === 'outside') return { text: 'Outside', sev: 'warn', title: "The running image's config isn't a saved version (deployed outside the Admin Center)" };
  if (state?.status === 'match') return undefined;
  return integrity?.status === 'drift' ? { text: 'Drift', sev: 'bad', title: "The running image wasn't built from the saved gateway.yaml" } : undefined;
}
function useNavBadges(integrity: ConfigIntegrity | undefined, quota: boolean): Record<string, NavBadge | undefined> {
  // From /meta, not /users: the badge needs one setting, and /users is the whole directory (MBs at 5,000 people).
  const meta = useApi<Meta>('/meta', undefined, { ranged: false, refetchInterval: 120_000 }); // same query as the rail footer
  const state = useConfigState();
  // Requests waiting for a decision. [2026-12-01] Just the count (GET /requests?count=1).
  const waiting = useWaitingCount(quota);
  const pending = waiting.data?.pending ?? 0;
  return {
    '/spend/requests': quota && pending > 0 ? { text: String(pending), sev: 'info', title: `${pending} cap request${pending === 1 ? '' : 's'} waiting for a decision` } : undefined,
    '/access/sign-in': meta.data?.groupMatch === 'none' ? { text: 'Setup', sev: 'info', title: "Groups claim isn't readable, so group policies can't match anyone" } : undefined,
    '/platform/deployment': deploymentBadge(state.data, integrity),
  };
}

const BADGE: Record<Severity, string> = { warn: 'bg-warn/15 text-warn', bad: 'bg-bad/15 text-bad', ok: 'bg-ok/15 text-ok', info: 'bg-info/15 text-info', off: 'bg-panel-2 text-fg-3' };
const DOT: Record<Severity, string> = { warn: 'bg-warn', bad: 'bg-bad', ok: 'bg-ok', info: 'bg-info', off: 'bg-fg-3' };

/**
 * Primary navigation, following the admin-console pattern (environment at the top, sentence-case sections,
 * accent bar + tint on the current page, actionable badges, identity and mode at the bottom).
 * Collapses to a 56 px icon rail (button or ⌘\ / Ctrl+\); on small screens it opens as a drawer.
 * Spacing (32 px rows, 28 px section labels) keeps all 19 links on screen without scrolling at 1440×900.
 */
export function Sidebar({ collapsed, onToggle, drawer, onClose }: { collapsed: boolean; onToggle: () => void; drawer?: boolean; onClose?: () => void }) {
  const { search } = useLocation();
  const { page } = useNavMatch();
  const meta = useApi<Meta & { taskDefinition?: string }>('/meta', undefined, { ranged: false, refetchInterval: 120_000 });
  const integrity = useApi<ConfigIntegrity>('/config/integrity', undefined, { ranged: false, refetchInterval: 120_000 });
  const auth = useAuth();
  const me = useMe();
  const badges = useNavBadges(integrity.data, !!me.quotaRequests);
  // Role first (what this person may do), then where edits go when the admin is on a local dev server.
  const mode: { icon: LucideIcon; label: string; title: string } = me.role !== 'admin'
    ? { icon: Eye, label: 'View only', title: 'View-only Admin Center access' }
    : meta.data?.editMode === 'local'
      ? { icon: Pencil, label: 'Local editing', title: 'Admin · local editing (writes local files only)' }
      : meta.data?.editMode === 'managed'
        ? { icon: Pencil, label: 'Managed editing', title: 'Admin · managed editing (drafts and publish in the config bucket)' }
        : { icon: ShieldCheck, label: 'Admin', title: 'Admin' };
  const ModeIcon = mode.icon;
  const rail = collapsed && !drawer;
  const imageTag = integrity.data?.runningImage?.split(':').pop() ?? null;
  const envTitle = [meta.data?.stackName, meta.data?.region, meta.data?.account && `account ${meta.data.account}`, imageTag && `image ${imageTag}`].filter(Boolean).join(' · ');

  const row = (p: SubPage) => {
    const on = page === p;
    const b = badges[p.to];
    return (
      <Link to={keepRange(p.to, search)} title={rail ? (b ? `${p.label} · ${b.title}` : p.label) : b?.title} aria-current={on ? 'page' : undefined} onClick={drawer ? onClose : undefined}
        className={cn('relative mx-2 flex h-8 items-center gap-3 rounded-ctl text-base transition-colors duration-150',
          rail ? 'justify-center px-0' : 'px-2.5',
          on ? 'bg-side-active-bg font-semibold text-side-active-fg before:absolute before:-left-2 before:top-1 before:bottom-1 before:w-[3px] before:rounded-r-full before:bg-side-bar'
            : 'text-fg-2 hover:bg-side-hover hover:text-fg')}>
        <p.icon size={17} className={cn('shrink-0', on ? 'text-side-active-fg' : 'text-fg-3')} aria-hidden />
        <span className={rail ? 'sr-only' : 'truncate'}>{p.label}</span>
        {b && (rail
          ? <span className={cn('absolute right-2 top-1.5 h-1.5 w-1.5 rounded-full', DOT[b.sev])} aria-hidden />
          : <span className={cn('chip ml-auto px-2 text-sm tabular-nums', BADGE[b.sev])}>{b.text}</span>)}
      </Link>
    );
  };

  return (
    <aside aria-label="Sidebar" className={cn('flex h-full shrink-0 flex-col border-r border-line bg-side-bg transition-[width] duration-150', drawer && 'shadow-pop')} style={{ width: rail ? 56 : 240 }}>
      {/* Environment, with the collapse control built into the header (no separate footer row). */}
      <div className={cn('flex h-14 items-center gap-2.5 border-b border-line', rail ? 'justify-center px-0' : 'pl-3 pr-2')} title={envTitle || undefined}>
        {rail ? (
          <button type="button" onClick={onToggle} aria-label="Expand sidebar" title="Expand sidebar (⌘\)" className="group relative grid h-9 w-9 place-items-center overflow-hidden rounded-ctl border border-line bg-panel hover:bg-side-hover">
            <PanelLeftOpen size={17} className="text-fg-2 group-hover:text-fg" aria-hidden />
          </button>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              <div className="truncate text-md font-semibold leading-tight text-fg">Admin Center</div>
              <div className="truncate text-sm text-fg-3">{meta.data ? [meta.data.region, meta.data.gatewayVersion && `gateway ${meta.data.gatewayVersion}`].filter(Boolean).join(' · ') : '…'}</div>
            </div>
            {drawer
              ? <button type="button" onClick={onClose} aria-label="Close navigation" className="grid h-8 w-8 place-items-center rounded-ctl text-fg-3 hover:bg-side-hover hover:text-fg"><X size={16} /></button>
              : <button type="button" onClick={onToggle} aria-label="Collapse sidebar" title="Collapse sidebar (⌘\)" className="grid h-8 w-8 shrink-0 place-items-center rounded-ctl text-fg-3 hover:bg-side-hover hover:text-fg"><PanelLeftClose size={16} /></button>}
          </>
        )}
      </div>
      <nav aria-label="Primary" className="flex-1 overflow-y-auto py-2">
        {row(OVERVIEW)}
        {SECTIONS.map((s0) => ({ ...s0, pages: s0.pages.filter((p) => !p.requires || me[p.requires]) })).map((s) => (
          <div key={s.id}>
            <div data-nav-section className={rail ? 'mx-3 my-2 border-t border-line' : 'px-4 pt-2 pb-1 text-sm font-medium leading-4 text-fg-3'}>{rail ? null : s.label}</div>
            <ul>{s.pages.map((p) => <li key={p.to}>{row(p)}</li>)}</ul>
          </div>
        ))}
      </nav>
      {/* Identity and mode */}
      <div className={cn('border-t border-line text-sm', rail ? 'py-2' : 'p-3')}>
        {rail ? (
          <div className="grid place-items-center" title={mode.title}><ModeIcon size={13} className="text-fg-3" aria-label={mode.label} /></div>
        ) : (
          <div className="flex items-center gap-2">
            <div className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-panel-2 text-sm font-semibold text-fg-2" aria-hidden>{(auth.mode === 'signed-in' ? auth.email : 'L').slice(0, 1).toUpperCase()}</div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-base text-fg">{auth.mode === 'signed-in' ? auth.email : 'Local dev session'}</div>
              <div className="flex items-center gap-1 text-sm text-fg-3" title={mode.title}><ModeIcon size={12} aria-hidden /> {mode.label}</div>
            </div>
            {auth.mode === 'signed-in' && <button type="button" onClick={() => signOut(auth.cfg)} className="grid h-7 w-7 place-items-center rounded-ctl text-fg-3 hover:bg-side-hover hover:text-fg" title="Sign out" aria-label="Sign out"><LogOut size={13} /></button>}
          </div>
        )}
      </div>
    </aside>
  );
}
