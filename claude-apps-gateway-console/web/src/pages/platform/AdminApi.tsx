import { Link } from 'react-router-dom';
import { KeySquare, Lock, BookOpenText, Plug } from 'lucide-react';
import { useQuotas } from '@/lib/api';
import { Page } from '@/components/page';
import { Panel, Badge, Empty, Rows, KV, Mono, StateChip, PropagationBadge, EnforcementBadge, Unavailable } from '@/components/ui';

const FALLBACK_HINT = 'See gateway README → Spend caps';
/** Read endpoints the console calls with the READ key; documentation only: nothing on this page writes. */
const ENDPOINTS: Array<{ path: string; purpose: string; page: { to: string; label: string } }> = [
  { path: 'GET /v1/organizations/spend_limits', purpose: 'Caps by scope (organization, group, user)', page: { to: '/spend/limits', label: 'Spend limits' } },
  { path: 'GET /v1/organizations/spend_limits/audit', purpose: 'Audit trail of cap changes (actor, action, before/after)', page: { to: '/spend/limits', label: 'Spend limits · Audit trail' } },
  { path: 'GET /v1/organizations/spend_limits/effective', purpose: 'Spend to date per user vs the effective cap, per period', page: { to: '/spend/limits?period=monthly', label: 'Spend limits · Spend to date' } },
];
const Keys = ({ ids }: { ids: string[] }) => ids.length ? <div className="flex flex-wrap gap-1">{ids.map((k) => <Badge key={k} sev="off" mono>{k}</Badge>)}</div> : <span className="text-fg-3 text-xs">none</span>;

/** Admin API: the gateway's admin: block and the read endpoints the console depends on. */
export function AdminApi() {
  const q = useQuotas();
  const d = q.data;
  const retention = JSON.stringify(d?.retention ?? {});
  return (
    <Page>
      <div className="grid gap-4 xl:grid-cols-2 items-start">
        <Panel icon={KeySquare} title="Configuration" subtitle="The admin: block as loaded by the gateway. Read-only here: change gateway.yaml and redeploy the gateway." source="gateway.yaml admin:" queries={d?.queries} right={<><EnforcementBadge e={d?.enabled ? 'server' : 'off'} /><PropagationBadge p="redeploy" /></>}>
          {q.error ? <Empty title="Admin API configuration unavailable" /> : !d ? <Rows n={6} /> : (
            <KV rows={[
              ['Enabled', <StateChip state={d.enabled ? 'enforced' : false} offLabel="Disabled" />],
              ['Group limit mode', <span className="inline-flex items-center gap-2"><span>{d.groupLimitMode}</span><span className="text-xs text-fg-3">{d.groupLimitMode === 'max' ? 'most permissive group cap wins' : 'most restrictive group cap wins'}</span></span>],
              ['Fail closed', <StateChip state={d.failClosed} />],
              ['Blocked message', d.blockedMessage ? <span className="text-sm">{d.blockedMessage}</span> : null],
              ['Retention', retention === '{}' ? <span className="text-fg-3">defaults</span> : <Mono>{retention}</Mono>],
              ['Pricing', d.pricing ? <Mono>{JSON.stringify(d.pricing)}</Mono> : <span className="text-fg-3">list price</span>],
              ['Admin groups', d.adminGroups.length ? <div className="flex flex-wrap gap-1">{d.adminGroups.map((g) => <Badge key={g} sev="info">{g}</Badge>)}</div> : <span className="text-fg-3">none</span>],
              ['Read keys', <Keys ids={d.keyIds.read} />],
              ['Write keys', <Keys ids={d.keyIds.write} />],
            ]} />
          )}
        </Panel>
        <Panel icon={BookOpenText} title="Read endpoints the Admin Center uses" subtitle="Called with the READ key; each maps to a page" source="gateway admin API">
          <div className="rounded-ctl border border-line">
            <table className="tbl">
              <thead><tr><th scope="col">Endpoint</th><th scope="col">Returns</th><th scope="col">Shown on</th></tr></thead>
              <tbody>{ENDPOINTS.map((e) => <tr key={e.path}><td><Mono copy className="break-all">{e.path}</Mono></td><td className="text-sm text-fg-2">{e.purpose}</td><td><Link to={e.page.to} className="text-sm text-accent">{e.page.label} →</Link></td></tr>)}</tbody>
            </table>
          </div>
          <div className="mt-3 flex items-start gap-2 rounded-ctl border border-line bg-panel-2/40 px-3 py-2 text-sm text-fg-2"><Lock size={12} className="text-fg-3 shrink-0 mt-0.5" aria-hidden /><span>{d?.writable
            ? <>Reads use the READ key. Cap changes made on <Link to="/spend/limits" className="text-accent">Spend limits</Link> and People are sent with the WRITE key (<span className="font-mono">POST</span> / <span className="font-mono">DELETE /v1/organizations/spend_limits</span>) and apply from the next request.</>
            : <>Reads use the READ key. Cap changes aren&apos;t available to you here: they need an admin, with people management turned on for the Admin Center.</>}</span></div>
        </Panel>
      </div>

      <Panel fit icon={Plug} title="Availability" source="gateway admin API · GET /v1/organizations/spend_limits">
        {q.error ? <Empty title="Availability unknown" /> : !d ? <Rows n={2} /> : d.available === false ? (
          <Unavailable title="Admin API unavailable" reason={d.reason} message={d.message} hint={d.hint ?? FALLBACK_HINT} action={<Link to="/spend/limits" className="text-accent">Spend limits →</Link>} />
        ) : (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Badge sev="ok">reachable</Badge>
            <span className="text-fg-2">{d.summary ? `${d.summary.organization + d.summary.groups + d.summary.users} cap${d.summary.organization + d.summary.groups + d.summary.users === 1 ? '' : 's'} defined · org ${d.summary.organization} · groups ${d.summary.groups} · users ${d.summary.users}` : 'caps summary not returned'}</span>
            {d.meter?.unknownRateModels.length ? <span className="text-warn text-sm">meter uses the default tier for {d.meter.unknownRateModels.join(', ')}</span> : null}
            <Link to="/spend/limits" className="ml-auto text-accent text-sm">Spend limits →</Link>
          </div>
        )}
        {d && d.available !== false && d.limits && d.limits.length === 0 && <div className="mt-2"><Empty title="No caps set — every user is unlimited" detail={d.writable ? 'Set one from Spend limits.' : 'An admin can set one from Spend limits.'} /></div>}
      </Panel>
    </Page>
  );
}
