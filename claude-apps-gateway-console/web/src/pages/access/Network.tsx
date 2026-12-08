// Network: who reaches the gateway, what stops them,
// and how the gateway reaches AWS. The request path as a still topology with a
// timeline that picks the window; then Insights (charts and lists). Reference facts (TLS, allowlist, subnets, VPC
// endpoints, every WAF rule) open in a side sheet from the node they belong to. Nothing animates.
import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { binText, useNetwork, useNetworkInsights, useNetworkTimeline, type Focus, type NetworkResp, type Via, type WafRuleRow } from '@/lib/network';
import { Panel, Badge, Rows, Empty, KV, Mono, Unavailable, Sheet } from '@/components/ui';
import { Page } from '@/components/page';
import { RequestMap, type Stage } from '@/components/network/RequestMap';
import { Timeline } from '@/components/network/Timeline';
import { NetworkInsights } from '@/components/network/Insights';
import { useRange } from '@/lib/range';
import { keepRange } from '@/shell/nav';
import { fmtDateTime, fmtInt } from '@/lib/format';

const n = (v: number | null | undefined) => (v == null ? '—' : fmtInt(v));
// Config facts are shown neutrally (no ok / warning colours): nothing re-checks them between page loads. Colour is kept
// for what AWS itself monitors (target health, endpoint state) and for the rule action labels.
const VIA: Record<Via, string> = { endpoint: 'VPC endpoint', nat: 'NAT gateway', internet: 'internet via public IP', none: 'no route' };

function RuleMode({ r }: { r: WafRuleRow }) {
  return r.mode === 'block' ? <Badge sev="bad">Block</Badge> : r.mode === 'count' ? <Badge sev="warn">Count</Badge> : <Badge sev="off">Other</Badge>;
}
/* ---------- stage detail sheets (the reference facts) ---------- */
function StageSheet({ stage, d, onClose, edgeLogs }: { stage: Stage | null; d: NetworkResp; onClose: () => void; edgeLogs: (x?: string) => string }) {
  const tls = d.tls;
  const daysChip = tls && !tls.error && tls.daysLeft != null ? <span className="text-fg-3">({tls.daysLeft} days)</span> : null;
  const cidrs = (xs: string[]) => <div className="flex flex-wrap gap-1">{xs.map((c) => <Badge key={c} sev="off" mono>{c}</Badge>)}</div>;
  const title: Record<Stage, string> = { internet: `${d.path.alb?.scheme === 'internal' ? 'Your network' : 'Internet'} · who reaches you`, waf: 'WAF · edge protection', alb: 'Load balancer & TLS', gateway: 'Gateway · allowlist and tasks', upstream: `${d.upstream?.label ?? 'Upstream'} · how the gateway reaches AWS` };
  return (
    <Sheet open={!!stage} onClose={onClose} title={stage ? title[stage] : ''} width={680}>
      {stage === 'internet' && d.edge && (
        <div className="space-y-5">
          <table className="tbl dense"><thead><tr><th scope="col">Country</th><th scope="col" className="text-right">Requests</th></tr></thead>
            <tbody>{d.edge.countries.map((c) => <tr key={c.v}><td><Link to={edgeLogs(`&country=${encodeURIComponent(c.v)}`)} className="hover:text-accent">{c.v}</Link></td><td className="text-right tabular-nums">{fmtInt(c.n)}</td></tr>)}</tbody></table>
          <table className="tbl dense"><thead><tr><th scope="col">Source IP</th><th scope="col">Tool</th><th scope="col" className="text-right">Requests</th></tr></thead>
            <tbody>{d.edge.topIps.map((r) => <tr key={r.ip}><td><Link to={edgeLogs(`&ip=${encodeURIComponent(r.ip)}`)} className="font-mono text-xs hover:text-accent">{r.ip}</Link> <span className="text-xs text-fg-3">{r.country}</span></td><td className="text-fg-2">{r.ours && <Badge sev="info" className="mr-1">yours</Badge>}{r.blocked > 0 && <Badge sev="bad" className="mr-1">{r.blocked} blocked</Badge>}{r.tool ?? '—'}</td><td className="text-right tabular-nums">{fmtInt(r.n)}</td></tr>)}</tbody></table>
          <p className="text-xs text-fg-3">From {d.edge.source}{d.edge.truncated ? ', newest 5,000 requests' : ''}. Who owns an IP: <Link to={edgeLogs()} className="text-accent">open it in Edge requests</Link>.</p>
        </div>
      )}
      {stage === 'waf' && (d.waf ? (
        <div className="space-y-3">
          <p className="text-sm text-fg-2">{d.waf.name} · default action {d.waf.defaultAction} · rules in evaluation order.</p>
          <table className="tbl table-fixed"><colgroup><col className="w-8" /><col /><col className="w-20" /><col className="w-20" /><col className="w-44" /></colgroup>
            <thead><tr><th scope="col">#</th><th scope="col">Rule · what it stops</th><th scope="col">Mode</th><th scope="col" className="text-right">Matched</th><th scope="col">Your clients</th></tr></thead>
            <tbody>{d.waf.rules.map((r) => (
              <tr key={r.name}><td className="text-fg-3 tabular-nums">{r.priority}</td>
                <td className="min-w-0"><Link to={edgeLogs(`&rule=${encodeURIComponent(r.name)}`)} className="block truncate font-mono text-xs hover:text-accent">{r.name}</Link><span className="block text-xs text-fg-3">{r.stops}</span></td>
                <td><RuleMode r={r} /></td><td className="text-right tabular-nums">{n(r.matched)}</td>
                <td className="text-sm">{r.ownMatches ? <span className="text-fg-2">{r.ownMatches}× {r.ownPaths.map((x) => x.v).join(', ')}</span> : <span className="text-fg-3">none</span>}</td></tr>
            ))}</tbody></table>
          <p className="text-xs text-fg-3">&quot;Your clients&quot; = matches from an IP that also sent a signed-in request in this range, or from our own clients&apos; user agents. Changing a rule&apos;s mode is a gateway stack deploy (-c wafEnforce=true).</p>
        </div>
      ) : d.wafError ? <Empty title="The WAF web ACL couldn't be read" detail={d.wafError} /> : <Empty title="No WAF web ACL found" />)}
      {stage === 'alb' && (d.alb ? <KV rows={[
        ['Scheme', <span className="flex flex-wrap items-center gap-1"><Badge sev="off">{d.alb.scheme}</Badge><Badge sev="off">{d.alb.ipType}</Badge><span className="text-fg-3">{d.alb.state}</span></span>],
        ['Listener', d.alb.listeners.map((l) => `${l.protocol} ${l.port}${l.mutualTls && l.mutualTls !== 'off' ? ' (mutual TLS, admin API)' : ''}`).join(', ')],
        ['Ingress', cidrs(d.alb.ingress443)],
        ['Targets', <div className="flex flex-wrap gap-1">{d.path.alb?.targets.map((t) => <Badge key={t.id} sev={t.state === 'healthy' ? 'ok' : 'bad'} mono>{t.id} · {t.state}</Badge>)}</div>],
        ['TLS policy', d.alb.listeners[0]?.sslPolicy ? <Mono>{d.alb.listeners[0].sslPolicy}</Mono> : '—'],
        ['Certificate', tls?.error ? <span className="text-fg-3">unavailable</span> : <span className="inline-flex flex-wrap items-center gap-1.5">{tls?.issuer} · {tls?.status} · expires {tls?.notAfter ? fmtDateTime(tls.notAfter) : '—'}{daysChip}</span>],
        ['Names', tls?.sans?.length ? <div className="space-y-0.5 break-all">{tls.sans.map((x) => <Mono key={x}>{x}</Mono>)}</div> : '—'],
        ['Renewal', tls?.renewalEligibility ? <span>{tls.renewalEligibility.toLowerCase()}</span> : '—'],
      ]} /> : <Empty title="Load balancer not found" />)}
      {stage === 'gateway' && <KV rows={[
        ['Allowed', d.allowlist.allow.length ? cidrs(d.allowlist.allow) : <span>empty (any IP)</span>],
        ['Denied', d.allowlist.deny.length ? cidrs(d.allowlist.deny) : <span className="text-fg-3">none</span>],
        ['Vs load balancer', d.allowlist.drift.length ? <span>differs: <Mono>{d.allowlist.drift.join(', ')}</Mono></span> : <span className="text-fg-2">same CIDRs as load balancer ingress</span>],
        ['Your IP', d.allowlist.viewerIp ? <span className="inline-flex items-center gap-1.5"><Mono>{d.allowlist.viewerIp}</Mono>{d.allowlist.viewerAllowed != null && <span className="text-fg-2">{d.allowlist.viewerAllowed ? 'in the allowlist' : 'not in the allowlist'}</span>}</span> : '—'],
        ['Trusted proxies', d.allowlist.trustedProxies.length ? cidrs(d.allowlist.trustedProxies) : '—'],
        ['Tasks', `${d.path.tasks.running}/${d.path.tasks.desired} running · ${d.path.tasks.publicIp ? 'public' : 'private'} IPs`],
        ['Task inbound', d.taskIngress.length ? d.taskIngress.map((r) => `port ${r.port} from ${r.from.join(', ')}`).join('; ') : 'none'],
      ]} />}
      {stage === 'upstream' && (
        <div className="space-y-5">
          <table className="tbl dense"><thead><tr><th scope="col">Service the gateway calls</th><th scope="col">Leaves the VPC by</th></tr></thead>
            <tbody>{d.egress.map((e) => <tr key={e.service}><td>{e.label}</td><td className="text-fg-2">{VIA[e.via]}</td></tr>)}</tbody></table>
          <div>
            <p className="mb-1.5 text-sm font-medium text-fg">Inside the VPC <span className="font-normal text-fg-3">{d.vpc ? `${d.vpc.id} · ${d.vpc.cidr}` : ''}</span></p>
            <table className="tbl dense"><thead><tr><th scope="col">Subnet</th><th scope="col">Tier</th><th scope="col">Holds</th></tr></thead>
              <tbody>{d.subnets.map((s) => <tr key={s.id}><td><span className="font-mono text-xs" title={s.id}>{s.cidr}</span> <span className="text-xs text-fg-3">{s.az}</span></td><td className="text-fg-2">{s.tier}</td><td className="text-fg-2">{s.holds.join(', ') || '—'}</td></tr>)}</tbody></table>
          </div>
          <KV rows={[
            ['NAT gateways', String(d.nat)],
            ['VPC endpoints', d.endpoints.length ? <div className="flex flex-wrap gap-1">{d.endpoints.map((e) => <Badge key={e.service} sev={String(e.state).toLowerCase() === 'available' ? 'ok' : 'warn'} mono>{e.service}</Badge>)}</div> : 'none'],
            ['Block Public Access', d.blockPublicAccess ? <span className="flex flex-wrap gap-1"><Badge sev="info" mono>{d.blockPublicAccess.mode}</Badge><span className="text-fg-2">{d.blockPublicAccess.exclusionForVpc ? 'VPC excluded' : 'no exclusion for this VPC'}</span></span> : '—'],
          ]} />
        </div>
      )}
    </Sheet>
  );
}

export function Network() {
  const { range } = useRange();
  const { search } = useLocation();
  const [stage, setStage] = useState<Stage | null>(null);
  // A bin picked on the timeline narrows the map and the insights to it; the timeline itself keeps the whole range.
  const [focus, setFocus] = useState<Focus | null>(null);
  const q = useNetwork(focus);
  const tl = useNetworkTimeline();
  const ins = useNetworkInsights(focus);
  const d = q.data;
  const edgeLogs = (extra = '') => keepRange(`/activity/logs?source=edge${extra}`, search);
  const status = (q.error as { status?: number } | null)?.status;
  const focusLabel = focus ? binText(focus.from, Date.parse(focus.to) - Date.parse(focus.from)) : `Last ${range}`;

  if (q.error) return <Page><Unavailable title="Network facts unavailable" reason={status ? `HTTP ${status}` : undefined} message="The Admin Center couldn't read the load balancer, WAF or VPC." hint="Each section fills in once AWS access is restored." /></Page>;
  if (!d) return <Page><Rows n={10} /></Page>;

  return (
    <Page>
      <Panel title="Request path" subtitle={focus ? `Showing ${focusLabel}` : 'Click a bar to look at just that time · click a node for its details'} source="Gateway audit log · WAF request log · ELB · ECS · EC2"
        note="Gateway figures come from the gateway audit log for the whole window; Internet and WAF from the WAF request log, which starts when WAF logging was switched on. The two aren't added or subtracted.">
        {tl.data ? <Timeline t={tl.data} focus={focus} onFocus={setFocus} /> : <Rows n={1} />}
        <div className="mt-5"><RequestMap d={d} coverageSince={ins.data?.edgeCoverage.partial ? ins.data.edgeCoverage.since : null} edgeLogged={!ins.data?.edgeCoverage.since || Date.parse(ins.data.edgeCoverage.since) < Date.parse(ins.data.range.to)} onOpen={setStage} /></div>
      </Panel>
      <NetworkInsights q={ins} net={d} focusLabel={focusLabel} />
      <StageSheet stage={stage} d={d} onClose={() => setStage(null)} edgeLogs={edgeLogs} />
    </Page>
  );
}
