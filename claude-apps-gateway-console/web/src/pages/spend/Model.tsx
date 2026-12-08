import { useMemo } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { BarChart3, Boxes, Radar, ShieldCheck, Star } from 'lucide-react';
import { TestCall } from '@/components/models/TestCall';
import { useApi, useModelRouting, type UsageTimelineResp } from '@/lib/api';
import { useModelCatalog, type BedrockResp, type CatalogModel, type Traffic } from '@/lib/models';
import { Badge, Empty, KV, Mono, Rows, Skeleton, Unavailable } from '@/components/ui';
import { Page } from '@/components/page';
import { errorText } from '@/components/feedback';
import { DetailLayout, DetailSection, Stat, SubHead, useHashScroll } from '@/components/detail';
import { ModelMixDonut, StackedBars, zeroFill, type MixItem } from '@/components/charts';
import { policyTitle } from '@/components/policy';
import { modelColor } from '@/lib/colors';
import type { Policy } from '@shared/types';
import { useRange } from '@/lib/range';
import { keepRange } from '@/shell/nav';
import { fmtCompact, fmtInt, fmtMs, fmtPct } from '@/lib/format';

const SECTIONS = [{ id: 'usage', label: 'Usage' }, { id: 'bedrock', label: 'Bedrock' }, { id: 'reachability', label: 'Reachability' }, { id: 'policies', label: 'Policies' }];
const Dot = ({ id, size = 8 }: { id: string; size?: number }) => <span className="rounded-full shrink-0 inline-block" style={{ background: modelColor(id), width: size, height: size }} aria-hidden />;

/** The test call, shared with the Models side panel (components/models/TestCall). */
export const Probe = ({ id }: { id: string }) => <TestCall id={id} />;

function Sections({ m, policies }: { m: CatalogModel; policies: Policy[] }) {
  const { search } = useLocation();
  const { range } = useRange();
  const t = useApi<Traffic>('/monitoring/traffic');
  const br = useApi<BedrockResp>('/monitoring/bedrock');
  // Fixed 14-day window on purpose: independent of the global range picker (same key the catalog used).
  const tl = useApi<UsageTimelineResp>('/usage/timeline', { range: '14d', by: 'model' }, { ranged: false, refetchInterval: 600_000 });
  const routing = useModelRouting();
  const gw = t.data?.byModel.find((x) => x.model === m.id);
  const b = br.data?.perModel.find((x) => x.id === m.id);
  const tokens = useMemo(() => zeroFill((tl.data?.tokens ?? []).map((p) => ({ t: p.t, [m.id]: Number(p[m.id] ?? 0) })), [m.id]), [tl.data, m.id]);
  const tokens14 = tokens.reduce((a, p) => a + Number(p[m.id] ?? 0), 0);
  const tlDown = !!tl.error || !!tl.data?.error;
  const route = routing.data?.rows.find((r) => r.model === m.id);
  const k = m.checks;

  const profiles = routing.data && route
    ? routing.data.upstreams.map((u, i) => ({ key: u.id, label: `#${i + 1} ${u.id}${u.region ? ` · ${u.region}` : ''}`, id: route.cells[u.id] ?? null }))
    : Object.entries(m.upstreamModel).map(([up, id], i) => ({ key: up, label: `#${i + 1} ${up}`, id }));

  return (
    <DetailLayout sections={SECTIONS}>
      <DetailSection id="usage" title="Usage" icon={BarChart3} note="Requests, errors and p50 are gateway audit events for the selected range. Tokens are client telemetry per UTC day over a fixed 14-day window.">
        <div className="space-y-4">
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-2">
            <Stat kicker="Gateway requests" value={t.error ? '—' : t.data ? fmtInt(gw?.n ?? 0) : <Skeleton h={20} w={50} />} sub={`last ${range}`} />
            <Stat kicker="Errors" value={t.error ? '—' : t.data ? <span className={gw?.errors ? 'text-bad' : undefined}>{fmtInt(gw?.errors ?? 0)}</span> : <Skeleton h={20} w={40} />} sub={gw?.n ? `${fmtPct(gw.errors, gw.n)} of requests` : undefined} />
            <Stat kicker="Gateway p50" value={t.error ? '—' : t.data ? fmtMs(gw?.p50 ?? null) : <Skeleton h={20} w={50} />} sub="request latency" />
            <Stat kicker="Tokens · 14 days" value={tlDown ? '—' : tl.data ? fmtCompact(tokens14) : <Skeleton h={20} w={50} />} title={fmtInt(tokens14)} sub="client telemetry" />
          </div>
          <div>
            <SubHead>Tokens per day · last 14 days</SubHead>
            {tlDown ? <Empty title="Token telemetry unavailable" detail="CloudWatch telemetry could not be read." /> : !tl.data ? <Skeleton h={150} />
              : tokens14 === 0 ? <Empty title="No tokens for this model in the last 14 days" />
              : <StackedBars data={tokens} keys={[m.id]} height={150} step={86400} format={(v) => fmtCompact(v)} colorFor={() => modelColor(m.id)} />}
          </div>
        </div>
      </DetailSection>

      <DetailSection id="bedrock" title="Bedrock" icon={Boxes} note={br.data ? `${br.data.note} Cross-region profiles may report under the source region only.` : 'AWS/Bedrock CloudWatch metrics are account-wide per model, not per user.'}>
        <div className="grid gap-x-8 gap-y-4 xl:grid-cols-2 items-start">
          <div className="min-w-0">
            <SubHead>Profile and access</SubHead>
            <KV rows={[
              ['Inference profile', <span className="flex flex-col gap-0.5">{profiles.map((p) => <span key={p.key} className="inline-flex items-center gap-1.5 flex-wrap"><span className="text-fg-3">{p.label} →</span>{p.id ? <Mono copy>{p.id}</Mono> : <span className="text-fg-3">no id (cannot fail over here)</span>}</span>)}</span>],
              ['Profile scope', <Badge sev="off">{m.profileScope}</Badge>],
              ['Routes to', k?.profile?.regions.length ? <span className="text-fg-2">{k.profile.regions.join(', ')}</span> : null],
              ['Profile status', !k ? null : k.profile ? <Badge sev={k.profile.status === 'ACTIVE' ? 'ok' : 'warn'}>{k.profile.status}</Badge> : <Badge sev="bad">not found</Badge>],
              ['IAM decision', k ? <Badge sev={k.iamDecision === 'allowed' ? 'ok' : k.iamDecision === 'unknown' ? 'off' : 'bad'}>{k.iamDecision}</Badge> : null],
              ['Data retention', !k ? null : k.retentionRequirement === 'default' ? <span className="text-fg-2">default</span>
                : <Badge sev={k.retentionSatisfied === false ? 'bad' : k.retentionSatisfied ? 'ok' : 'warn'}>needs {k.retentionRequirement}{k.retentionSatisfied == null ? ' · unverified' : ''}</Badge>],
            ]} />
            {!k && <div className="mt-2 text-xs text-fg-3">Profile, IAM and retention checks need AWS access; showing the saved config only.</div>}
          </div>
          <div className="min-w-0">
            <SubHead>CloudWatch · last {range}</SubHead>
            {br.error ? <Empty title="Bedrock metrics unavailable" /> : !br.data ? <Rows n={4} /> : !b ? <Empty title="No Bedrock datapoints in this range" /> : (
              <KV rows={[
                ['Invocations', <span className="tabular-nums">{fmtInt(b.invocations)}</span>],
                ['Throttles', <span className={b.throttles > 0 ? 'tabular-nums text-bad' : 'tabular-nums'}>{fmtInt(b.throttles)}</span>],
                ['Input tokens', <span className="tabular-nums">{fmtInt(b.inputTokens)}</span>],
                ['Output tokens', <span className="tabular-nums">{fmtInt(b.outputTokens)}</span>],
                ['Bedrock avg latency', <span className="tabular-nums">{fmtMs(b.avgLatencyMs)}</span>],
              ]} />
            )}
          </div>
        </div>
      </DetailSection>

      <DetailSection id="reachability" title="Reachability" icon={Radar} subtitle="On demand only; never runs on page load">
        <div className="space-y-2">
          <TestCall id={m.id} />
          <p className="text-xs text-fg-3">Sends a 5-token Bedrock Converse call to this model's inference profile with the Admin Center's credentials (admins only; it costs a few tokens). "Run again" always makes a new call.</p>
        </div>
      </DetailSection>

      <DetailSection id="policies" title="Policies" icon={ShieldCheck}
        collapsed={m.exposedByPolicies.length === 0} summary={<Badge sev="off">Offered by no policy</Badge>}>
        <KV rows={[
          ['Offered by', <span className="flex flex-wrap gap-x-3 gap-y-1">{m.exposedByPolicies.map((i) => {
            const p = policies[i];
            return <Link key={i} to={keepRange(`/access/policies/${i}`, search)} className="text-accent">{p ? policyTitle(p) : `Policy ${i + 1}`}</Link>;
          })}</span>],
          ['Default for', m.isDefaultFor.length ? <span className="flex flex-wrap gap-x-3 gap-y-1">{m.isDefaultFor.map((i) => <Link key={i} to={keepRange(`/access/policies/${i}#models`, search)} className="inline-flex items-center gap-1 text-accent"><Star size={11} className="text-warn" fill="currentColor" aria-hidden />{policies[i] ? policyTitle(policies[i]) : `Policy ${i + 1}`}</Link>)}</span> : <span className="text-fg-3">no policy (not first in any list)</span>],
        ]} />
      </DetailSection>
    </DetailLayout>
  );
}

/** Model detail: usage, Bedrock profile and metrics, an on-demand probe and the policies that offer it. */
export function Model() {
  const { id = '' } = useParams();
  const { search } = useLocation();
  const cat = useModelCatalog();
  const m = cat.models?.find((x) => x.id === id);
  // Same key (and fixed 14-day window) as Sections → one request; feeds the header share donut.
  const tl = useApi<UsageTimelineResp>('/usage/timeline', { range: '14d', by: 'model' }, { ranged: false, refetchInterval: 600_000 });
  const mix = useMemo<MixItem[]>(() => (tl.data?.series ?? []).map((s) => ({ id: s, label: s, value: (tl.data?.tokens ?? []).reduce((a, p) => a + Number(p[s] ?? 0), 0) })), [tl.data]);
  const mixTotal = mix.reduce((a, x) => a + x.value, 0);
  useHashScroll(!!m);
  const label = m?.label ?? id;
  const crumbs = [{ label: 'Models & spend', to: '/spend/models' }, { label: 'Models', to: '/spend/models' }, { label }];
  const back = { to: '/spend/models', label: 'Models' };
  const lede = 'Usage, Bedrock routing, reachability and the policies that offer it.';

  if (cat.models && !m) {
    return <Page title={id} crumbs={crumbs} back={back} lede="This id is not in the gateway's model catalog."><Empty title="Not in the model catalog" detail="The models: list in gateway.yaml has no entry with this id." action={<Link to={keepRange('/spend/models', search)} className="text-accent">All models →</Link>} /></Page>;
  }
  const k = m?.checks;
  const chips = m && (
    <>
      <Mono copy>{m.id}</Mono>
      {k && (k.profile ? <Badge sev={k.profile.status === 'ACTIVE' ? 'ok' : 'warn'}>profile {k.profile.status.toLowerCase()}</Badge> : <Badge sev="bad">profile not found</Badge>)}
      {k && <Badge sev={k.iamDecision === 'allowed' ? 'ok' : k.iamDecision === 'unknown' ? 'off' : 'bad'}>IAM {k.iamDecision}</Badge>}
      {m.isDefaultFor.length > 0 && <Badge sev="info"><Star size={10} fill="currentColor" aria-hidden /> default</Badge>}
      {k && k.retentionRequirement !== 'default' && <Badge sev={k.retentionSatisfied ? 'ok' : k.retentionSatisfied === false ? 'bad' : 'warn'}>needs {k.retentionRequirement}</Badge>}
    </>
  );
  const title = <span className="inline-flex items-center gap-2.5 min-w-0"><Dot id={id} size={10} /><span className="truncate">{label}</span></span>;
  const actions = m && tl.data && mixTotal > 0
    ? <ModelMixDonut size="sm" legend={false} highlight={m.id} items={mix} caption="of tokens · 14 d" format={() => fmtPct(mix.find((x) => x.id === m.id)?.value ?? 0, mixTotal)} />
    : undefined;
  return (
    <Page title={title} crumbs={crumbs} back={back} chips={chips} lede={lede} actions={actions}>
      {cat.failed ? (
        <>
          <Unavailable title="Couldn't read the catalog" message={cat.error ? errorText(cat.error) : 'Neither /models nor the saved config answered.'} hint="Sections fill in once the API is reachable." action={<button type="button" onClick={cat.retry} className="text-sm text-accent">Retry</button>} />
          <DetailLayout sections={SECTIONS}>
            {SECTIONS.map((s) => <DetailSection key={s.id} id={s.id} title={s.label} collapsed summary="Not loaded; the catalog is unavailable" />)}
          </DetailLayout>
        </>
      ) : !m ? <Rows n={10} /> : <Sections m={m} policies={cat.config?.policies ?? []} />}
    </Page>
  );
}
