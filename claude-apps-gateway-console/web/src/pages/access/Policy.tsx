import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import yaml from 'js-yaml';
import { Download, Pencil } from 'lucide-react';
import { isEditMode, useDrafts } from '@/lib/drafts';
import { BTN, PRIMARY, draftHref, useStartDraft } from '@/components/policy/edit/DraftsPanel';
import { policyKey, startDelete, startDuplicate, startEdit } from '@/components/policy/edit/start';
import { useApi, usePolicyStatus, useUsers, type ConfigResp } from '@/lib/api';
import { Badge, Empty, Rows, Unavailable, cn } from '@/components/ui';
import { Page } from '@/components/page';
import { Menu } from '@/components/Menu';
import { matchRule, policyTitle } from '@/components/policy';
import { GROUPS } from '@/components/policy/controls';
import { SECTION_ALIASES, SettingsTab, type SectionId } from '@/components/policy/view/SettingsTab';
import { StatusTab } from '@/components/policy/view/StatusTab';
import { ClientsTab } from '@/components/policy/view/ClientsTab';
import { HistoryTab } from '@/components/policy/view/HistoryTab';
import { keepRange } from '@/shell/nav';
import type { Meta, Policy as PolicyT } from '@shared/types';
import { policyBlock } from '@shared/policyEdit';
import { useIsAdmin } from '@/lib/access';

type Tab = 'settings' | 'status' | 'clients' | 'history';
const TABS: Array<[Tab, string]> = [['settings', 'Settings'], ['status', 'Status'], ['clients', 'What clients receive'], ['history', 'History']];

/** The URL hash carries either a tab (#status, #clients, #history) or a Settings section (#tools, #desktop, …). */
function parseHash(hash: string): { tab: Tab; section: SectionId } {
  const h = decodeURIComponent(hash.replace(/^#/, ''));
  if (h === 'status' || h === 'clients' || h === 'history') return { tab: h, section: 'overview' };
  const ids = GROUPS.map((g) => g.id) as string[];
  if (ids.includes(h)) return { tab: 'settings', section: h as SectionId };
  return { tab: 'settings', section: SECTION_ALIASES[h] ?? 'overview' };
}

/** The policy as it appears in gateway.yaml, for Export YAML (serve_to_desktop and the code: spelling included). */
function policyYaml(p: PolicyT): string {
  return yaml.dump(policyBlock(p), { lineWidth: 120, noRefs: true });
}
function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/yaml' }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
}

/** Policy detail: Settings (section list + one section), Status, What clients receive, History. */
export function Policy() {
  const i = Number(useParams().i);
  const { hash, search, pathname } = useLocation();
  const navigate = useNavigate();
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  const meta = useApi<Meta>('/meta', undefined, { ranged: false });
  const users = useUsers();
  const status = usePolicyStatus(i);
  const admin = useIsAdmin();
  const editable = isEditMode(meta.data?.editMode) && admin;
  const drafts = useDrafts('policies', editable);
  const start = useStartDraft();
  const { tab, section } = parseHash(hash);
  const go = (h: string) => navigate({ pathname, search, hash: h === 'overview' || h === 'settings' ? '' : h }, { replace: true });

  const crumbs = (label: string) => [{ label: 'Access', to: '/access/people' }, { label: 'Policies', to: '/access/policies' }, { label }];
  const back = { to: '/access/policies', label: 'Policies' };
  if (c.error) return <Page title={`Policy #${i}`} crumbs={crumbs(`#${i}`)} back={back}><Unavailable title="Configuration unavailable" message="The saved gateway.yaml could not be read, so this policy cannot be shown." /></Page>;
  if (!c.data) return <Page title={`Policy #${i}`} crumbs={crumbs(`#${i}`)} back={back}><Rows n={10} /></Page>;
  const p = c.data.policies[i];
  if (!p) {
    const n = c.data.policies.length;
    return <Page title={`Policy #${i}`} crumbs={crumbs(`#${i}`)} back={back}><Empty title={`Policy #${i} does not exist`} detail={`${n} polic${n === 1 ? 'y is' : 'ies are'} configured.`} action={<Link to={keepRange('/access/policies', search)} className="text-accent">All policies →</Link>} /></Page>;
  }

  const config = c.data;
  const base = config.policies.find((x) => x.isCatchAll) ?? null;
  const groups = config.policies.filter((x) => !x.isCatchAll);
  const order = groups.findIndex((x) => x.index === p.index);
  const people = users.data?.users.filter((u) => u.policyIndex === i).length;
  const running = meta.data?.gatewayVersion ?? null;

  const chips = (
    <>
      <Badge sev="info">{people != null ? `${people} ${people === 1 ? 'person' : 'people'}` : users.error ? 'people unavailable' : '… people'}</Badge>
      <span title="Match rule"><Badge sev="off" mono>{p.isCatchAll ? 'match: {}' : matchRule(p)}</Badge></span>
      <Badge sev="off">{p.isCatchAll ? 'last in order' : `checked ${order + 1} of ${groups.length}`}</Badge>
    </>
  );
  const key = policyKey(p);
  const existing = drafts.data?.drafts.find((x) => x.focus === key && (x.origin === 'edit' || x.origin === 'restore'));
  const label = policyTitle(p);
  const actions = (
    <>
      {start.err && <span role="alert" className="text-xs text-bad">{start.err}</span>}
      <button type="button" onClick={() => download(`policy-${p.index}.yaml`, policyYaml(p))} className={BTN}>
        <Download size={13} aria-hidden /> Export YAML
      </button>
      {editable && (
        // A real menu button (keyboard, Escape, outside click), not a bare <details>.
        <Menu icon label="More actions" align="right" triggerClassName={BTN} items={[
          { id: 'dup', label: 'Duplicate', hint: 'Copies the settings, not the match rule', onSelect: () => { void start.run('dup', () => startDuplicate(key), 'basics'); } },
          ...(!p.isCatchAll ? [{ separator: true as const, id: 'sep' }, { id: 'del', label: 'Delete…', danger: true, onSelect: () => { void start.run('del', () => startDelete(key, label), 'delete'); } }] : []),
        ]} />
      )}
      {editable && (existing
        ? <Link to={keepRange(draftHref(existing.id), search)} className={PRIMARY}><Pencil size={13} aria-hidden /> Continue draft</Link>
        : <button type="button" className={PRIMARY} disabled={!!start.busy} onClick={() => start.run('edit', () => startEdit(key, label), section === 'overview' ? 'access' : section)}><Pencil size={13} aria-hidden /> Edit policy</button>)}
    </>
  );
  return (
    <Page title={policyTitle(p)} crumbs={crumbs(policyTitle(p))} back={back} chips={chips} actions={actions} lede="">
      <div role="tablist" aria-label="Policy views" className="flex gap-5 border-b border-line">
        {TABS.map(([t, label]) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => go(t === 'settings' ? 'settings' : t)}
            className={cn('-mb-px border-b-2 pb-2 text-sm', tab === t ? 'border-accent font-semibold text-fg' : 'border-transparent text-fg-2 hover:text-fg')}>
            {label}{t === 'status' && status.data && <span className="ml-1.5 text-xs text-fg-3 tabular-nums">{status.data.totals.people}</span>}
          </button>
        ))}
      </div>
      {tab === 'settings' && <SettingsTab p={p} base={base} config={config} status={status.data} running={running} section={section} go={go} />}
      {tab === 'status' && <StatusTab q={status} policyIndex={p.index} />}
      {tab === 'clients' && <ClientsTab i={p.index} isBase={p.isCatchAll} />}
      {tab === 'history' && <HistoryTab i={p.index} policyId={editable ? key : null} />}
    </Page>
  );
}
