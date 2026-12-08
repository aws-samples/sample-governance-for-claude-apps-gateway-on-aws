import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Activity, AlertTriangle, BarChart3, Database, Gauge as GaugeIcon, Grid3x3, Server, Share2, Timer } from 'lucide-react';
import { useApi, useErrorsByStatus, useUpstreams, useProbes, useRpm, useInfra, useUsageTimeline, type RecordedQuery, type MetricPoint } from '@/lib/api';
import { useRange, rangeHours } from '@/lib/range';
import { Panel, Badge, Skeleton, Empty, Rows, Kpi, LegendDots, LivePill } from '@/components/ui';
import { LatencyBand, MiniLine, Heatmap, StackedStatus, STATUS_LEGEND, Donut, Spark, C, HeroRequests, HERO_LEGEND, Gauge, StackedTokens, zeroFill, type HeroPoint } from '@/components/charts';
import { ProbeStrip } from '@/components/ProbeStrip';
import { Page } from '@/components/page';
import { modelColor } from '@/lib/colors';
import { bytesGb, fmtCompact, fmtInt, fmtMs } from '@/lib/format';

type Pt = MetricPoint;
/** Short gloss (<= 4 words) shown under the status legend; the full sentences live in the panel (i) note. */
const STATUS_MEANING: Record<string, string> = {
  s2xx: 'ok', s400: 'model not allowed', s401: 'token missing/expired', s403: 'blocked network/tool',
  s429: 'cap or throttle', s4xxOther: 'other client errors', s5xx: 'upstream failure',
};
const STATUS_NOTE = '2xx: the model answered. 400: the requested model is not in the caller\'s policy or the request body was malformed. 401: the bearer token is missing or expired. 403: the client network or tool is blocked by policy. 429: a spend limit was reached or the upstream throttled the call. Other 4xx: remaining client-side errors. 5xx: Bedrock or the gateway failed to answer.';
const num = (v: unknown) => (typeof v === 'number' ? v : 0);
const last = (a?: Pt[]) => (a && a.length ? a[a.length - 1].v : null);
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const toggle = (set: (f: (h: string[]) => string[]) => void) => (k: string) => set((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]));
/**
 * Error budget at a 99.5% success target: budget = 0.5% of all responses, consumed by upstream/gateway
 * failures (5xx) only. 4xx responses (model not allowed, bad request, spend cap) are client-side outcomes.
 */
const ERROR_BUDGET = 0.005;

/** One cell of the hero stat strip: kicker, 20px value, 11px sub. */
function HeroStat({ label, value, sub, cls }: { label: string; value: ReactNode; sub: ReactNode; cls?: string }) {
  return (
    <div className="min-w-0 px-3 first:pl-0 last:pr-0">
      <div className="kicker">{label}</div>
      <div className={`mt-1 text-lg font-semibold tabular-nums leading-none ${cls ?? 'text-fg'}`}>{value}</div>
      <div className="mt-1 text-xs text-fg-3 truncate">{sub}</div>
    </div>
  );
}

export function Health() {
  const { range } = useRange();
  const hours = rangeHours(range);
  const tr = useApi<{ series: Array<Record<string, number | string>>; byUpstream: Array<{ upstream: string; n: number; p50: number }>; bin: string; queries?: RecordedQuery[] }>('/monitoring/traffic', undefined, { refetchInterval: 60_000 });
  const lat = useApi<{ series: Array<{ t: string; p50: number; p95: number; p99: number }>; overall: { p50: number; p95: number; p99: number; n: number } | null; queries?: RecordedQuery[] }>('/monitoring/latency');
  const eb = useErrorsByStatus();
  const up = useUpstreams();
  const hm = useApi<Array<{ dow: number; hour: number; n: number }>>('/monitoring/heatmap', undefined, { ranged: false, refetchInterval: 600_000 });
  const inf = useInfra();
  const probes = useProbes();
  const rpm = useRpm();
  const tl = useUsageTimeline('model');
  const [hiddenStatus, setHiddenStatus] = useState<string[]>([]);
  const i = inf.data;
  const upstreamIds = up.data?.shares.map((s) => s.upstream) ?? [];
  const upstreamColor = (id: string) => C.series[Math.max(0, upstreamIds.indexOf(id)) % C.series.length];

  // Range figures computed client-side from the traffic / latency series (same queries the charts use).
  const series = tr.data?.series ?? [];
  const sum = (k: string) => series.reduce((a, p) => a + num(p[k]), 0);
  const okN = sum('ok'), c4xx = sum('c4xx'), c429 = sum('c429'), c5xx = sum('c5xx');
  const total = okN + c4xx + c429 + c5xx;
  const errN = c4xx + c429 + c5xx;
  const errPct = total ? (100 * errN) / total : 0;
  // whole-range percentiles from the API (same definition as Overview); per-bin medians only as a fallback
  const p50 = lat.data?.overall?.p50 ?? median((lat.data?.series ?? []).map((p) => p.p50).filter((v) => typeof v === 'number'));
  const p95 = lat.data?.overall?.p95 ?? median((lat.data?.series ?? []).map((p) => p.p95).filter((v) => typeof v === 'number'));
  const peakRpm = Math.max(0, ...(rpm.data?.minutes.map((m) => m.requests) ?? []));
  // /usage/timeline answers 200 with an `error` field when telemetry can't be read: show it as unavailable, not 0.
  const tlDown = !!tl.error || !!tl.data?.error;
  const tokensTotal = (tl.data?.tokens ?? []).reduce((a, p) => a + Object.entries(p).reduce((b, [k, v]) => (k === 't' ? b : b + num(v)), 0), 0);
  const heroData: HeroPoint[] = series.map((p) => ({ t: String(p.t), requests: num(p.ok) + num(p.c4xx) + num(p.c429) + num(p.c5xx), errors: num(p.c4xx) + num(p.c429) + num(p.c5xx) }));
  const budgetUsed = total ? Math.min(1, c5xx / (ERROR_BUDGET * total)) : 0;
  const budgetCls = budgetUsed >= 1 ? 'bg-bad' : budgetUsed >= 0.75 ? 'bg-warn' : 'bg-ok';
  const trReady = !!tr.data || !!tr.error;
  const stat = (v: ReactNode) => (trReady ? (tr.error ? '—' : v) : <Skeleton h={20} w={64} />);

  return (
    <Page>
      {/* Row 0: hero (2/3) + service levels (1/3) */}
      <div className="grid gap-4 xl:grid-cols-3 items-stretch">
        <Panel variant="hero" className="xl:col-span-2" icon={Activity} title="Requests and errors" subtitle={`Per ${tr.data?.bin ?? '…'}, last ${range}`} right={<><LivePill />{HERO_LEGEND}</>}
          source="Gateway inference events, Logs Insights" queries={tr.data?.queries}>
          <div className="grid grid-cols-4 divide-x divide-line mb-3">
            {/* rpm covers only the last 40 minutes, so say so; omit when quiet to avoid "0 at peak" beside a big total */}
            <HeroStat label="Requests" value={stat(fmtInt(total))} sub={peakRpm > 0 ? `${fmtInt(peakRpm)} per min at peak · last 40 min` : 'none in the last 40 min'} />
            <HeroStat label="Error rate" value={stat(`${errPct.toFixed(1)}%`)} cls={errPct > 5 ? 'text-bad' : errPct > 0 ? 'text-warn' : undefined} sub={`${fmtInt(errN)} responses 4xx or 5xx`} />
            <HeroStat label="Failovers" value={up.error ? '—' : up.data ? fmtInt(up.data.failovers) : <Skeleton h={20} w={40} />} sub={up.data && up.data.shares.length <= 1 ? 'One upstream, no failover' : `${fmtInt(up.data?.failovers ?? 0)} failovers`} />
            <HeroStat label="Tokens" value={tlDown ? '—' : tl.data ? fmtCompact(tokensTotal) : <Skeleton h={20} w={64} />} sub="input and output" />
          </div>
          {/* The chart slot keeps a minimum height in the empty/error states so the hero does not collapse to a one-line box beside the gauges. */}
          {tr.error ? <div className="min-h-[140px] flex items-center justify-center"><Empty title="Traffic unavailable" detail="The gateway log group did not answer in time." /></div>
            : !tr.data ? <Skeleton h={200} />
            : series.length === 0 ? <div className="min-h-[140px] flex items-center justify-center"><Empty title="No requests in this range" /></div>
            : <HeroRequests data={heroData} bin={tr.data.bin} hours={hours} />}
        </Panel>
        <Panel icon={GaugeIcon} title="Service levels" subtitle="p95 latency and error rate against targets" source="Audit log ms · inference events" note="Targets are display thresholds for the Admin Center only.">
          {/* The card stretches to the hero's height: gauges centre in the available space and the error budget sits at the bottom. */}
          <div className="flex h-full flex-col">
            <div className="flex-1 grid grid-cols-2 gap-2 content-center">
              <Gauge value={lat.data ? p95 : null} min={0} max={30000} target={15000} unit="" format={(v) => fmtMs(v)} label="p95 latency" sub="Target 15 s" invert />
              <Gauge value={total ? errPct : null} min={0} max={10} target={2} unit="%" format={(v) => v.toFixed(1)} label="Error rate" sub={`Last ${range}`} invert />
            </div>
            <div className="mt-3 flex items-center justify-between gap-2 text-sm"><span className="text-fg-2 truncate">Error budget · 99.5% target · upstream failures</span><span className="tabular-nums text-fg shrink-0">{Math.round(budgetUsed * 100)}% used</span></div>
            <div className="mt-1.5 h-1.5 rounded-full bg-panel-2 overflow-hidden" role="progressbar" aria-label="Error budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(budgetUsed * 100)}>
              <div className={`h-full rounded-full ${budgetCls}`} style={{ width: `${Math.round(budgetUsed * 100)}%` }} />
            </div>
          </div>
        </Panel>
      </div>

      {/* Probe strip */}
      <ProbeStrip probes={probes.data} loading={probes.isLoading} error={probes.error} />

      {/* Row A: status chart (2/3) + upstream share (1/3), stretched so both cards share one top and bottom edge.
          Gateway warn lines live in Logs (level: warn), not here. */}
      <div className="grid gap-4 xl:grid-cols-3 items-stretch">
        <Panel icon={AlertTriangle} title="Responses by status" subtitle="Every /v1/messages response by HTTP status" className="xl:col-span-2" source={`Gateway inference events · bin ${eb.data?.bin ?? '…'}`} queries={eb.data?.queries} note={STATUS_NOTE}>
          {eb.error ? <Empty title="Responses unavailable" detail="The gateway log group did not answer in time." /> : !eb.data ? <Skeleton h={220} /> : eb.data.series.length === 0 ? <Empty title="No responses in this range" /> : <StackedStatus data={eb.data.series} hours={hours} hidden={hiddenStatus} />}
          <LegendDots className="mt-2" items={STATUS_LEGEND} hidden={hiddenStatus} onToggle={toggle(setHiddenStatus)} />
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-fg-3">
            {STATUS_LEGEND.map((s) => <span key={s.key}><span className="text-fg-2 tabular-nums">{s.label}</span> {STATUS_MEANING[s.key]}</span>)}
          </div>
        </Panel>
          <Panel icon={Share2} title="Upstream share" subtitle="Where model calls were routed" source="Audit upstream field" queries={up.data?.queries} note={up.data?.failoverNote || undefined}>
            {up.error ? <Empty title="Upstream share unavailable" /> : !up.data ? <Rows n={4} /> : up.data.total === 0 ? <Empty title="No upstream requests in this range" /> : (
              <div className="flex h-full flex-col">
                <div className="flex flex-1 items-center gap-5">
                  <Donut data={up.data.shares.map((s) => ({ name: s.upstream, value: s.n, color: upstreamColor(s.upstream) }))} />
                  <ul className="min-w-0 flex-1 space-y-2">
                    {up.data.shares.map((s) => (
                      <li key={s.upstream} className="text-sm">
                        <div className="flex items-center gap-1.5 min-w-0"><span className="h-2 w-2 rounded-full shrink-0" style={{ background: upstreamColor(s.upstream) }} aria-hidden /><span className="font-mono truncate">{s.upstream}</span>{s.upstream === up.data!.primary && <Badge sev="off">primary</Badge>}</div>
                        <div className="mt-0.5 flex items-center gap-2 text-fg-2"><span className="tabular-nums">{fmtInt(s.n)} · {Math.round(s.share * 100)}%</span>{s.errors > 0 && <span className="text-bad tabular-nums">{s.errors} errors</span>}<Spark values={up.data!.series.map((p) => num(p[s.upstream]))} color={upstreamColor(s.upstream)} /></div>
                      </li>
                    ))}
                  </ul>
                </div>
                {/* What happened to the calls, by who answered: the same range as the status chart beside it. */}
                {tr.data && (
                  <dl className="mt-4 grid grid-cols-3 gap-2 text-sm">
                    {([['Answered', okN, 'text-fg', 'Upstream answered (2xx/3xx)'], ['Refused', c4xx, c4xx ? 'text-warn' : 'text-fg', 'Refused at the gateway: 4xx other than 429 (model not allowed, token, policy)'], ['Capped', c429, c429 ? 'text-warn' : 'text-fg', '429: a spend cap or Bedrock throttling']] as const).map(([k, v, cls, tip]) => (
                      <div key={k} className="rounded-ctl bg-panel-2 px-2.5 py-2" title={tip}>
                        <dt className="truncate text-xs text-fg-3">{k}</dt>
                        <dd className={`mt-0.5 font-semibold tabular-nums ${cls}`}>{fmtInt(v)}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                <div className="mt-4 flex items-center gap-2 border-t border-line pt-3 text-sm">
                  <Badge sev={up.data.failovers > 0 ? 'info' : 'ok'}>{up.data.failovers} failover{up.data.failovers === 1 ? '' : 's'}</Badge>
                  {tr.data && <span title="Bedrock or gateway failures in the selected range"><Badge sev={c5xx > 0 ? 'bad' : 'off'}>{fmtInt(c5xx)} 5xx</Badge></span>}
                  <Link to="/activity/logs?level=warn" className="ml-auto text-sm text-accent">Warnings in Logs →</Link>
                </div>
              </div>
            )}
          </Panel>
      </div>

      {/* Row B: latency band + tokens by model; stretch so both cards share one bottom edge */}
      <div className="grid gap-4 xl:grid-cols-2 items-stretch">
        <Panel icon={Timer} title="Latency band" subtitle="Time to complete: p50 · p95 · p50–p99 band" source="Audit log ms" queries={lat.data?.queries}
          right={lat.data && p50 != null ? <span className="tabular-nums text-fg whitespace-nowrap" title="Whole-range median; includes model generation time.">p50 {fmtMs(p50)} <span className="text-fg-3">median</span></span> : undefined}
          note="Latency includes model generation time, so long agentic turns dominate p99.">
          {lat.error ? <Empty title="Latency unavailable" detail="The gateway log group did not answer in time." /> : !lat.data ? <Skeleton h={220} /> : lat.data.series.length ? <LatencyBand data={lat.data.series} syncId="mon" hours={hours} threshold={{ value: 10000, label: '10 s' }} /> : <Empty title="No successful requests" />}
        </Panel>
        {tlDown ? (
          <Panel icon={BarChart3} title="Tokens by model" source="CloudWatch: claude_code.token.usage"><Empty title="Token telemetry unavailable" /></Panel>
        ) : !tl.data ? (
          <Panel icon={BarChart3} title="Tokens by model" subtitle="Stacked. Click a model to hide it." source="CloudWatch: claude_code.token.usage"><Skeleton h={200} /></Panel>
        ) : (
          <StackedTokens icon={BarChart3} title="Tokens by model" data={zeroFill(tl.data.tokens, tl.data.series)} keys={tl.data.series} step={tl.data.step} hours={hours} format={(v) => fmtCompact(v)} colorFor={(k) => modelColor(k)}
            source="CloudWatch: claude_code.token.usage" queries={tl.data.queries} height={180} legendPlacement="toolbar" emptyTitle="No telemetry datapoints in this range" emptyDetail="Only clients that export telemetry through the gateway appear here." />
        )}
      </div>

      {/* Row C: hourly load, full width. */}
      <Panel icon={Grid3x3} title="Requests by hour" subtitle="Model requests per hour, last 7 days (UTC)" source="Gateway inference events">{hm.error ? <Empty title="Hourly load unavailable" /> : !hm.data ? <Skeleton h={150} /> : <Heatmap cells={hm.data} />}</Panel>

      <div className="kicker">Capacity</div>
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-3 -mt-2">
        <Kpi icon={GaugeIcon} kicker="ECS memory" value={i?.ecs ? `${(last(i.ecs.memory) ?? 0).toFixed(1)}%` : '…'} trend={<MiniLine data={i?.ecs?.memory ?? []} color={C.series[1]} format={(v) => `${v.toFixed(1)}%`} />} />
        <Kpi icon={Server} kicker="ALB p95" value={i?.alb ? fmtMs((last(i.alb.p95) ?? 0) * 1000) : '…'} sub={i?.alb ? `${fmtInt(i.alb.requests.reduce((a, b) => a + b.v, 0))} requests · ${i.alb.target5xx.reduce((a, b) => a + b.v, 0)} target 5xx` : ''} hint="Target 5xx includes the 501s returned for count_tokens." trend={<MiniLine data={i?.alb?.p95 ?? []} color={C.series[2]} format={(v) => fmtMs(v * 1000)} />} />
        <Kpi icon={Database} kicker="RDS CPU" value={i?.rds ? `${(last(i.rds.cpu) ?? 0).toFixed(1)}%` : '…'} sub={i?.rds ? `${i.rds.class} · ${(last(i.rds.connections) ?? 0).toFixed(0)} conns · ${bytesGb(last(i.rds.freeStorage))} free` : ''} trend={<MiniLine data={i?.rds?.cpu ?? []} color={C.series[3]} format={(v) => `${v.toFixed(1)}%`} />} />
      </div>

      {/* Pointer row: widgets that used to be duplicated here live on exactly one page each. */}
      <div className="text-xs text-fg-3">Service events and database facts → <Link to="/platform/deployment" className="text-accent">Deployment</Link> · Sign-in funnel → <Link to="/access/sign-in" className="text-accent">Sign-in</Link> · Per-model Bedrock metrics → <Link to="/spend/models" className="text-accent">Models</Link></div>
    </Page>
  );
}
