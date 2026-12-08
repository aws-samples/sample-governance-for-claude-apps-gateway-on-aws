import { useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AlertTriangle, BarChart3, HeartPulse, ListTree, Network, Rocket, ShieldCheck, Users, XCircle } from 'lucide-react';
import { useOverview, useRpm, useHealthSummary, type OverviewResp } from '@/lib/api';
import { ACTIVITY_EVENTS as ACTIVITY_EVENT_TYPES } from '@shared/activity';
import { useRange, rangeHours } from '@/lib/range';
import { Panel, Kpi, CountUp, DeltaChip, Badge, Rows, Skeleton, Empty, StatusPill, IntegrityRing, Unavailable } from '@/components/ui';
import { Spark } from '@/components/charts';
import { FlowDiagram, FlowIcons } from '@/components/FlowDiagram';
import { EvtChip, EventSheet, eventSummary, type Ev } from '@/components/EventList';
import { ago, fmtInt, fmtMs, fmtPct, fmtTime, fmtUsd, short } from '@/lib/format';
import { HERO_SPARK } from '@/lib/colors';
import { Page } from '@/components/page';
import { SECTIONS, keepRange, type SectionId } from '@/shell/nav';
import { SpendRequestsPanel } from '@/components/SpendRequestsPanel';
import { TopSpendersCard } from '@/components/TopPeople';
import { errorText, StillReading, timedOut } from '@/components/feedback';

// Only live gateway health (ECS tasks, rollout, load balancer target health) is shown as a status here; there are no
// findings or "needs attention" items, because nothing re-checks them between page loads or keeps their history.
const healthIcon: Record<'bad' | 'warn', ReactNode> = { bad: <XCircle size={14} className="text-bad shrink-0" aria-label="Down" />, warn: <AlertTriangle size={14} className="text-warn shrink-0" aria-label="Degraded" /> };
/** Audit events worth surfacing on the Overview timeline (denials, blocks, new sessions); the full stream lives on /activity/logs. */
const ACTIVITY_EVENTS: readonly string[] = ACTIVITY_EVENT_TYPES;

/** One compact stat in the hero header strip: 11px kicker over a 14px value. */
function HeroStat({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div title={title} className="min-w-0">
      <div className="kicker">{label}</div>
      <div className="mt-1 text-base font-semibold tabular-nums leading-none text-fg">{children}</div>
    </div>
  );
}

type Issue = { sev: 'bad' | 'warn'; text: string; to?: string } | null;
type CardFacts = { facts: Array<[string, ReactNode]>; issue: Issue; /** Optional visual rendered left of the facts (e.g. a small donut). */ aside?: ReactNode };

/** Launchpad card: section name, 1–3 key facts and a link into the section (Activity adds live gateway health when it isn't healthy). */
function SectionCard({ id, facts, issue, aside, loading }: { id: SectionId; loading: boolean } & CardFacts) {
  const { search } = useLocation();
  const s = SECTIONS.find((x) => x.id === id)!;
  const Icon = s.icon;
  const to = keepRange(s.pages[0].to, search);
  return (
    <section className="panel px-4 py-3 min-w-0 flex flex-col gap-2" aria-label={s.label}>
      <div className="flex items-center gap-2 min-w-0">
        <span className="icon-tile" aria-hidden><Icon size={16} /></span>
        <h2 className="min-w-0 text-sm font-semibold leading-5 text-fg"><Link to={to} className="hover:text-accent">{s.label}</Link></h2>
        <Link to={to} className="ml-auto text-sm text-accent" aria-label={`Open ${s.label}`} title={`Open ${s.label}`}>→</Link>
      </div>
      <div className="flex items-center gap-2 min-w-0">
        {aside && <div className="shrink-0">{aside}</div>}
        <dl className="flex-1 min-w-0 space-y-1 text-sm">
          {facts.map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-2 min-w-0">
              <dt className="text-fg-3 truncate">{k}</dt>
              <dd className="text-fg font-medium tabular-nums truncate">{loading ? <Skeleton h={12} w={48} /> : v}</dd>
            </div>
          ))}
        </dl>
      </div>
      {!loading && issue && (
        <div className="mt-auto pt-2 border-t border-line/70 text-sm min-w-0">
          <Link to={keepRange(issue.to ?? '/activity/health', search)} className="flex items-center gap-1.5 min-w-0 hover:text-accent" title={issue.text}>{healthIcon[issue.sev]}<span className="truncate">{issue.text}</span></Link>
        </div>
      )}
    </section>
  );
}

function sectionFacts(d: OverviewResp | undefined, health: { label: string; reasons: string[] } | undefined): Record<SectionId, CardFacts> {
  const dash = '—';
  const deployTag = d?.deployments?.[0]?.imageTag;
  return {
    activity: {
      // Error rate and p50 already sit in the status strip and the hero; the card shows what neither does.
      facts: [['Upstream 5xx', d ? <span className={d.requests.upstream5xx ? 'text-bad' : undefined}>{fmtInt(d.requests.upstream5xx)}</span> : dash]],
      issue: health && health.label !== 'Healthy' ? { sev: health.label === 'Down' ? 'bad' : 'warn', text: health.reasons[0] ?? `Gateway ${health.label.toLowerCase()}`, to: '/activity/health' } : null,
    },
    access: {
      facts: [['People · policies', d ? `${d.users.enrolled != null ? fmtInt(d.users.enrolled) : dash} · ${d.flow.gateway.policies}` : dash], ['Denied sign-ins', d ? <span className={d.requests.authDenied ? 'text-warn' : undefined}>{fmtInt(d.requests.authDenied)}</span> : dash]],
      issue: null,
    },
    clients: {
      facts: [['Desktop fetches', d ? fmtInt(d.users.bootstraps) : dash], ['Sessions', d ? fmtInt(d.users.sessions) : dash]],
      issue: null,
    },
    spend: {
      // Three plain facts, same layout as the other cards: what's offered, what's been spent, who's at the limit.
      // (Request share per model lives on Models and Usage.) Suspended people's $0 caps don't count as over cap.
      facts: [
        ['Models offered', d ? fmtInt(d.flow.upstream.models) : dash],
        ['Spent this month', d ? (!d.spend.enabled ? <span className="text-fg-2">caps off</span> : d.spend.monthToDateUsd == null ? dash : <span title="Gateway spend meter, month to date (UTC): the figure caps enforce">{fmtUsd(d.spend.monthToDateUsd)}</span>) : dash],
        ['At or over cap', d ? (!d.spend.enabled ? <span className="text-fg-2">—</span> : d.spend.overCap == null ? dash
          : <span className={d.spend.overCap ? 'text-warn' : undefined} title={d.spend.nearCap ? `${d.spend.nearCap} more at 75% or above` : undefined}>{fmtInt(d.spend.overCap)}{d.spend.nearCap ? <span className="ml-1 text-xs font-normal text-fg-3">+{d.spend.nearCap} near</span> : null}</span>) : dash],
      ],
      issue: null,
    },
    platform: {
      // Config integrity is the first status-strip KPI; the card shows deploy recency and the running image instead.
      facts: [['Last deploy', d ? (d.deployments?.[0]?.deployedAt ? ago(d.deployments[0].deployedAt) : dash) : dash],
        ['Image', d ? <span className="font-mono text-xs">{short(deployTag ?? d.config.runningTagHash, 14)}</span> : dash]],
      issue: null,
    },
  };
}

type ActivityRow = { ts: string; key: string; node: ReactNode } | { ts: string; key: string; ev: Ev };

/** Overview (Launchpad): status strip → request path → one card per section → what just happened. */
export function Overview() {
  const { search } = useLocation();
  const o = useOverview();
  const hs = useHealthSummary();
  const rpm = useRpm();
  const { range } = useRange();
  const hours = rangeHours(range);
  const [sel, setSel] = useState<Ev | null>(null);
  const d = o.data;
  // Health label comes from /monitoring/health-summary (same source as the top-bar pill); fall back to the overview facts while it loads.
  const healthyTargets = d ? (d.gateway.targets ?? []).filter((x) => x.state === 'healthy').length : 0;
  const localHealthy = d ? d.gateway.running === d.gateway.desired && (d.gateway.targets ?? []).every((x) => x.state === 'healthy') : false;
  const healthLabel = hs.data?.label ?? (localHealthy ? 'Healthy' : 'Degraded');
  const healthCls = healthLabel === 'Healthy' ? 'text-ok' : healthLabel === 'Down' ? 'text-bad' : 'text-warn';
  const healthDot = healthLabel === 'Healthy' ? 'bg-ok' : healthLabel === 'Down' ? 'bg-bad' : 'bg-warn';
  const errShare = d && d.requests.total ? d.requests.errors / d.requests.total : 0;
  // Live per-minute series (40 buckets) feeds both the KPI spark and the hero strip.
  const rpmSeries = rpm.data?.minutes.map((m) => m.requests);
  const last15 = rpm.data?.minutes.slice(-15) ?? [];
  const err15Req = last15.reduce((a, m) => a + m.requests, 0);
  const err15Err = last15.reduce((a, m) => a + m.errors, 0);
  // Approximation: distinct people among the 25 newest audit events of the last hour (no extra request).
  const peopleLastHour = d ? new Set(d.recent.filter((e) => e.sub && Date.now() - new Date(e.ts).getTime() <= 3_600_000).map((e) => e.sub)).size : 0;
  const provider = d?.flow.upstream.provider;
  const upstreamTitle = provider ? provider[0].toUpperCase() + provider.slice(1) : 'Upstream';
  // Deployments inside the recent-events window (oldest recent event → now) or the selected range, whichever is wider.
  const deployRows: ActivityRow[] = (() => {
    if (!d?.deployments?.length) return [];
    const oldestEvent = d.recent.length ? Math.min(...d.recent.map((e) => new Date(e.ts).getTime())) : Infinity;
    const windowStart = Math.min(oldestEvent, Date.now() - hours * 3_600_000);
    return d.deployments.filter((x) => new Date(x.deployedAt).getTime() >= windowStart).map((x, i) => ({
      ts: x.deployedAt,
      key: `deploy-${x.deployedAt}-${i}`,
      node: (
        <span className="flex items-center gap-2 min-w-0">
          <Rocket size={13} className="text-accent shrink-0" aria-hidden />
          <Badge sev="info" mono>Deployed {x.imageTag ?? 'unknown tag'}</Badge>
          <span className="text-fg-2 truncate">{x.summary.models.length} model{x.summary.models.length === 1 ? '' : 's'} · {x.summary.policies} polic{x.summary.policies === 1 ? 'y' : 'ies'}</span>
        </span>
      ),
    }));
  })();
  // The API filters activity events itself (an older API sends only `recent`); null means its query failed, and the
  // newest events of any type are then all there is, so an empty list says "unavailable", not "nothing".
  const activityDown = d?.activity === null;
  const events = d ? (Array.isArray(d.activity) ? d.activity : d.recent.filter((e) => ACTIVITY_EVENTS.includes(e.evt))) : [];
  const activity: ActivityRow[] = d
    ? [...deployRows, ...events.map((e, i) => ({ ts: e.ts, key: `ev-${e.request_id ?? ''}-${i}`, ev: e }))]
        .sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime()).slice(0, 5)
    : [];
  const facts = sectionFacts(d, hs.data);
  const cardsLoading = !d && !o.error;

  return (
    <Page>
      {o.error && (timedOut(o.error)
        // A slow audit-log query (long ranges at thousands of people), not a broken backend: say so and what to do.
        ? <Unavailable title="Overview timed out" message={errorText(o.error)} hint="Pick a shorter range (7d or less). Each section below still opens." />
        : <Unavailable title="Overview unavailable" message="The API could not read the audit log, ECS or the load balancer, so status and activity are empty." hint="Each section below still opens; its pages show what they can read." />)}
      {!d && !o.error && <StillReading reason={o.failureReason} />}

      {/* Status strip */}
      {!o.error && (
        <div className="grid gap-4 grid-cols-2 xl:grid-cols-4">
          {!d ? Array.from({ length: 4 }).map((_, i) => <Panel key={i}><div className="pt-4 space-y-3"><Skeleton h={10} w={80} /><Skeleton h={28} w={120} /><Skeleton h={10} w={160} /></div></Panel>) : (<>
            <Kpi icon={ShieldCheck} kicker="Running config" value={<span className="flex items-center gap-3"><IntegrityRing status={d.config.status} size={34} /><span className={d.config.status === 'match' ? 'text-ok text-lg' : d.config.status === 'drift' ? 'text-bad text-lg' : 'text-fg-2 text-lg'}>{d.config.status === 'match' ? 'Matches saved' : d.config.status === 'drift' ? 'Drift' : 'Unverified'}</span></span>}
              sub={<>sha <span className="font-mono">{short(d.config.savedSha256, 12)}</span></>}
              hint={<>Saved gateway.yaml sha256 compared with the config hash in the running image tag (<span className="font-mono">{d.config.runningTagHash ?? '—'}</span>). Details → <Link to={keepRange('/platform/deployment', search)} className="text-accent">Deployment</Link>.</>} />
            <Kpi icon={HeartPulse} kicker="Gateway health" value={<span className={healthCls}>{healthLabel}</span>}
              sub={`${d.gateway.running}/${d.gateway.desired} tasks · ${healthyTargets} target${healthyTargets === 1 ? '' : 's'}`}
              hint={<><div>Rollout {d.gateway.rollout?.toLowerCase() ?? 'unknown'}; {healthyTargets} healthy load balancer target{healthyTargets === 1 ? '' : 's'}.</div>{!!hs.data?.reasons.length && <div>{hs.data.reasons.join('; ')}</div>}</>}
              right={<span className="relative flex h-2.5 w-2.5"><span className={`absolute inline-flex h-full w-full rounded-full ${healthDot} opacity-60 animate-ping`} /><span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${healthDot}`} /></span>} />
            <Kpi icon={Users} kicker="Active users" value={<CountUp value={d.users.active} />}
              sub={<span className="inline-flex items-center gap-1.5 flex-wrap">{d.users.enrolled != null ? (d.users.activeRemoved ? `${d.users.active - d.users.activeRemoved} of ${d.users.enrolled} enrolled · ${d.users.activeRemoved} since removed` : `of ${d.users.enrolled} enrolled`) : 'people with requests'}<DeltaChip value={d.users.active} prev={d.prior?.users?.active ?? null} label={range} neutral /></span>}
              hint={<>Distinct people with model requests in the range. Sign-ins → <Link to={keepRange('/access/sign-in', search)} className="text-accent">Sign-in</Link>; Desktop fetches → <Link to={keepRange('/clients/apps', search)} className="text-accent">Apps &amp; versions</Link>.</>} />
            <Kpi icon={BarChart3} kicker="Model requests" value={<CountUp value={d.requests.total} />} spark={rpmSeries}
              sub={<span className="inline-flex items-center gap-1.5 flex-wrap"><span><span className={errShare > 0.05 ? 'text-bad' : undefined}>{d.requests.errors} errors</span> · {d.requests.blocked429} blocked</span><DeltaChip value={d.requests.total} prev={d.prior?.requests?.total ?? null} label={range} neutral /></span>}
              hint={<><div>/v1/messages calls; {fmtPct(d.requests.errors, d.requests.total)} errors; blocked = 429 spend cap.</div>{d.requests.countTokens.total > 0 && <div>count_tokens: {d.requests.countTokens.total} calls ({d.requests.countTokens.errors} × 501) excluded. {d.requests.countTokens.note}</div>}</>} />
          </>)}
        </div>
      )}

      {/* Hero: the live request path, full width */}
      {!o.error && (
        <Panel variant="hero" icon={Network} title="Live request path" subtitle="Desktop → load balancer → gateway → Bedrock" note="Edges are sized by requests in the selected range. Source: audit log · ECS · ELB." queries={rpm.data?.queries}
          right={d && (
            <div className="flex items-center gap-5">
              <HeroStat label="Req/min">{rpm.error ? '—' : !rpmSeries ? <Skeleton h={16} w={64} /> : <Spark values={rpmSeries} width={64} height={16} color={HERO_SPARK} />}</HeroStat>
              <HeroStat label="p50">{fmtMs(d.requests.p50)}</HeroStat>
              <HeroStat label="Errors · 15 min">{err15Req ? fmtPct(err15Err, err15Req) : '—'}</HeroStat>
              <HeroStat label="People · 1 h" title="Approximate: distinct people in the 25 newest audit events of the last hour">{peopleLastHour}</HeroStat>
            </div>
          )}>
          {!d ? <Skeleton h={110} /> : (
            <FlowDiagram rate={d.requests.total} errorShare={errShare} denied={d.flow.deniedBeforeAuth}
              nodes={[
                { icon: FlowIcons.client, title: 'Clients', lines: [`${d.flow.clients.count} active`, `allow ${d.flow.clients.allowCidrs.join(', ') || 'any IP'}`] },
                { icon: FlowIcons.alb, title: 'Load balancer', lines: [`${d.flow.alb.scheme ?? '—'} · ${d.flow.alb.targets} targets`, `TLS ${d.flow.alb.tls ?? '—'}`] },
                { icon: FlowIcons.gateway, title: 'Gateway', lines: [`${d.flow.gateway.tasks} tasks · ${d.flow.gateway.policies} polic${d.flow.gateway.policies === 1 ? 'y' : 'ies'}`, `${d.flow.rejectedAtGateway} rejected at gateway`] },
                { icon: FlowIcons.upstream, title: upstreamTitle, lines: [`${d.flow.upstream.models} models · ${d.flow.upstream.region ?? ''}`, `p50 ${fmtMs(d.flow.upstream.p50)}`] },
              ]} />
          )}
        </Panel>
      )}

      {d?.spendRequests && <SpendRequestsPanel b={d.spendRequests} />}
      {/* Section grid: one card per section with its key facts and top issue */}
      <div className="grid gap-4 grid-cols-2 md:grid-cols-3 xl:grid-cols-5">
        {SECTIONS.map((s) => <SectionCard key={s.id} id={s.id} loading={cardsLoading} {...facts[s.id]} />)}
      </div>

      {/* Recent activity, and the top spenders (ranked by the API over everyone) */}
      <div className="grid gap-4 grid-cols-1 xl:grid-cols-3 items-start">
      {!o.error && (
          <Panel icon={ListTree} className="xl:col-span-2" title="Recent activity" subtitle="Newest denials, blocks, sessions and deployments" source="Audit log · config history" right={<Link to={keepRange('/activity/logs', search)} className="text-accent">Logs →</Link>} queries={d?.queries}>
            {!d ? <Rows n={5} /> : activity.length === 0 ? (activityDown ? <Empty title="Recent activity unavailable" detail="The gateway log group did not answer in time." /> : <Empty title="Nothing in the last 3 hours" />) : (
              <ul className="divide-y divide-line">
                {activity.map((r) => 'ev' in r ? (
                  <li key={r.key}>
                    <button type="button" onClick={() => setSel(r.ev)} className="w-full flex items-center gap-3 h-9 text-sm text-left hover:bg-panel-2/60 rounded-ctl px-1 -mx-1">
                      <span className="w-16 shrink-0 text-fg-3 tabular-nums">{fmtTime(r.ev.ts)}</span>
                      <EvtChip evt={r.ev.evt} />
                      <span className="min-w-0 flex-1 truncate text-fg-2">{eventSummary(r.ev)}</span>
                      {r.ev.status != null && <StatusPill status={r.ev.status} />}
                    </button>
                  </li>
                ) : (
                  <li key={r.key} className="flex items-center gap-3 h-9 text-sm px-1 -mx-1">
                    <span className="w-16 shrink-0 text-fg-3 tabular-nums">{fmtTime(r.ts)}</span>
                    <span className="min-w-0 flex-1 truncate">{r.node}</span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
      )}
        <TopSpendersCard className={o.error ? 'xl:col-span-3' : undefined} />
      </div>
      <EventSheet ev={sel} onClose={() => setSel(null)} />
    </Page>
  );
}
