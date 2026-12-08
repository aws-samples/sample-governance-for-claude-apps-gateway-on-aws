import { DescribeServicesCommand } from '@aws-sdk/client-ecs';
import { getCtx } from '../core/ctx.js';
import { loadConfig } from '../core/config.js';
import { ok, parseRange, route, type Route, withoutPerson } from '../core/http.js';
import { cached, TTL } from '../core/cache.js';
import { insights, AUDIT_FIELDS, recentEvents } from '../core/logs.js';
import { ACTIVITY_EVENTS } from '../shared/activity.js';
import { integrity } from './config.js';
import { posture } from './security.js';
import { explain } from './logs.js';
import { history } from '../core/history.js';
import { capCounts, monthlySpend } from './quotas.js';
import { directory } from './users.js';
import { quotaEnabled } from '../core/quota/store.js';
import { overviewBlock } from '../core/quota/service.js';

/** People with at least one model request (the "Active users" figure and People's "Active"), counted exactly: one row
 *  per person rather than count_distinct, which is approximate and spans every event type (sign-ins, bootstraps). */
const ACTIVE_QUERY = `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" and ispresent(sub) | stats count() as n by sub`;
const KPI_QUERY = `${AUDIT_FIELDS} | stats sum(evt="inference" and path="/v1/messages") as requests, sum(evt="inference" and path="/v1/messages" and status>=400) as errors, sum(evt="inference" and path="/v1/messages" and status=429) as blocked, sum(evt="inference" and path="/v1/messages" and status>=500) as upstreamErrors, pct(ms,50) as p50, count_distinct(sub) as activeUsers, sum(evt="inference" and path="/v1/messages/count_tokens") as countTokens, sum(evt="inference" and path="/v1/messages/count_tokens" and status>=400) as countTokensErrors, sum(evt="session.mint") as sessions, sum(evt="desktop_bootstrap.serve") as bootstraps, sum(evt="auth.denied") as authDenied, sum(evt="access.denied") as accessDenied`;

export const overviewRoutes: Route[] = [
  route('GET', '/overview', async (req) => {
    const { aws, s } = getCtx(); const { from, to } = parseRange(req.query);
    const prevFrom = new Date(from.getTime() - (to.getTime() - from.getTime())), prevTo = from;
    const [cfg, integ, svc, kpis, byModel, funnel, recent, activity, sec, prevKpis, deployments, latency, spendNow, active, prevActive, people] = await Promise.all([
      loadConfig(aws, s), integrity(),
      cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] }))),
      insights(aws, s.logGroup, KPI_QUERY, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" | stats sum(status<400) as ok, sum(status>=400) as errors by model | sort ok desc`, from, to),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["device.authorize","device.verify","session.mint","desktop_bootstrap.serve"] | stats count() as n by evt`, from, to),
      recentEvents(aws, s.logGroup, 180, 60),
      // Recent activity's own query: only its event types, so inference events can't crowd them out. null = unreadable.
      recentEvents(aws, s.logGroup, 180, 25, ACTIVITY_EVENTS).catch(() => null),
      cached('posture:' + (req.viewerIp ?? ''), TTL.short, () => posture(req.viewerIp)),
      // prior window of equal length, for delta chips
      // null when it can't be read: the delta chips then hide instead of reading "new" against a made-up zero
      insights(aws, s.logGroup, KPI_QUERY, prevFrom, prevTo, { ttl: TTL.long }).catch(() => null),
      history(aws, s).then((h) => h.entries.filter((e) => e.deployedAt).slice(0, 10).map((e) => ({ deployedAt: e.deployedAt, imageTag: e.runningTag ?? e.imageTag ?? e.images[0]?.tag ?? null, summary: e.summary }))).catch(() => []),
      // p50 over successful model requests only: the same definition /monitoring/latency uses. The KPI query's
      // pct(ms,50) spans every event type (sign-ins, bootstraps, count_tokens), which is not a latency figure.
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt = "inference" and path = "/v1/messages" and status < 400 and ms > 0 | stats pct(ms,50) as p50`, from, to).catch(() => [] as Array<Record<string, string>>),
      // Gateway meter this month (what caps enforce); suspended people's $0 caps aren't "over cap".
      // Everyone (the full walk, as Spend limits): totals and near/over counts agree across pages.
      monthlySpend().catch(() => null),
      insights(aws, s.logGroup, ACTIVE_QUERY, from, to),
      insights(aws, s.logGroup, ACTIVE_QUERY, prevFrom, prevTo, { ttl: TTL.long }).catch(() => null),
      // to say how many of the active people have since been removed from the directory (so "8 of 6" never shows)
      directory().catch(() => null),
    ]);
    const k: Record<string, string> = { ...(kpis[0] ?? {}), p50: latency[0]?.p50 ?? '' };
    const pk = prevKpis?.[0] ?? {};
    const sv = svc.services?.[0];
    const fm = Object.fromEntries(funnel.map((r) => [r.evt, +r.n]));
    return ok({
      range: { from: from.toISOString(), to: to.toISOString() },
      gateway: { running: sv?.runningCount ?? 0, desired: sv?.desiredCount ?? 0, rollout: sv?.deployments?.[0]?.rolloutState ?? null, targets: sec.network.targets, healthCheck: sec.network.healthCheckPath },
      config: integ,
      // a Set, not people.some per active person: 2,777 × 5,000 comparisons was ~0.7 s of CPU in the scale test
      users: { active: active.length, activeRemoved: people ? ((inDir) => active.filter((r) => !inDir.has(r.sub)).length)(new Set(people.map((u) => u.sub))) : null, sessions: +(k.sessions ?? 0), bootstraps: +(k.bootstraps ?? 0), enrolled: sec.identity.pool?.estimatedUsers ?? null },
      requests: { total: +(k.requests ?? 0), errors: +(k.errors ?? 0), blocked429: +(k.blocked ?? 0), upstream5xx: +(k.upstreamErrors ?? 0), p50: +(k.p50 ?? 0) || null, countTokens: { total: +(k.countTokens ?? 0), errors: +(k.countTokensErrors ?? 0), note: 'count_tokens is a client-side token estimate call; Bedrock upstreams return 501 for most models and clients fall back locally. Not a model request.' }, authDenied: +(k.authDenied ?? 0), accessDenied: +(k.accessDenied ?? 0) },
      byModel: byModel.map((r) => ({ model: r.model || '(rejected)', ok: +r.ok, errors: +r.errors })),
      funnel: ['device.authorize', 'device.verify', 'session.mint', 'desktop_bootstrap.serve'].map((e) => ({ step: e, n: fm[e] ?? 0 })),
      flow: {
        clients: { count: active.length, allowCidrs: cfg.accessControl.allow_cidrs },
        alb: { scheme: sec.network.alb?.scheme ?? null, targets: sec.network.targets?.length ?? 0, tls: sec.tls && 'issuer' in sec.tls ? sec.tls.issuer : null },
        gateway: { tasks: sv?.runningCount ?? 0, policies: cfg.policies.length, oidcIssuer: cfg.oidc.issuer },
        upstream: { provider: cfg.upstreams[0]?.provider ?? null, region: cfg.upstreams[0]?.region ?? null, models: cfg.models.length, p50: +(k.p50 ?? 0) || null },
        rejectedAtGateway: +(k.errors ?? 0) - +(k.upstreamErrors ?? 0), deniedBeforeAuth: +(k.authDenied ?? 0) + +(k.accessDenied ?? 0),
      },
      spend: cfg.admin.enabled
        ? { enabled: true, ...(spendNow?.available ? {
            monthToDateUsd: Math.round(spendNow.rows.reduce((a, r) => a + r.spendUsd, 0) * 1e5) / 1e5,
            ...capCounts(spendNow.rows), truncated: !!spendNow.truncated,
          } : { monthToDateUsd: null, overCap: null, nearCap: null, suspended: null, truncated: false }) }
        : { enabled: false, reason: 'admin: block disabled' },
      // Who did what is for the admin; viewers see the events without the person.
      recent: withoutPerson(req, recent.slice(0, 25)).map((e) => ({ ...e, explain: explain(e) })),
      activity: activity ? withoutPerson(req, activity).map((e) => ({ ...e, explain: explain(e) })) : null,
      prior: {
        range: { from: prevFrom.toISOString(), to: prevTo.toISOString() },
        requests: prevKpis ? { total: +(pk.requests ?? 0), errors: +(pk.errors ?? 0), blocked429: +(pk.blocked ?? 0), upstream5xx: +(pk.upstreamErrors ?? 0) } : null,
        users: prevKpis ? { active: prevActive ? prevActive.length : null, sessions: +(pk.sessions ?? 0) } : null,
      },
      deployments,
      // Spend cap requests, only with the feature on, so the body is unchanged without it.
      ...(quotaEnabled() ? { spendRequests: await overviewBlock().catch((e: Error) => ({ error: e.message })) } : {}),
    });
  }),
];
