import { useEffect, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { Activity, BarChart3, Boxes, Coins, Gauge, HeartPulse, KeyRound, KeySquare, Laptop, ListTree, MonitorDown, Network, PackageCheck, Radio, Rocket, Server, Settings, ShieldAlert, ShieldCheck, Sparkles, Users, UsersRound, Wallet, type LucideIcon, Inbox } from 'lucide-react';

/**
 * Single nav model: drives the sidebar, the section tab bar, breadcrumbs, page title/lede,
 * range-picker visibility and the ⌘K pages list, so they cannot drift apart.
 */
export type SectionId = 'activity' | 'access' | 'clients' | 'spend' | 'platform';

/** Which live count the sidebar renders right-aligned on a sub-page (reuses the pages' react-query keys). */
export type NavCount = 'users' | 'policies' | 'models';

export interface SubPage {
  to: string; label: string; icon: LucideIcon;
  /** One-line page description (<= 80 chars) rendered under the h1. */
  lede: string;
  count?: NavCount;
  /** Shows the global range picker in the page header. */
  timeBased?: boolean;
  /** The sub-page has detail routes below `to` (e.g. /access/people/:sub); their own range-picker rule. */
  detail?: { timeBased: boolean };
  /** Shown only when the API serves this feature (GET /me). */
  requires?: 'quotaRequests';
}
export interface Section { id: SectionId; label: string; icon: LucideIcon; pages: SubPage[] }

export const OVERVIEW: SubPage = { to: '/', label: 'Overview', icon: Gauge, timeBased: true, lede: 'Gateway status, the request path and recent activity.' };

export const SECTIONS: Section[] = [
  { id: 'activity', label: 'Activity', icon: Activity, pages: [
    { to: '/activity/health', label: 'Health', icon: HeartPulse, timeBased: true, lede: 'Probes, live traffic, outcomes, latency and capacity.' },
    { to: '/activity/logs', label: 'Logs', icon: ListTree, timeBased: true, lede: 'Every gateway audit event, searchable and filterable.' },
  ] },
  { id: 'access', label: 'Access', icon: ShieldCheck, pages: [
    { to: '/access/people', label: 'People', icon: Users, count: 'users', timeBased: true, detail: { timeBased: true }, lede: 'Everyone in the Cognito pool with activity, usage and spend.' },
    { to: '/access/groups', label: 'Groups', icon: UsersRound, lede: 'Cognito groups, the policy each selects, and their spend caps.' },
    { to: '/access/policies', label: 'Policies', icon: ShieldCheck, count: 'policies', detail: { timeBased: false }, lede: 'Who gets which models, tools and client settings. First match wins.' },
    { to: '/access/sign-in', label: 'Sign-in', icon: KeyRound, timeBased: true, lede: 'Identity provider, sign-in outcomes and denials.' },
    { to: '/access/network', label: 'Network', icon: Network, timeBased: true, lede: 'Who can reach the gateway, what stops them, and how the gateway reaches AWS.' },
  ] },
  { id: 'clients', label: 'Clients', icon: Laptop, pages: [
    { to: '/clients/apps', label: 'Apps & versions', icon: MonitorDown, timeBased: true, lede: 'Which Claude apps and versions people use, and who gets their settings.' },
    { to: '/clients/rollout', label: 'Rollout', icon: PackageCheck, timeBased: true, lede: 'MDM files that point Claude apps at the gateway, and whether devices use them.' },
    { to: '/clients/telemetry', label: 'Telemetry', icon: Radio, timeBased: true, lede: 'Whether client metrics are arriving, where they go and what they contain.' },
  ] },
  { id: 'spend', label: 'Models & spend', icon: Wallet, pages: [
    { to: '/spend/models', label: 'Models', icon: Boxes, count: 'models', timeBased: true, detail: { timeBased: true }, lede: 'Model catalog, Bedrock routing and who gets which model.' },
    { to: '/spend/usage', label: 'Usage', icon: BarChart3, timeBased: true, lede: 'Tokens and estimated spend by model and person.' },
    // "Cap requests": "Requests" is model calls everywhere else in the Admin Center.
    { to: '/spend/requests', label: 'Cap requests', icon: Inbox, requires: 'quotaRequests', detail: { timeBased: false }, lede: 'Requests for a higher spend cap, and the decisions on them.' },
    { to: '/spend/limits', label: 'Spend limits', icon: Gauge, lede: 'Who can spend how much, how close they are, and every change to a cap.' },
    { to: '/spend/cost', label: 'Cost & invoice', icon: Coins, timeBased: true, lede: 'What AWS bills for Bedrock and the gateway stack.' },
  ] },
  { id: 'platform', label: 'Platform', icon: Server, pages: [
    { to: '/platform/deployment', label: 'Deployment', icon: Rocket, lede: 'What runs, whether it matches the saved config, and what each deploy changed.' },
    { to: '/platform/security', label: 'Security', icon: ShieldAlert, timeBased: true, lede: 'Identity, secrets, data handling and the enforcement map.' },
    { to: '/platform/admin-api', label: 'Admin API', icon: KeySquare, lede: 'The gateway admin API as configured and the endpoints read here.' },
    { to: '/platform/config', label: 'Configuration', icon: Settings, lede: 'The saved gateway.yaml by section, redacted, and Admin Center settings.' },
    // The native settings that decide what the Admin Center can show about Claude use.
    { to: '/platform/insights', label: 'Insights', icon: Sparkles, timeBased: true, lede: 'What the gateway collects about Claude use, switched on and off in one place.' },
  ] },
];

/** Overview first, then every sub-page in sidebar order. */
export const ALL_PAGES: Array<{ page: SubPage; section?: Section }> = [
  { page: OVERVIEW },
  ...SECTIONS.flatMap((section) => section.pages.map((page) => ({ page, section }))),
];

export interface NavMatch { section?: Section; page: SubPage; isDetail: boolean }

/** Longest `to` prefix wins; anything below a sub-page's `to` is one of its detail routes. */
export function resolveNav(pathname: string): NavMatch {
  const path = pathname.replace(/\/+$/, '') || '/';
  let best: NavMatch | null = null;
  for (const { page, section } of ALL_PAGES) {
    if (page.to === '/') continue;
    if (path !== page.to && !path.startsWith(page.to + '/')) continue;
    if (!best || page.to.length > best.page.to.length) best = { section, page, isDetail: path !== page.to };
  }
  return best ?? { page: OVERVIEW, isDetail: false };
}

export function useNavMatch(): NavMatch {
  const { pathname } = useLocation();
  return useMemo(() => resolveNav(pathname), [pathname]);
}

/* ---------- where the reader came from (detail pages' Back) ---------- */
let currentAt: string | null = null;
let previousAt: string | null = null;
/** Mounted once inside the router: remembers the last two console URLs (path + query). */
export function LocationTracker(): null {
  const { pathname, search } = useLocation();
  useEffect(() => { const here = pathname + search; if (here !== currentAt) { previousAt = currentAt; currentAt = here; } }, [pathname, search]);
  return null;
}
/**
 * The console URL the reader came to `here` from, with its filters, page and sort, or null. Read during render the
 * tracker hasn't moved yet (it runs after), so "current" is still the page they left.
 */
export function cameFrom(here: string): string | null {
  const from = currentAt && currentAt !== here ? currentAt : previousAt;
  return from && from !== here ? from : null;
}
/**
 * Back for a detail page: the list they came from (People with its filters, Spend limits page 3, Cost…) when that was
 * another console page, else `fallback`. Another detail page of the same kind (person → person) falls back too.
 */
export function useBackTo(fallback: { to: string; label: string }): { to: string; label: string } {
  const { pathname, search } = useLocation();
  const from = cameFrom(pathname + search);
  if (!from) return fallback;
  const path = from.split('?')[0];
  const own = resolveNav(pathname);
  const m = resolveNav(path);
  if (m.isDetail && m.page.to === own.page.to) return fallback;
  return { to: from, label: m.page.label };
}
/** Carry only `?range=` from the current search onto `to` (keeps any `#hash` in `to` last); other params stay page-local. */
export function keepRange(to: string, search: string): string {
  const range = new URLSearchParams(search).get('range');
  if (!range) return to;
  const hashAt = to.indexOf('#');
  const base = hashAt >= 0 ? to.slice(0, hashAt) : to;
  const hash = hashAt >= 0 ? to.slice(hashAt) : '';
  const qAt = base.indexOf('?');
  if (qAt >= 0 && new URLSearchParams(base.slice(qAt)).has('range')) return to;
  return `${base}${qAt >= 0 ? '&' : '?'}range=${encodeURIComponent(range)}${hash}`;
}
