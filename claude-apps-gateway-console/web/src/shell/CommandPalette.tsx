import { useEffect, useMemo, useState } from 'react';
import { Command } from 'cmdk';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, useApi, type ConfigResp, type UsersResp } from '@/lib/api';
import { matchesPerson } from '@/lib/people';
import { modelColor } from '@/lib/colors';
import { useModelCatalog } from '@/lib/models';
import { OVERVIEW, SECTIONS, keepRange, type SubPage } from './nav';
import { useMe } from '@/lib/access';

const GROUP = '[&_[cmdk-group-heading]]:kicker [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1';
const ITEM = 'px-3 py-2 rounded-ctl cursor-pointer data-[selected=true]:bg-accent-soft data-[selected=true]:text-accent flex items-center gap-2';

/** `Everyone (base)` / `groups: a, b` / `email domain: x` (same wording as the Policies list). */
const policyLabel = (p: ConfigResp['policies'][number]) => (p.isCatchAll ? 'Everyone (base)' : p.match.groups ? `groups: ${p.match.groups.join(', ')}` : `email domain: ${p.match.email_domain ?? ''}`);

const LOGS: Array<[string, string]> = [
  ['Errors (≥400)', '/activity/logs?status=error'],
  ['Sign-in funnel', '/activity/logs?evt=device.authorize,device.verify,session.mint'],
  ['Denied access', '/activity/logs?evt=auth.denied,access.denied'],
  ['Config loads', '/activity/logs?evt=config.load'],
  ['Desktop bootstraps', '/activity/logs?evt=desktop_bootstrap.serve,desktop_bootstrap.denied'],
];
const GOTO: Array<[string, string]> = [
  ['Version history', '/platform/deployment'],
  ['What clients receive (Desktop / Claude Code / MCP)', '/access/policies/0#clients'],
  ['MDM files', '/clients/rollout'],
  ['Apps & versions', '/clients/apps'],
  ['Spend caps', '/spend/limits'],
  ['Spend to date', '/spend/limits?period=monthly'],
  ['Per-user cost', '/spend/cost'],
];

/** People listed in the palette at most; the rest are one item away ("See all N in People"). */
const PEOPLE_MAX = 8;
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const nav = useNavigate();
  const { search } = useLocation();
  const me = useMe();
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); } };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }, []);
  // The same query as People (same range key), so a list People already loaded is reused: at 5,000 people it's
  // ~3.5 MB and ~10 s cold. Only name, email and sub are used here.
  const users = useApi<UsersResp>('/users', undefined, { enabled: open, staleTime: 60_000 });
  const config = useQuery({ queryKey: ['/config', undefined], queryFn: () => api<ConfigResp>('/config'), enabled: open, staleTime: 60_000 });
  // Same catalog as the Models page and sidebar count (config fallback when /models fails); the sidebar already keeps these queries warm.
  const { models } = useModelCatalog();
  const go = (to: string) => { setOpen(false); setQuery(''); nav(keepRange(to, search)); };
  // A directory of thousands can't be one item per person: match on name, email or sub once two characters are typed,
  // list the first few, and hand the rest to People's search.
  // Typed enough to look for people but the list hasn't come yet (or couldn't be read): say so, not "No matches".
  const peopleState = query.trim().length < 2 || users.data ? null : users.error ? 'error' : 'loading';
  const people = useMemo(() => {
    const t = query.trim().toLowerCase();
    if (t.length < 2 || !users.data) return { rows: [] as Array<{ sub: string; email: string | null; name?: string | null }>, total: 0 };
    // The same rule as People's search (names and groups too), so its count is People's.
    const all = users.data.users.filter((u) => matchesPerson(u, t));
    return { rows: all.slice(0, PEOPLE_MAX), total: all.length };
  }, [users.data, query]);
  const pageItem = (p: SubPage, group: string) => (
    <Command.Item key={p.to} value={`page ${group} ${p.label}`} onSelect={() => go(p.to)} className={ITEM}><p.icon size={14} className="text-fg-3" />{p.label}<span className="ml-auto text-fg-3 text-xs">{group}</span></Command.Item>
  );
  return (
    <Command.Dialog open={open} onOpenChange={setOpen} label="Command palette" className="fixed inset-0 z-[60] flex items-start justify-center pt-[12vh]" overlayClassName="fixed inset-0 bg-black/60">
      <div className="w-[640px] max-w-[92vw] panel shadow-pop overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <Command.Input value={query} onValueChange={setQuery} placeholder="Jump to a page, person, policy or model…" className="w-full bg-transparent px-4 py-3 text-base outline-none border-b border-line" />
        <Command.List className="max-h-[50vh] overflow-y-auto p-2 text-sm">
          {peopleState
            ? <div role="status" className="px-3 py-2 text-fg-3">{peopleState === 'loading' ? 'Looking up people…' : "Couldn't load people to search. Pages, policies and models are still listed."}</div>
            : <Command.Empty className="px-3 py-6 text-center text-fg-3">No matches</Command.Empty>}
          <Command.Group heading="Overview" className={GROUP}>{pageItem(OVERVIEW, 'Overview')}</Command.Group>
          {SECTIONS.map((s) => <Command.Group key={s.id} heading={s.label} className={GROUP}>{s.pages.filter((p) => !p.requires || me[p.requires]).map((p) => pageItem(p, s.label))}</Command.Group>)}
          {people.total > 0 && <Command.Group heading="People" className={GROUP}>
            {people.rows.map((u) => <Command.Item key={u.sub} value={`person ${u.name ?? ''} ${u.email ?? ''} ${u.sub}`} onSelect={() => go(`/access/people/${encodeURIComponent(u.sub)}`)} className={ITEM}>{u.name ? <>{u.name}<span className="ml-2 text-xs text-fg-3">{u.email}</span></> : <>{u.email ?? u.sub}<span className="ml-2 font-mono text-xs text-fg-3">{u.sub.slice(0, 8)}…</span></>}<span className="ml-auto text-fg-3 text-xs">Access</span></Command.Item>)}
            {people.total > people.rows.length && <Command.Item value={`person all ${query}`} onSelect={() => go(`/access/people?q=${encodeURIComponent(query.trim())}`)} className={ITEM}>See all {people.total.toLocaleString('en-US')} matches in People<span className="ml-auto text-fg-3 text-xs">Access · People</span></Command.Item>}
          </Command.Group>}
          {!!config.data?.policies.length && <Command.Group heading="Policies" className={GROUP}>
            {config.data.policies.map((p) => <Command.Item key={p.index} value={`policy ${policyLabel(p)}`} onSelect={() => go(`/access/policies/${p.index}`)} className={ITEM}>{policyLabel(p)}<span className="ml-auto text-fg-3 text-xs">{p.isCatchAll ? 'every signed-in user' : 'matched by group / domain'}</span></Command.Item>)}
          </Command.Group>}
          {!!models?.length && <Command.Group heading="Models" className={GROUP}>
            {models.map((m) => <Command.Item key={m.id} value={`model ${m.id} ${m.label ?? ''}`} onSelect={() => go(`/spend/models/${m.id}`)} className={ITEM}><span className="h-2 w-2 rounded-full shrink-0" style={{ background: modelColor(m.id) }} aria-hidden />{m.label ?? m.id}<span className="ml-2 font-mono text-xs text-fg-3">{m.id}</span></Command.Item>)}
          </Command.Group>}
          <Command.Group heading="Logs" className={GROUP}>
            {LOGS.map(([l, to]) => <Command.Item key={to} value={`logs ${l}`} onSelect={() => go(to)} className={ITEM}>{l}<span className="ml-auto text-fg-3 text-xs">Activity · Logs</span></Command.Item>)}
          </Command.Group>
          <Command.Group heading="Go to" className={GROUP}>
            {GOTO.map(([l, to]) => <Command.Item key={to} value={`goto ${l}`} onSelect={() => go(to)} className={ITEM}>{l}</Command.Item>)}
          </Command.Group>
        </Command.List>
      </div>
    </Command.Dialog>
  );
}
