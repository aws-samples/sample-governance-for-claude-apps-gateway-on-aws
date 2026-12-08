import { GetMetricDataCommand, DescribeAlarmsCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { DescribeServicesCommand, DescribeTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { DescribeLoadBalancersCommand, DescribeTargetGroupsCommand, DescribeTargetHealthCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { ListFoundationModelsCommand } from '@aws-sdk/client-bedrock';
import { DescribeDBInstancesCommand } from '@aws-sdk/client-rds';
import { ListServiceQuotasCommand } from '@aws-sdk/client-service-quotas';
import { getCtx } from '../core/ctx.js';
import { ok, parseRange, route, q1, type Route } from '../core/http.js';
import { cached, TTL } from '../core/cache.js';
import { insights, AUDIT_FIELDS, opsLines } from '../core/logs.js';
import { loadConfig } from '../core/config.js';
import { stackOutputs } from './config.js';

const INFERENCE = 'evt = "inference" and path = "/v1/messages"';

export function binFor(from: Date, to: Date) {
  const h = (to.getTime() - from.getTime()) / 3600e3;
  return h <= 3 ? '1m' : h <= 24 ? '5m' : h <= 24 * 7 ? '1h' : '6h';
}

async function metric(ns: string, name: string, dims: Record<string, string>, stat: string, from: Date, to: Date, period = 300) {
  const { aws } = getCtx();
  const q: MetricDataQuery = { Id: 'm', MetricStat: { Metric: { Namespace: ns, MetricName: name, Dimensions: Object.entries(dims).map(([Name, Value]) => ({ Name, Value })) }, Period: period, Stat: stat } };
  const r = await aws.cw.send(new GetMetricDataCommand({ MetricDataQueries: [q], StartTime: from, EndTime: to, ScanBy: 'TimestampAscending' }));
  const res = r.MetricDataResults?.[0];
  return (res?.Timestamps ?? []).map((t, i) => ({ t: t.toISOString(), v: res!.Values![i] }));
}

/* ---------- live probes (additive; every AWS/fetch call is wrapped so a failure degrades one probe, never the response) ---------- */
export type ProbeStatus = 'ok' | 'warn' | 'bad' | 'unknown';
export interface Probe { id: 'healthz' | 'readyz' | 'oidc' | 'postgres' | 'adot' | 'upstream'; label: string; status: ProbeStatus; detail: string; ms?: number; uptime24h?: number | null }

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Resolve to `null` instead of throwing. */
const safe = async <T>(fn: () => Promise<T>): Promise<T | null> => { try { return await fn(); } catch { return null; } };

function ecsService() {
  const { aws, s } = getCtx();
  return cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] })));
}

/** ALB target health for the gateway target group (resolved through the stack's AlbDnsName). `null` when the ALB or TG cannot be found. */
async function targetHealth() {
  const { aws } = getCtx();
  const outputs = await stackOutputs();
  const lbs = await cached('elb:lb', TTL.medium, () => aws.elb.send(new DescribeLoadBalancersCommand({})));
  const lb = lbs.LoadBalancers?.find((l) => l.DNSName === outputs.AlbDnsName);
  if (!lb?.LoadBalancerArn) return null;
  const tgs = await cached('elb:tg:' + lb.LoadBalancerArn, TTL.medium, () => aws.elb.send(new DescribeTargetGroupsCommand({ LoadBalancerArn: lb.LoadBalancerArn })));
  const tg = tgs.TargetGroups?.[0];
  if (!tg?.TargetGroupArn) return null;
  const th = await cached('elb:th:' + tg.TargetGroupArn, TTL.short, () => aws.elb.send(new DescribeTargetHealthCommand({ TargetGroupArn: tg.TargetGroupArn })));
  const states = (th.TargetHealthDescriptions ?? []).map((d) => d.TargetHealth?.State ?? 'unknown');
  return { lbDim: lb.LoadBalancerArn.split(':loadbalancer/')[1], tgDim: tg.TargetGroupArn.split(':')[5], healthCheckPath: tg.HealthCheckPath ?? '/healthz', total: states.length, healthy: states.filter((x) => x === 'healthy').length, states };
}

async function probeHealthz(): Promise<Probe> {
  const id = 'healthz' as const, label = 'ALB health check';
  try {
    const th = await targetHealth();
    if (!th) return { id, label, status: 'unknown', detail: 'Load balancer or target group not found', uptime24h: null };
    // Share of 5-minute points over 24 h where no target was unhealthy.
    const to = new Date(), from = new Date(to.getTime() - 86400e3);
    const pts = await safe(() => metric('AWS/ApplicationELB', 'UnHealthyHostCount', { LoadBalancer: th.lbDim, TargetGroup: th.tgDim }, 'Maximum', from, to, 300));
    const uptime24h = pts && pts.length ? pts.filter((p) => (p.v ?? 0) === 0).length / pts.length : null;
    const status: ProbeStatus = th.total === 0 ? 'unknown' : th.healthy === 0 ? 'bad' : th.healthy < th.total ? 'warn' : 'ok';
    return { id, label, status, detail: `${th.healthy}/${th.total} targets healthy · ${th.healthCheckPath}`, uptime24h };
  } catch (e) { return { id, label, status: 'bad', detail: errMsg(e), uptime24h: null }; }
}

async function probeReadyz(): Promise<Probe> {
  const id = 'readyz' as const, label = 'ECS tasks';
  try {
    const sv = (await ecsService()).services?.[0];
    if (!sv) return { id, label, status: 'unknown', detail: 'ECS service not found' };
    const running = sv.runningCount ?? 0, desired = sv.desiredCount ?? 0, rollout = sv.deployments?.[0]?.rolloutState;
    const status: ProbeStatus = running === 0 ? 'bad' : running < desired || (rollout && rollout !== 'COMPLETED') ? 'warn' : 'ok';
    return { id, label, status, detail: `${running}/${desired} tasks running${sv.pendingCount ? ` · ${sv.pendingCount} pending` : ''}${rollout ? ` · rollout ${rollout.toLowerCase().replace('_', ' ')}` : ''}` };
  } catch (e) { return { id, label, status: 'bad', detail: errMsg(e) }; }
}

async function probeOidc(): Promise<Probe> {
  const id = 'oidc' as const, label = 'OIDC issuer';
  try {
    const { aws, s } = getCtx();
    const cfg = await loadConfig(aws, s);
    const issuer = typeof cfg.oidc.issuer === 'string' ? cfg.oidc.issuer.replace(/\/$/, '') : null;
    if (!issuer) return { id, label, status: 'unknown', detail: 'oidc.issuer not set in gateway.yaml' };
    const r = await cached('probe:oidc', 60_000, async () => {
      const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 3000); const t0 = Date.now();
      try {
        const res = await fetch(issuer + '/.well-known/openid-configuration', { signal: ac.signal });
        const body = res.ok ? await res.json().catch(() => null) as { issuer?: string } | null : null;
        return { ok: res.ok && !!body?.issuer, httpStatus: res.status, ms: Date.now() - t0, error: null as string | null };
      } catch (e) { return { ok: false, httpStatus: 0, ms: Date.now() - t0, error: ac.signal.aborted ? 'timed out after 3 s' : errMsg(e) }; }
      finally { clearTimeout(timer); }
    });
    const host = (() => { try { return new URL(issuer).host; } catch { return issuer; } })();
    return r.ok
      ? { id, label, status: 'ok', detail: `${host} · discovery ${r.httpStatus}`, ms: r.ms }
      : { id, label, status: 'bad', detail: `${host} · ${r.error ?? `HTTP ${r.httpStatus}`}`, ms: r.ms };
  } catch (e) { return { id, label, status: 'bad', detail: errMsg(e) }; }
}

async function probePostgres(): Promise<Probe> {
  const id = 'postgres' as const, label = 'Postgres (RDS)';
  try {
    const { aws } = getCtx();
    const outputs = await stackOutputs();
    const rdsId = outputs.RdsEndpoint?.split('.')[0];
    if (!rdsId) return { id, label, status: 'unknown', detail: 'No RdsEndpoint stack output' };
    const r = await cached('rds:inst', TTL.long, () => aws.rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: rdsId })));
    const db = r.DBInstances?.[0];
    if (!db) return { id, label, status: 'unknown', detail: `${rdsId} not found` };
    const st = db.DBInstanceStatus ?? 'unknown';
    const status: ProbeStatus = st === 'available' ? 'ok' : /backing-up|modifying|storage-optimization|maintenance|upgrading|configuring/.test(st) ? 'warn' : 'bad';
    return { id, label, status, detail: `${st} · ${db.DBInstanceClass ?? ''} · ${db.Engine ?? ''} ${db.EngineVersion ?? ''}`.replace(/\s+·\s+$/, '') };
  } catch (e) { return { id, label, status: 'bad', detail: errMsg(e) }; }
}

async function probeAdot(): Promise<Probe> {
  const id = 'adot' as const, label = 'ADOT collector';
  try {
    const { aws } = getCtx();
    const tdArn = (await ecsService()).services?.[0]?.taskDefinition;
    if (!tdArn) return { id, label, status: 'unknown', detail: 'No task definition on the ECS service' };
    const td = await cached('ecs:td:' + tdArn, TTL.long, () => aws.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: tdArn })));
    const c = td.taskDefinition?.containerDefinitions?.find((x) => /adot|otel|collector/i.test(`${x.name ?? ''} ${x.image ?? ''}`));
    if (!c) return { id, label, status: 'unknown', detail: 'No collector sidecar in the task definition' };
    return { id, label, status: 'ok', detail: `${c.name} · ${c.image?.split('/').pop() ?? ''}${c.essential === false ? ' · non-essential' : ''}` };
  } catch (e) { return { id, label, status: 'bad', detail: errMsg(e) }; }
}

async function probeUpstream(): Promise<Probe> {
  const id = 'upstream' as const, label = 'Bedrock (upstream)';
  try {
    const { aws, s } = getCtx();
    const r = await cached('probe:bedrock', 60_000, async () => {
      const t0 = Date.now();
      try { const res = await aws.bedrock.send(new ListFoundationModelsCommand({ byProvider: 'Anthropic' })); return { count: res.modelSummaries?.length ?? 0, ms: Date.now() - t0, error: null as string | null }; }
      catch (e) { return { count: 0, ms: Date.now() - t0, error: errMsg(e) }; }
    });
    if (r.error) return { id, label, status: 'bad', detail: `ListFoundationModels failed · ${r.error}`, ms: r.ms };
    return { id, label, status: r.count > 0 ? 'ok' : 'warn', detail: `${r.count} Anthropic models listed in ${s.region}`, ms: r.ms };
  } catch (e) { return { id, label, status: 'bad', detail: errMsg(e) }; }
}

export interface HealthSummary { healthy: boolean; label: 'Healthy' | 'Degraded' | 'Down'; reasons: string[] }
async function healthSummary(): Promise<HealthSummary> {
  const [svc, th] = await Promise.all([safe(ecsService), safe(targetHealth)]);
  const sv = svc?.services?.[0];
  if (!sv) return { healthy: false, label: 'Degraded', reasons: ['ECS service state unavailable'] };
  const running = sv.runningCount ?? 0, desired = sv.desiredCount ?? 0, rollout = sv.deployments?.[0]?.rolloutState;
  const reasons: string[] = [];
  let label: HealthSummary['label'] = 'Healthy';
  const degrade = () => { if (label === 'Healthy') label = 'Degraded'; };
  if (running === 0) { label = 'Down'; reasons.push('No gateway tasks are running'); }
  else if (running < desired) { degrade(); reasons.push(`${running} of ${desired} tasks running`); }
  if (rollout && rollout !== 'COMPLETED') { degrade(); reasons.push(`Deployment rollout ${rollout.toLowerCase().replace('_', ' ')}`); }
  if (!th) { degrade(); reasons.push('Load-balancer target health unavailable'); }
  else if (th.total > 0 && th.healthy === 0) { label = 'Down'; reasons.push('No healthy load-balancer targets'); }
  else if (th.healthy < th.total) { degrade(); reasons.push(`${th.total - th.healthy} of ${th.total} targets unhealthy`); }
  const healthy = running === desired && (th?.healthy ?? 0) > 0 && label === 'Healthy';
  return { healthy, label, reasons };
}

export const monitoringRoutes: Route[] = [
  // Live requests per minute for the last 40 minutes. `to` is rounded down to 20 s so the Insights cache key is stable.
  route('GET', '/monitoring/rpm', async () => {
    const { aws, s } = getCtx();
    const to = new Date(Math.floor(Date.now() / 20_000) * 20_000);
    const from = new Date(to.getTime() - 40 * 60_000);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${INFERENCE} | stats count() as requests, sum(status>=400) as errors by bin(1m) as t | sort t asc`, from, to, { ttl: 20_000 });
    const minuteOf = (t: string) => Math.floor(new Date(t.includes('T') ? t : t.replace(' ', 'T') + 'Z').getTime() / 60_000) * 60_000;
    const byMinute = new Map<number, { requests: number; errors: number }>();
    for (const r of rows) { const k = minuteOf(r.t); if (!Number.isNaN(k)) byMinute.set(k, { requests: +r.requests || 0, errors: +r.errors || 0 }); }
    const last = Math.floor(to.getTime() / 60_000) * 60_000;
    const minutes = Array.from({ length: 40 }, (_, i) => { const ms = last - (39 - i) * 60_000; const v = byMinute.get(ms); return { t: new Date(ms).toISOString(), requests: v?.requests ?? 0, errors: v?.errors ?? 0 }; });
    return ok({ minutes });
  }),
  route('GET', '/monitoring/probes', async () => ok(await Promise.all([probeHealthz(), probeReadyz(), probeOidc(), probePostgres(), probeAdot(), probeUpstream()]))),
  route('GET', '/monitoring/health-summary', async () => ok(await cached('health-summary', TTL.short, healthSummary))),
  route('GET', '/monitoring/traffic', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query); const bin = binFor(from, to);
    const [byStatus, byModel, byUpstream] = await Promise.all([
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" | stats sum(status < 400) as ok, sum(status >= 400 and status < 429) as c4xx, sum(status = 429) as c429, sum(status >= 500) as c5xx by bin(${bin}) as t | sort t asc`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" | stats count() as n, sum(status>=400) as errors, pct(ms,50) as p50 by model | sort n desc`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" and ispresent(upstream) | stats count() as n, pct(ms,50) as p50 by upstream`, from, to),
    ]);
    return ok({ bin, series: byStatus.map((r) => ({ t: r.t, ok: +r.ok, c4xx: +r.c4xx, c429: +r.c429, c5xx: +r.c5xx })), byModel: byModel.map((r) => ({ model: r.model || '(rejected before routing)', n: +r.n, errors: +r.errors, p50: +r.p50 || null })), byUpstream: byUpstream.map((r) => ({ upstream: r.upstream, n: +r.n, p50: +r.p50 })) });
  }),
  route('GET', '/monitoring/latency', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query); const bin = binFor(from, to);
    const base = `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" and status < 400 and ms > 0`;
    const [rows, overall] = await Promise.all([
      insights(aws, s.logGroup, `${base} | stats pct(ms,50) as p50, pct(ms,95) as p95, pct(ms,99) as p99, count() as n by bin(${bin}) as t | sort t asc`, from, to),
      // whole-range percentiles (one definition shared with /overview's p50), not a median of per-bin medians
      insights(aws, s.logGroup, `${base} | stats pct(ms,50) as p50, pct(ms,95) as p95, pct(ms,99) as p99, count() as n`, from, to),
    ]);
    const o = overall[0];
    return ok({ bin, series: rows.map((r) => ({ t: r.t, p50: +r.p50, p95: +r.p95, p99: +r.p99, n: +r.n })), overall: o && +o.n > 0 ? { p50: +o.p50, p95: +o.p95, p99: +o.p99, n: +o.n } : null });
  }),
  route('GET', '/monitoring/errors-by-status', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query); const bin = binFor(from, to);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${INFERENCE} | stats sum(status<400) as s2xx, sum(status=400) as s400, sum(status=401) as s401, sum(status=403) as s403, sum(status=429) as s429, sum(status>=400 and status<500 and status!=400 and status!=401 and status!=403 and status!=429) as s4xxOther, sum(status>=500) as s5xx by bin(${bin}) as t | sort t asc`, from, to);
    return ok({ bin, series: rows.map((r) => ({ t: r.t, s2xx: +r.s2xx || 0, s400: +r.s400 || 0, s401: +r.s401 || 0, s403: +r.s403 || 0, s429: +r.s429 || 0, s4xxOther: +r.s4xxOther || 0, s5xx: +r.s5xx || 0 })) });
  }),
  route('GET', '/monitoring/upstreams', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query); const bin = binFor(from, to);
    const cfg = await loadConfig(aws, s);
    const first = cfg.upstreams[0];
    const primary = first ? String(first.name ?? first.provider) : null;
    const base = `${AUDIT_FIELDS} | filter ${INFERENCE} and ispresent(upstream)`;
    const [byUp, overTime] = await Promise.all([
      // status split lets failovers (successful requests served off-primary) be derived without a third query
      insights(aws, s.logGroup, `${base} | stats count() as n, sum(status>=500) as errors, sum(status<400) as okN by upstream | sort n desc`, from, to),
      insights(aws, s.logGroup, `${base} | stats count() as n by bin(${bin}) as t, upstream | sort t asc`, from, to),
    ]);
    const total = byUp.reduce((a, r) => a + +r.n, 0);
    const shares = byUp.map((r) => ({ upstream: r.upstream, n: +r.n, share: total ? +r.n / total : 0, errors: +r.errors || 0 }));
    const single = cfg.upstreams.length <= 1;
    const failovers = single ? 0 : byUp.filter((r) => r.upstream !== primary).reduce((a, r) => a + (+r.okN || 0), 0);
    const failoverNote = single ? 'Single upstream configured; failover cannot occur.' : `Failovers = successful model requests served by an upstream other than the primary (${primary}).`;
    const buckets = new Map<string, Record<string, number | string>>();
    for (const r of overTime) { const row = buckets.get(r.t) ?? { t: r.t }; row[r.upstream] = ((row[r.upstream] as number) ?? 0) + +r.n; buckets.set(r.t, row); }
    return ok({ primary, total, shares, failovers, failoverNote, bin, series: [...buckets.values()] });
  }),
  route('GET', '/monitoring/signin', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["device.authorize","device.verify","session.mint","session.refresh","desktop_bootstrap.serve","desktop_bootstrap.denied"] | stats count() as n, sum(result = "rate_limited") as rateLimited by evt`, from, to);
    const m = Object.fromEntries(rows.map((r) => [r.evt, { n: +r.n, rateLimited: +r.rateLimited }]));
    return ok({ steps: ['device.authorize', 'device.verify', 'session.mint', 'desktop_bootstrap.serve'].map((k) => ({ step: k, n: m[k]?.n ?? 0 })), refreshes: m['session.refresh']?.n ?? 0, bootstrapDenied: m['desktop_bootstrap.denied']?.n ?? 0, rateLimited: rows.reduce((a, r) => a + +r.rateLimited, 0) });
  }),
  route('GET', '/monitoring/heatmap', async () => {
    const { aws, s } = getCtx(); const to = new Date(); const from = new Date(to.getTime() - 7 * 86400e3);
    const rows = await insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" | stats count() as n by bin(1h) as t`, from, to, { ttl: TTL.long });
    return ok(rows.map((r) => { const d = new Date(r.t.replace(' ', 'T') + 'Z'); return { dow: d.getUTCDay(), hour: d.getUTCHours(), n: +r.n, t: d.toISOString() }; }));
  }),
  route('GET', '/monitoring/infra', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query); const outputs = await stackOutputs();
    const svc = await cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] })));
    const sv = svc.services?.[0];
    const lbs = await cached('elb:lb', TTL.medium, () => aws.elb.send(new DescribeLoadBalancersCommand({})));
    const lb = lbs.LoadBalancers?.find((l) => l.DNSName === outputs.AlbDnsName);
    const lbDim = lb?.LoadBalancerArn?.split(':loadbalancer/')[1];
    const tgs = lb ? await aws.elb.send(new DescribeTargetGroupsCommand({ LoadBalancerArn: lb.LoadBalancerArn })) : null;
    const tgDim = tgs?.TargetGroups?.[0]?.TargetGroupArn?.split(':')[5];
    const rdsId = outputs.RdsEndpoint?.split('.')[0];
    const period = (to.getTime() - from.getTime()) / 3600e3 <= 6 ? 60 : 300;
    const [ecsCpu, ecsMem, alb5xx, albReq, albLat, albUnhealthy, rdsCpu, rdsConn, rdsStorage, rdsInst] = await Promise.all([
      metric('AWS/ECS', 'CPUUtilization', { ClusterName: s.gatewayName, ServiceName: s.gatewayName }, 'Average', from, to, period),
      metric('AWS/ECS', 'MemoryUtilization', { ClusterName: s.gatewayName, ServiceName: s.gatewayName }, 'Average', from, to, period),
      lbDim ? metric('AWS/ApplicationELB', 'HTTPCode_Target_5XX_Count', { LoadBalancer: lbDim }, 'Sum', from, to, period) : [],
      lbDim ? metric('AWS/ApplicationELB', 'RequestCount', { LoadBalancer: lbDim }, 'Sum', from, to, period) : [],
      lbDim ? metric('AWS/ApplicationELB', 'TargetResponseTime', { LoadBalancer: lbDim }, 'p95', from, to, period) : [],
      lbDim && tgDim ? metric('AWS/ApplicationELB', 'UnHealthyHostCount', { LoadBalancer: lbDim, TargetGroup: tgDim }, 'Maximum', from, to, period) : [],
      rdsId ? metric('AWS/RDS', 'CPUUtilization', { DBInstanceIdentifier: rdsId }, 'Average', from, to, period) : [],
      rdsId ? metric('AWS/RDS', 'DatabaseConnections', { DBInstanceIdentifier: rdsId }, 'Average', from, to, period) : [],
      rdsId ? metric('AWS/RDS', 'FreeStorageSpace', { DBInstanceIdentifier: rdsId }, 'Minimum', from, to, period) : [],
      rdsId ? cached('rds:inst', TTL.long, () => aws.rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: rdsId }))) : null,
    ]);
    const db = rdsInst?.DBInstances?.[0];
    return ok({
      ecs: sv ? { running: sv.runningCount, desired: sv.desiredCount, pending: sv.pendingCount, rollout: sv.deployments?.[0]?.rolloutState, taskDefinition: sv.taskDefinition, events: (sv.events ?? []).slice(0, 10).map((e) => ({ t: e.createdAt?.toISOString(), message: e.message })), cpu: ecsCpu, memory: ecsMem } : null,
      alb: lb ? { scheme: lb.Scheme, state: lb.State?.Code, requests: albReq, target5xx: alb5xx, p95: albLat, unhealthy: albUnhealthy } : null,
      rds: db ? { id: db.DBInstanceIdentifier, class: db.DBInstanceClass, engine: `${db.Engine} ${db.EngineVersion}`, status: db.DBInstanceStatus, multiAz: db.MultiAZ, storageGb: db.AllocatedStorage, backupRetentionDays: db.BackupRetentionPeriod, deletionProtection: db.DeletionProtection, cpu: rdsCpu, connections: rdsConn, freeStorage: rdsStorage } : null,
    });
  }),
  route('GET', '/monitoring/bedrock', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const { loadConfig } = await import('../core/config.js');
    const cfg = await loadConfig(aws, s);
    const period = (to.getTime() - from.getTime()) / 3600e3 <= 6 ? 300 : 3600;
    const perModel = await Promise.all(cfg.models.map(async (m) => {
      const id = Object.values(m.upstreamModel)[0];
      const [inv, lat, thr, inTok, outTok] = await Promise.all([
        metric('AWS/Bedrock', 'Invocations', { ModelId: id }, 'Sum', from, to, period),
        metric('AWS/Bedrock', 'InvocationLatency', { ModelId: id }, 'Average', from, to, period),
        metric('AWS/Bedrock', 'InvocationThrottles', { ModelId: id }, 'Sum', from, to, period),
        metric('AWS/Bedrock', 'InputTokenCount', { ModelId: id }, 'Sum', from, to, period),
        metric('AWS/Bedrock', 'OutputTokenCount', { ModelId: id }, 'Sum', from, to, period),
      ]);
      const sum = (a: { v: number }[]) => a.reduce((x, y) => x + (y.v ?? 0), 0);
      return { id: m.id, profileId: id, invocations: sum(inv), throttles: sum(thr), inputTokens: sum(inTok), outputTokens: sum(outTok), avgLatencyMs: lat.length ? lat.reduce((x, y) => x + y.v, 0) / lat.length : null, series: inv };
    }));
    const quotas = await cached('quotas:bedrock', TTL.day, async () => {
      try { const r = await aws.quotas.send(new ListServiceQuotasCommand({ ServiceCode: 'bedrock', MaxResults: 100 })); return (r.Quotas ?? []).filter((q) => /claude/i.test(q.QuotaName ?? '')).map((q) => ({ name: q.QuotaName, value: q.Value, unit: q.Unit, adjustable: q.Adjustable })); }
      catch (e) { return { error: (e as Error).message }; }
    });
    return ok({ note: 'AWS/Bedrock metrics are account-wide per model, not per user. Token counts here come from Bedrock, independent of the gateway.', perModel, quotas });
  }),
  route('GET', '/monitoring/alarms', async () => {
    const { aws } = getCtx();
    const r = await cached('cw:alarms', TTL.short, () => aws.cw.send(new DescribeAlarmsCommand({ MaxRecords: 100 })));
    return ok((r.MetricAlarms ?? []).map((a) => ({ name: a.AlarmName, state: a.StateValue, reason: a.StateReason, metric: a.MetricName, namespace: a.Namespace, updated: a.StateUpdatedTimestamp?.toISOString() })));
  }),
  route('GET', '/monitoring/ops-log', async (req) => {
    const { aws, s } = getCtx();
    const minutes = Number(q1(req.query, 'minutes') ?? 180);
    const level = (q1(req.query, 'level') as 'warn' | 'error' | 'all') ?? 'all';
    return ok(await opsLines(aws, s.logGroup, minutes, level));
  }),
];
