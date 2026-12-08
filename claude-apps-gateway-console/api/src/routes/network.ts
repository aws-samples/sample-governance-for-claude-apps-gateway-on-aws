// Network overview: every hop from the internet to Bedrock, with the control it applies and what it did in the
// selected range, plus how the gateway tasks reach AWS. Read-only.
//
//   GET /network/overview?range|from|to
//
// Sources: the WAF request log (edge outcomes, countries, who matched which rule), the WAF web ACL (rule modes),
// the gateway audit log (refused before sign-in, model requests), ECS/EC2/RDS (subnets, endpoints, security
// groups) and the posture already shown on Security (ALB, allowlist, TLS).
//
// "Your clients" for a WAF rule = matches from an IP that also sent a signed-in request in the range, or whose
// user agent is one of our own clients. That's what makes a count-mode rule unsafe to enforce as-is.
import { DescribeSecurityGroupsCommand, DescribeSubnetsCommand, DescribeVpcEndpointsCommand } from '@aws-sdk/client-ec2';
import { DescribeServicesCommand } from '@aws-sdk/client-ecs';
import { DescribeLoadBalancersCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { DescribeDBInstancesCommand } from '@aws-sdk/client-rds';
import { GetWebACLCommand, ListWebACLsCommand, type Rule as WafRule } from '@aws-sdk/client-wafv2';
import { getCtx } from '../core/ctx.js';
import { cached, TTL } from '../core/cache.js';
import { ok, parseRange, route, type Route } from '../core/http.js';
import { insights, AUDIT_FIELDS } from '../core/logs.js';
import { posture } from './security.js';
import { loadConfig } from '../core/config.js';
import { stackOutputs } from './config.js';
import { edgeEvents, RULE_LABEL, type EdgeEvent } from './edge.js';

const safe = async <T>(f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch { return null; } };

/** What each of our rules stops, in plain words (falls back to the statement type for rules we didn't write). */
const STOPS: Record<string, string> = {
  AwsIpReputation: 'Known-bad IPs (AWS managed list)', AwsKnownBadInputs: 'Exploit payloads such as Log4j (AWS managed)',
  AwsAnonymousIp: 'VPNs, Tor and proxies (AWS managed; cloud hosting ranges are only counted)', UnknownPath: "Paths the gateway doesn't serve",
  AdminApiAllowlist: 'Admin API (/v1/organizations) from anywhere but the Admin Center',
  UnauthenticatedPerIp: 'Floods without a token', UnauthenticatedPerIpStrict: 'Tighter flood limit without a token',
};

export type RuleMode = 'block' | 'count' | 'other';
function ruleFacts(r: WafRule) {
  const mode: RuleMode = r.Action?.Block || r.OverrideAction?.None ? 'block' : r.Action?.Count || r.OverrideAction?.Count ? 'count' : 'other';
  const st = r.Statement ?? {};
  const rate = st.RateBasedStatement ? `${st.RateBasedStatement.Limit} per ${Math.round((st.RateBasedStatement.EvaluationWindowSec ?? 300) / 60)} min per IP` : null;
  const managed = st.ManagedRuleGroupStatement ? `${st.ManagedRuleGroupStatement.VendorName}:${st.ManagedRuleGroupStatement.Name}` : null;
  const kind = rate ? 'rate' : managed ? 'managed' : st.GeoMatchStatement ? 'geo' : 'custom';
  const stops = STOPS[r.Name ?? ''] ?? (rate ? `More than ${rate}` : managed ?? (st.GeoMatchStatement ? `Requests from ${st.GeoMatchStatement.CountryCodes?.join(', ')}` : 'Custom rule'));
  return { name: r.Name ?? '?', priority: r.Priority ?? 0, mode, kind, rate, managed, stops: rate && STOPS[r.Name ?? ''] ? `${STOPS[r.Name ?? '']} (${rate})` : stops, geo: !!st.GeoMatchStatement };
}

async function webAcl(name: string) {
  const { aws } = getCtx();
  return cached(`waf:acl:${name}`, TTL.medium, async () => {
    // Every page: an account with more than 100 regional web ACLs must not read as "no WAF".
    let s: { Name?: string; Id?: string } | undefined; let marker: string | undefined;
    do {
      const list = await aws.waf.send(new ListWebACLsCommand({ Scope: 'REGIONAL', Limit: 100, NextMarker: marker }));
      s = list.WebACLs?.find((w) => w.Name === name); marker = list.NextMarker;
    } while (!s && marker);
    if (!s) return null;
    const r = await aws.waf.send(new GetWebACLCommand({ Scope: 'REGIONAL', Name: s.Name!, Id: s.Id! }));
    return r.WebACL ?? null;
  });
}

const count = <T>(xs: T[], key: (x: T) => string | null | undefined, top = 10) => {
  const m = new Map<string, number>();
  for (const x of xs) { const k = key(x) ?? '—'; m.set(k, (m.get(k) ?? 0) + 1); }
  return [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([v, n]) => ({ v, n }));
};

/** Edge outcomes per rule, and who matched them. Exported for tests. */
export function edgeSummary(events: EdgeEvent[], ruleNames: string[]) {
  const ownIps = new Set(events.filter((e) => e.signedIn || e.apiKey || e.tool.kind === 'ours').map((e) => e.ip));
  const own = (e: EdgeEvent) => e.tool.kind === 'ours' || ownIps.has(e.ip);
  const rules = Object.fromEntries(ruleNames.map((n) => {
    const hit = events.filter((e) => e.rule === n || e.counted.includes(n));
    const mine = hit.filter(own);
    return [n, { matched: hit.length, ips: new Set(hit.map((e) => e.ip)).size, ownMatches: mine.length, ownPaths: count(mine, (e) => `${e.method} ${e.path}`, 5), ownTools: count(mine, (e) => e.ua ?? e.tool.name, 3) }];
  }));
  const blocked = events.filter((e) => e.action !== 'ALLOW' && e.action !== 'COUNT');
  const wouldBlock = events.filter((e) => e.action === 'COUNT');
  return {
    requests: events.length, ips: new Set(events.map((e) => e.ip)).size,
    countries: count(events, (e) => e.country, 8), countryCount: new Set(events.map((e) => e.country ?? '—')).size,
    blocked: blocked.length, wouldBlock: wouldBlock.length, wouldBlockOwn: wouldBlock.filter(own).length,
    topIps: count(events, (e) => e.ip, 8).map(({ v, n }) => {
      const es = events.filter((e) => e.ip === v);
      return { ip: v, n, country: es[0]?.country ?? null, tool: count(es, (e) => e.tool.name, 1)[0]?.v ?? null, ours: es.some(own), blocked: es.filter((e) => e.action !== 'ALLOW' && e.action !== 'COUNT').length };
    }),
    rules,
  };
}

export const networkRoutes: Route[] = [
  route('GET', '/network/overview', async (req) => {
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const [pos, outputs, aclRead, edge, gw, lat, svc, lbs, cfg] = await Promise.all([
      cached('posture:' + (req.viewerIp ?? ''), TTL.short, () => posture(req.viewerIp)),
      stackOutputs(),
      // null acl = no web ACL; an error = it couldn't be read, which the page must not show as "No WAF".
      webAcl(`${s.gatewayName}-waf`).then((acl) => ({ acl, error: null as string | null }), (e) => ({ acl: null, error: (e as Error).message || (e as Error).name })),
      safe(() => edgeEvents(from, to).then((e) => (e.noWaf ? null : e))), // no WAF: no edge figures, not zeros
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | stats sum(evt="auth.denied" or evt="access.denied") as refused, sum(evt="auth.denied" and reason="missing_token") as missing, sum(evt="inference" and path="/v1/messages") as model, sum(evt="inference" and path="/v1/messages" and status<400) as answered, sum(evt="inference" and path="/v1/messages" and status>=400 and status<500) as rejected, sum(evt="inference" and path="/v1/messages" and status=400) as notAllowed, sum(evt="inference" and path="/v1/messages" and status>=500) as upstreamErr, sum(evt="spend.blocked") as overCap, count_distinct(sub) as people`, from, to).catch(() => []),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt="inference" and path="/v1/messages" and status<400 and ms>0 | stats pct(ms,50) as p50, pct(ms,95) as p95, count_distinct(model) as models`, from, to).catch(() => []),
      cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] }))),
      cached('elb:lb', TTL.medium, () => aws.elb.send(new DescribeLoadBalancersCommand({}))),
      loadConfig(aws, s),
    ]);
    const net = pos.network;
    const lb = lbs.LoadBalancers?.find((l) => l.DNSName === outputs.AlbDnsName);
    const vpcId = lb?.VpcId ?? net.vpc?.id;
    const sv = svc.services?.[0];
    const awsvpc = sv?.networkConfiguration?.awsvpcConfiguration;
    const [subnets, endpoints, taskSgs, dbs] = await Promise.all([
      vpcId ? safe(() => cached(`ec2:subnets:${vpcId}`, TTL.long, () => aws.ec2.send(new DescribeSubnetsCommand({ Filters: [{ Name: 'vpc-id', Values: [vpcId] }] })))) : null,
      vpcId ? safe(() => cached(`ec2:vpce:${vpcId}`, TTL.long, () => aws.ec2.send(new DescribeVpcEndpointsCommand({ Filters: [{ Name: 'vpc-id', Values: [vpcId] }] })))) : null,
      awsvpc?.securityGroups?.length ? safe(() => aws.ec2.send(new DescribeSecurityGroupsCommand({ GroupIds: awsvpc.securityGroups }))) : null,
      safe(() => cached('rds:instances', TTL.long, () => aws.rds.send(new DescribeDBInstancesCommand({})))),
    ]);

    const acl = aclRead.acl;
    // Edge: rule modes from the ACL, outcomes from the log.
    const rules = (acl?.Rules ?? []).map(ruleFacts).sort((a, b) => a.priority - b.priority);
    const summary = edge ? edgeSummary(edge.events, rules.map((r) => r.name)) : null;
    const waf = acl ? {
      name: acl.Name, defaultAction: acl.DefaultAction?.Block ? 'block' : 'allow',
      rules: rules.map((r) => ({ ...r, label: RULE_LABEL[r.name] ?? r.name, ...(summary?.rules[r.name] ?? { matched: null, ips: null, ownMatches: null, ownPaths: [], ownTools: [] }) })),
    } : null;

    // Inside the VPC: what each subnet holds.
    const lbSubnets = new Set((lb?.AvailabilityZones ?? []).map((z) => z.SubnetId));
    const taskSubnets = new Set(awsvpc?.subnets ?? []);
    const db = dbs?.DBInstances?.find((d) => d.DBSubnetGroup?.VpcId === vpcId);
    const dbSubnets = new Set((db?.DBSubnetGroup?.Subnets ?? []).map((x) => x.SubnetIdentifier ?? ''));
    const subnetRows = (subnets?.Subnets ?? []).map((x) => {
      const tag = x.Tags?.find((t) => t.Key === 'aws-cdk:subnet-type')?.Value;
      const holds = [lbSubnets.has(x.SubnetId) && 'Load balancer', taskSubnets.has(x.SubnetId ?? '') && 'Gateway tasks', dbSubnets.has(x.SubnetId ?? '') && 'Database'].filter(Boolean) as string[];
      return { id: x.SubnetId, cidr: x.CidrBlock, az: x.AvailabilityZone, tier: tag ?? (x.MapPublicIpOnLaunch ? 'Public' : 'Private'), holds };
    }).sort((a, b) => String(a.cidr).localeCompare(String(b.cidr), undefined, { numeric: true }));
    const endpointRows = (endpoints?.VpcEndpoints ?? []).map((e) => ({ service: String(e.ServiceName).replace(/^com\.amazonaws\.[a-z0-9-]+\./, ''), type: e.VpcEndpointType, state: e.State }));
    const hasEp = (svcName: string) => endpointRows.some((e) => e.service === svcName && String(e.state).toLowerCase() === 'available');
    const publicIp = awsvpc?.assignPublicIp === 'ENABLED';
    const nat = net.natGateways ?? 0;
    const via = (svcName: string) => (hasEp(svcName) ? 'endpoint' : nat > 0 ? 'nat' : publicIp ? 'internet' : 'none');
    // What the gateway calls, and how each call leaves the VPC. Taken from this deployment's own config: the model
    // upstream(s) and the sign-in provider differ per customer (Bedrock or Claude Platform on AWS; Cognito, Okta, Entra…).
    const host = (u: unknown) => { try { return new URL(String(u)).host; } catch { return null; } };
    const issuerHost = host(cfg.oidc.issuer);
    const cognito = !!issuerHost && /cognito-idp\./.test(issuerHost);
    const upstreams = cfg.upstreams.map((u) => {
      const provider = String(u.provider ?? '');
      return provider === 'bedrock'
        ? { service: 'bedrock-runtime', label: 'Bedrock', detail: 'model calls', provider, region: (u.region as string) ?? null, via: via('bedrock-runtime') }
        : { service: provider || 'upstream', label: provider === 'anthropicAws' ? 'Claude Platform on AWS' : provider || 'Model upstream', detail: 'model calls', provider, region: (u.region as string) ?? null, via: nat > 0 ? 'nat' as const : publicIp ? 'internet' as const : 'none' as const };
    });
    const egress = [
      ...upstreams.map(({ service, label, detail, via: v }) => ({ service, label: `${label} (${detail})`, via: v })),
      { service: cognito ? 'cognito-idp' : (issuerHost ?? 'idp'), label: `${cognito ? 'Cognito' : issuerHost ?? 'Identity provider'} (sign-in)`, via: cognito ? via('cognito-idp') : nat > 0 ? 'nat' as const : publicIp ? 'internet' as const : 'none' as const },
      { service: 'secretsmanager', label: 'Secrets Manager', via: via('secretsmanager') },
      { service: 'logs', label: 'CloudWatch Logs', via: via('logs') },
      { service: 'monitoring', label: 'CloudWatch metrics', via: via('monitoring') },
      { service: 'ecr.dkr', label: 'ECR (image pulls)', via: via('ecr.dkr') },
      { service: 's3', label: 'S3', via: via('s3') },
    ];
    const taskIngress = (taskSgs?.SecurityGroups ?? []).flatMap((g) => (g.IpPermissions ?? []).map((p) => ({
      port: p.FromPort === p.ToPort ? String(p.FromPort ?? 'all') : `${p.FromPort}-${p.ToPort}`,
      from: [...(p.IpRanges ?? []).map((r) => r.CidrIp!), ...(p.UserIdGroupPairs ?? []).map((u) => (lb?.SecurityGroups?.includes(u.GroupId!) ? 'load balancer' : u.GroupId!))],
    })));

    // No findings or warnings here: this endpoint is read on page load only, so it can't say a problem is still
    // there, or when it started or stopped. Config facts are shown as facts (stage sheets); checks need a scheduled
    // checker first.
    const k = gw[0] ?? {};
    const counting = waf?.rules.filter((r) => r.mode === 'count') ?? [];

    return ok({
      range: { from: from.toISOString(), to: to.toISOString() },
      path: {
        internet: summary ? { requests: summary.requests, ips: summary.ips, countries: summary.countryCount, top: summary.countries[0] ?? null } : null,
        waf: summary && waf ? { blocked: summary.blocked, wouldBlock: summary.wouldBlock, wouldBlockOwn: summary.wouldBlockOwn, counting: counting.length } : null,
        alb: net.alb ? { scheme: net.alb.scheme, ingress: net.alb.ingress443, listeners: net.alb.listeners, targets: net.targets ?? [], healthy: (net.targets ?? []).filter((t) => t.state === 'healthy').length } : null,
        gateway: {
          refusedBeforeSignIn: k.refused != null ? +k.refused : null, missingToken: k.missing != null ? +k.missing : null,
          invalidToken: k.refused != null ? +k.refused - +(k.missing ?? 0) : null,
          answered: k.answered != null ? +k.answered : null, rejectedAfterSignIn: k.rejected != null ? +k.rejected : null,
          notAllowed: k.notAllowed != null ? +k.notAllowed : null, overCap: k.overCap != null ? +k.overCap : null,
          people: k.people != null ? +k.people : null, allow: net.gatewayAllowCidrs, drift: net.drift.length,
        },
        tasks: { running: sv?.runningCount ?? 0, desired: sv?.desiredCount ?? 0, modelRequests: k.model != null ? +k.model : null, publicIp, subnets: [...taskSubnets].length },
        upstream: { errors: k.upstreamErr != null ? +k.upstreamErr : null, p50: lat[0]?.p50 ? +lat[0].p50 : null, p95: lat[0]?.p95 ? +lat[0].p95 : null, models: lat[0]?.models ? +lat[0].models : null },
        edge: summary ? { tokenShare: summary.requests ? edge!.events.filter((e) => e.signedIn || e.apiKey).length / summary.requests : null } : null,
      },
      egress, endpoints: endpointRows, nat, subnets: subnetRows, taskIngress,
      upstream: upstreams[0] ? { label: upstreams[0].label, provider: upstreams[0].provider, region: upstreams[0].region, via: upstreams[0].via, count: upstreams.length } : null,
      signIn: { host: issuerHost, provider: cognito ? 'Cognito' : issuerHost },
      waf, wafError: aclRead.error, edge: summary ? { countries: summary.countries, topIps: summary.topIps, truncated: !!edge?.truncated, source: s.wafLogGroup } : null,
      alb: net.alb, allowlist: { allow: net.gatewayAllowCidrs, deny: net.gatewayDenyCidrs, trustedProxies: net.trustedProxies, drift: net.drift, viewerIp: net.viewerIp, viewerAllowed: net.viewerAllowed },
      tls: pos.tls, vpc: net.vpc, blockPublicAccess: net.blockPublicAccess,
    });
  }),
];
