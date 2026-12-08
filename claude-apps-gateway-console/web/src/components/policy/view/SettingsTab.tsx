import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PaneContext, useFillHeight } from '@/lib/useFillHeight';
import { Link, useLocation } from 'react-router-dom';
import { Search } from 'lucide-react';
import { Badge, Panel, Seg, cn } from '@/components/ui';
import { keepRange } from '@/shell/nav';
import type { ConfigResp, PolicyStatusResp } from '@/lib/api';
import type { Policy } from '@shared/types';
import { CONTROLS, GROUPS, controlInfo, policyControls, uncataloguedKeys, type Control, type GroupId, type SetControl } from '../controls';
import { SettingRowView, shortValue, versionAtLeast } from './parts';

export type SectionId = 'overview' | GroupId;
/** Old anchors (#models, #mcp, #data, #summary) land on their new section. */
export const SECTION_ALIASES: Record<string, SectionId> = { summary: 'overview', models: 'access', data: 'tools', mcp: 'connectors', surfaces: 'desktop', 'cost': 'telemetry' };

function GatewayWide({ config }: { config: ConfigResp }) {
  const { search } = useLocation();
  const domains = (config.oidc.allowed_email_domains as string[] | undefined) ?? [];
  const dests = config.telemetry.forward_to;
  const rows: Array<[string, string, string]> = [
    ['Sign-in', domains.length ? domains.join(', ') : 'any domain', '/access/sign-in'],
    ['Network', `${config.accessControl.allow_cidrs.length} CIDR`, '/access/network'],
    ['Telemetry', dests.length ? `${dests.length} target${dests.length === 1 ? '' : 's'}` : 'not forwarded', '/clients/telemetry'],
    ['Spend caps', config.admin.enabled ? 'live' : 'off', '/spend/limits'],
  ];
  return (
    <div className="mt-4 border-t border-line pt-3 text-sm">
      <div className="mb-1.5 text-sm font-medium text-fg-3">Same for every policy</div>
      <ul className="space-y-1.5">{rows.map(([k, v, to]) => <li key={k}><Link to={keepRange(to, search)} className="flex justify-between gap-2 text-fg-2 hover:text-accent"><span>{k}</span><span className="text-fg">{v}</span></Link></li>)}</ul>
    </div>
  );
}

/** Rows for one group: every catalog setting (All) or only the set ones (Configured), under subgroup headings. */
function SectionTable({ items, config, running, showOrigin }: { items: Array<{ c: Control; s?: SetControl }>; config: ConfigResp; running: string | null; showOrigin: boolean }) {
  const subs: string[] = [];
  for (const { c } of items) { const sub = controlInfo(c).sub; if (!subs.includes(sub)) subs.push(sub); }
  return (
    <div className="panel overflow-hidden">
      {subs.map((sub) => (
        <div key={sub}>
          <div className="border-t border-line first:border-t-0 bg-panel-2/60 px-4 py-1.5 kicker">{sub}</div>
          <ul className="divide-y divide-line/50">
            {items.filter(({ c }) => controlInfo(c).sub === sub).map(({ c, s }) => (
              <SettingRowView key={c.key} c={c} value={s?.value} origin={s?.origin} config={config} showOrigin={showOrigin}
                locked={!!c.minGateway && versionAtLeast(running, c.minGateway) !== true && s === undefined} running={running} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function Overview({ p, set, config, status, go }: { p: Policy; set: SetControl[]; config: ConfigResp; status: PolicyStatusResp | undefined; go: (s: SectionId) => void }) {
  const own = set.filter((x) => x.origin !== 'inherited');
  const summary = (g: GroupId) => {
    const xs = set.filter((x) => x.control.group === g);
    const val = (k: string) => xs.find((x) => x.control.key === k)?.value;
    if (g === 'access') {
      const ids = val('cli.availableModels');
      if (!Array.isArray(ids)) return 'Every catalog model';
      if (!ids.length) return 'No models: every request is rejected';
      const def = config.models.find((m) => m.id === ids[0])?.label?.replace(/^Claude /, '') ?? ids[0];
      return `${ids.length} model${ids.length === 1 ? '' : 's'}, ${def} default; others rejected`;
    }
    if (g === 'desktop') {
      if (!p.effective.desktop) return 'Not opted in: Desktop gets 404';
      const tabs = xs.filter((x) => x.control.row === 'tabs' && x.value === true).map((x) => x.control.label);
      const rest = xs.filter((x) => x.control.row !== 'tabs').map((x) => shortValue(x.control, x.value, config));
      return ['Opted in', tabs.join(', '), ...rest].filter(Boolean).join('; ');
    }
    if (g === 'telemetry') {
      const tag = String(val('cli.env.OTEL_RESOURCE_ATTRIBUTES') ?? '').match(/team\.id=([^,]+)/)?.[1];
      return xs.length ? [tag ? `cost tag ${tag}` : 'no cost tag', ...xs.filter((x) => x.control.key !== 'cli.env.OTEL_RESOURCE_ATTRIBUTES').map((x) => shortValue(x.control, x.value, config))].join('; ') : 'Client defaults; no cost tag';
    }
    if (!xs.length) return 'Client defaults';
    const parts = xs.map((x) => shortValue(x.control, x.value, config)).filter((v, k, a) => a.indexOf(v) === k);
    return parts.slice(0, 3).join('; ') + (parts.length > 3 ? ` +${parts.length - 3}` : '');
  };
  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
      <Panel title="What this policy sets" right={<Badge sev="off">{own.length} of {CONTROLS.length} settings</Badge>} pad={false}>
        <ul className="divide-y divide-line/60">
          {GROUPS.map((g) => {
            const n = own.filter((x) => x.control.group === g.id).length;
            return (
              <li key={g.id}>
                <button type="button" onClick={() => go(g.id)} className="grid w-full grid-cols-[200px_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-panel-2/50">
                  <span className="font-medium text-fg">{g.label}</span>
                  <span className="truncate text-fg-2">{summary(g.id)}</span>
                  <span className="text-xs text-fg-3 tabular-nums">{n} set</span>
                </button>
              </li>
            );
          })}
        </ul>
        {uncataloguedKeys(p).length > 0 && (
          <div className="border-t border-line px-4 py-2.5 text-sm text-fg-2">
            <span className="font-medium text-fg">Also set, not explained here yet:</span>{' '}
            {uncataloguedKeys(p).map((k) => <Badge key={k} sev="off" mono className="mr-1">{k}</Badge>)}
          </div>
        )}
      </Panel>
      <div className="space-y-4">
        <Panel title="Delivery · last 30 days" pad={false}>
          <ul className="divide-y divide-line/60 text-sm">
            <li className="flex justify-between px-4 py-2"><span className="text-fg-2">Claude Desktop · /user/bootstrap</span><span className="tabular-nums font-medium">{status ? status.totals.desktopFetches : '…'}</span></li>
            <li className="flex justify-between px-4 py-2"><span className="text-fg-2">Claude Code · /managed/settings</span><span className="tabular-nums font-medium">{status ? status.totals.codeFetches : '…'}</span></li>
          </ul>
        </Panel>
      </div>
    </div>
  );
}

/** Settings tab: section list (with search) on the left, one section at a time on the right. */
export function SettingsTab({ p, base, config, status, running, section, go }: {
  p: Policy; base: Policy | null; config: ConfigResp; status: PolicyStatusResp | undefined; running: string | null; section: SectionId; go: (s: SectionId) => void;
}) {
  const [q, setQ] = useState('');
  const [pick, setView] = useState<'configured' | 'all' | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const height = useFillHeight(frame);
  // A new section starts at its top.
  useEffect(() => { pane.current?.scrollTo?.({ top: 0 }); }, [section, q]);
  const set = useMemo(() => policyControls(p, base), [p, base]);
  const byKey = useMemo(() => new Map(set.map((x) => [x.control.key, x])), [set]);
  const isGroup = !p.isCatchAll;
  const count = (g: GroupId) => set.filter((x) => x.control.group === g && x.origin !== 'inherited').length;
  const query = q.trim().toLowerCase();
  const matches = query ? CONTROLS.filter((c) => [c.label, c.key, controlInfo(c).desc, c.def].some((t) => t.toLowerCase().includes(query))) : [];

  let content: ReactNode;
  if (query) {
    const groups = GROUPS.filter((g) => matches.some((c) => c.group === g.id));
    content = (
      <div className="space-y-3">
        <h2 className="text-md font-semibold text-fg">{matches.length} setting{matches.length === 1 ? '' : 's'} match “{q.trim()}”</h2>
        {matches.length === 0 ? <p className="text-sm text-fg-3">No settings match. Search covers labels, descriptions and config keys such as desktop.banner.</p>
          : groups.map((g) => (
            <div key={g.id}>
              <div className="mb-1 flex items-center justify-between"><span className="kicker">{g.label}</span><button type="button" className="text-sm text-accent" onClick={() => { setQ(''); setView(null); go(g.id); }}>Open section →</button></div>
              <SectionTable items={matches.filter((c) => c.group === g.id).map((c) => ({ c, s: byKey.get(c.key) }))} config={config} running={running} showOrigin={isGroup} />
            </div>
          ))}
      </div>
    );
  } else if (section === 'overview') {
    content = <Overview p={p} set={set} config={config} status={status} go={go} />;
  } else {
    const g = GROUPS.find((x) => x.id === section)!;
    const all = CONTROLS.filter((c) => c.group === section);
    const configured = all.filter((c) => byKey.has(c.key));
    // Opens on Configured; a section with nothing configured opens on All so its settings show.
    const view = pick ?? (configured.length ? 'configured' : 'all');
    const items = (view === 'all' ? all : configured).map((c) => ({ c, s: byKey.get(c.key) }));
    const ownN = count(section);
    content = (
      <div className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <h2 className="text-md font-semibold text-fg">{g.label}</h2>
            <span className="text-xs text-fg-3">{ownN} configured{isGroup && configured.length > ownN ? ` · ${configured.length - ownN} inherited` : ''} · {all.length - configured.length} at client defaults</span>
          </div>
          <Seg ariaLabel="Settings shown" value={view} onChange={setView} options={[{ id: 'configured', label: 'Configured' }, { id: 'all', label: 'All' }]} />
        </div>
        {section === 'desktop' && !p.effective.desktop && <div className="rounded-ctl border border-line bg-panel px-3 py-2 text-sm text-fg-2">Not opted in: there's no <span className="font-mono">desktop:</span> block, so /user/bootstrap returns 404 and Desktop keeps its own defaults.</div>}
        {items.length ? <SectionTable items={items} config={config} running={running} showOrigin={isGroup} />
          : <div className="panel px-4 py-4 text-sm text-fg-2">Nothing configured in this section, so the client defaults apply. <button type="button" className="text-accent" onClick={() => setView('all')}>Show all {all.length} settings</button></div>}
        {view === 'configured' && items.length > 0 && all.length > configured.length && <p className="text-xs text-fg-3">{all.length - configured.length} more at client defaults · <button type="button" className="text-accent" onClick={() => setView('all')}>Show all</button></p>}
      </div>
    );
  }

  // The section list and the section each scroll inside their own pane, so the page header stays put.
  return (
    <div ref={frame} style={height ? { height } : undefined} className="grid gap-6 pt-1 lg:grid-cols-[230px_minmax(0,1fr)]">
      <nav aria-label="Policy sections" className="min-h-0 lg:overflow-y-auto lg:border-r lg:border-line lg:pr-4">
        <label className="flex items-center gap-2 rounded-ctl border border-line bg-panel px-3 py-2 text-base">
          <Search size={14} className="text-fg-3" aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search settings" aria-label="Search settings" className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-fg-3" />
        </label>
        <ul className="mt-3 space-y-0.5">
          {(['overview', ...GROUPS.map((g) => g.id)] as SectionId[]).map((id) => {
            const g = GROUPS.find((x) => x.id === id);
            const on = !query && section === id;
            return (
              <li key={id} className={cn(id === 'overview' && 'mb-2 border-b border-line pb-2')}>
                <button type="button" aria-current={on ? 'page' : undefined} onClick={() => { setQ(''); setView(null); go(id); }}
                  className={cn('flex w-full items-center justify-between rounded-ctl px-3 py-2 text-left text-base', on ? 'bg-side-active-bg font-semibold text-side-active-fg' : 'text-fg-2 hover:bg-panel-2/60')}>
                  <span>{g ? g.label : 'Overview'}</span>
                  {g && <span className="text-sm text-fg-3 tabular-nums">{count(g.id)}</span>}
                </button>
              </li>
            );
          })}
        </ul>
        <GatewayWide config={config} />
      </nav>
      <div ref={pane} tabIndex={height ? 0 : undefined} aria-label={height ? 'Section content' : undefined} className="min-h-0 min-w-0 lg:overflow-y-auto lg:pr-1 lg:pb-2 outline-none focus-visible:ring-2 focus-visible:ring-accent/30 rounded-card"><PaneContext.Provider value={!!height}>{content}</PaneContext.Provider></div>
    </div>
  );
}
