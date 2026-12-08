// Telemetry: is client telemetry arriving, where does it go, what does it
// contain. Three facts up top (collector, people reporting, metrics in range), then Destinations and "What's in it".
// In local edit mode, Edit opens a telemetry draft (destinations + resource attributes) in the shared publish flow.
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Pencil, Radio, ShieldCheck } from 'lucide-react';
import { useApi, useProbes, useUsageClients, useUsers, type ConfigResp } from '@/lib/api';
import { createDraft, draftErrorMessage, useDrafts, useEditMode } from '@/lib/drafts';
import { Panel, Kpi, Badge, Empty, Rows, Skeleton, Mono, StateChip, PropagationBadge, cn } from '@/components/ui';
import { PROBE_DOT, PROBE_STATUS_TEXT } from '@/components/ProbeStrip';
import { PRIMARY } from '@/components/policy/edit/DraftsPanel';
import { Fill, Scroll } from '@/components/layout';
import { Page } from '@/components/page';
import { useRange } from '@/lib/range';
import { keepRange } from '@/shell/nav';
import { fmtInt } from '@/lib/format';
import { useState } from 'react';

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;
/** Plain words for a destination URL. */
const whatIs = (url: string) => (LOCAL.test(url) ? 'Collector in the gateway task → CloudWatch metrics' : 'External OTLP collector');

export function Telemetry() {
  const { range } = useRange();
  const { search } = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  const probes = useProbes();
  const uc = useUsageClients();
  const us = useUsers();
  const { editable } = useEditMode();
  const drafts = useDrafts('telemetry', editable);
  const [startErr, setStartErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const tel = c.data?.telemetry;
  const targets = tel?.forward_to ?? [];
  const attrs = Object.entries(tel?.resource_attributes ?? {});
  const adot = probes.data?.find((x) => x.id === 'adot');
  const prop = c.data?.propagation?.bySection.telemetry ?? 'redeploy';
  const reporting = uc.data?.users.length;
  // Everyone who has signed in, suspended included: a suspended person's app can still report.
  const signedIn = us.data?.users.filter((u) => !u.neverSignedIn).length;
  const sessions = uc.data?.users.reduce((a, u) => a + u.clients.reduce((b, cl) => b + cl.sessions, 0), 0);
  const telemetryDown = !!uc.error || !!uc.data?.error;
  const relayed = { metrics: targets.some((d) => d.metrics), content: targets.filter((d) => d.logs || d.traces) };
  const draft = drafts.data?.drafts[0];

  const startEdit = async () => {
    setBusy(true); setStartErr(null);
    try { const v = await createDraft({ kind: 'telemetry', title: 'Telemetry changes' }); qc.setQueryData(['draft', v.draft.id], v); qc.invalidateQueries({ queryKey: ['drafts'] }); navigate(keepRange(`/clients/telemetry/drafts/${v.draft.id}`, search)); }
    catch (e) { setStartErr(draftErrorMessage(e)); }
    finally { setBusy(false); }
  };
  const actions = editable ? (
    <>
      {startErr && <span role="alert" className="text-xs text-bad">{startErr}</span>}
      {draft ? <Link to={keepRange(`/clients/telemetry/drafts/${draft.id}`, search)} className={PRIMARY}><Pencil size={13} aria-hidden /> Continue draft</Link>
        : <button type="button" className={PRIMARY} disabled={busy || !c.data} onClick={startEdit}><Pencil size={13} aria-hidden /> Edit</button>}
    </>
  ) : undefined;

  return (
    <Page actions={actions}>
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-3 items-stretch">
        <Kpi icon={Radio} kicker="Collector" value={probes.error && !probes.data ? '—' : !adot ? <Skeleton h={24} w={100} /> : <span className="inline-flex items-center gap-2 text-lg"><span className={cn('h-2.5 w-2.5 rounded-full', PROBE_DOT[adot.status])} role="img" aria-label={PROBE_STATUS_TEXT[adot.status]} />{adot.status === 'ok' ? 'running' : PROBE_STATUS_TEXT[adot.status].toLowerCase()}</span>}
          sub={adot ? <span className="truncate" title={adot.detail}>{adot.detail}</span> : 'ADOT sidecar'} hint="The OpenTelemetry collector sidecar in the gateway task, which relays metrics to CloudWatch. Same check as the Health page." right={<Link to={keepRange('/activity/health', search)} className="text-xs text-accent">Health →</Link>} />
        <Kpi icon={Radio} kicker={`People reporting · last ${range}`} value={telemetryDown ? '—' : reporting == null ? <Skeleton h={24} w={60} /> : <span>{fmtInt(reporting)}{signedIn != null && <span className="ml-2 text-sm font-normal text-fg-2">of {fmtInt(signedIn)} signed in</span>}</span>}
          sub={telemetryDown ? 'telemetry unavailable' : reporting != null && signedIn != null ? (reporting >= signedIn ? 'everyone signed in is sending metrics' : `${fmtInt(signedIn - reporting)} signed in without metrics`) : undefined}
          hint="People whose Claude apps exported metrics through the gateway in the range, against people who have signed in. Apps & versions lists who isn't reporting." right={<Link to={keepRange('/clients/apps', search)} className="text-xs text-accent">Apps &amp; versions →</Link>} />
        <Kpi icon={Radio} kicker={`Metrics in range · last ${range}`} value={telemetryDown ? '—' : sessions == null ? <Skeleton h={24} w={60} /> : <span>{fmtInt(sessions)}<span className="ml-2 text-sm font-normal text-fg-2">sessions</span></span>}
          sub="tokens, USD estimates and sessions" hint="Sessions counted from claude_code.session.count over the range; tokens and USD estimates arrive with them." right={<Link to={keepRange('/spend/usage', search)} className="text-xs text-accent">Usage →</Link>} />
      </div>

      <Fill mode="max" className="grid gap-4 xl:grid-cols-[1.35fr_1fr] items-stretch">
        <Panel icon={Radio} title="Destinations" subtitle="Where the gateway relays client telemetry" source="gateway.yaml telemetry.forward_to" right={<PropagationBadge p={prop} />} className="flex min-h-0 flex-col">
          {c.error ? <Empty title="Configuration unavailable" /> : !c.data ? <Rows n={2} /> : (
            <Scroll label="Destinations">
              {targets.length === 0 ? <Empty title="No destinations" detail="telemetry.forward_to is empty: clients keep their metrics local and the Usage pages stay empty." /> : (
                <table className="tbl">
                  <thead><tr><th scope="col">URL</th><th scope="col">Metrics</th><th scope="col">Logs</th><th scope="col">Traces</th><th scope="col">What it is</th></tr></thead>
                  <tbody>{targets.map((t) => (
                    <tr key={t.url}>
                      <td><Mono copy>{t.url}</Mono></td>
                      <td><StateChip state={t.metrics} /></td><td><StateChip state={t.logs} /></td><td><StateChip state={t.traces} /></td>
                      <td className="text-sm text-fg-2">{whatIs(t.url)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
              {attrs.length > 0 && (
                <div className="mt-4">
                  <div className="kicker mb-1.5">Resource attributes on every metric</div>
                  <div className="flex flex-wrap gap-1.5">{attrs.map(([k, v]) => <Badge key={k} sev="off" mono>{k} = {v}</Badge>)}</div>
                </div>
              )}
              <p className="mt-3 text-xs text-fg-3">{attrs.length ? 'Each metric also keeps' : 'No extra resource attributes are added; each metric keeps'} the client's own attributes (person, app, version, OS). Changes to <span className="font-mono">telemetry.forward_to</span> ship with the next redeploy.</p>
            </Scroll>
          )}
        </Panel>
        <Panel icon={ShieldCheck} title="What's in it" subtitle="And where the Admin Center uses it" source="gateway.yaml telemetry · OTLP metric names" className="flex min-h-0 flex-col">
          {!c.data && !c.error ? <Rows n={4} /> : (
            <Scroll label="What the telemetry contains">
              <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm">
                <dt className="text-fg-3">Tokens</dt><dd className="min-w-0 text-fg-2">per person, model and type · <Link to={keepRange('/spend/usage', search)} className="text-accent">Usage</Link>, <Link to={keepRange('/spend/cost', search)} className="text-accent">Cost</Link><br /><Mono>claude_code.token.usage</Mono></dd>
                <dt className="text-fg-3">USD estimate</dt><dd className="min-w-0 text-fg-2">the client's list price, not the invoice · <Link to={keepRange('/spend/usage', search)} className="text-accent">Usage</Link><br /><Mono>claude_code.cost.usage</Mono></dd>
                <dt className="text-fg-3">Sessions</dt><dd className="min-w-0 text-fg-2">per person; app, version and OS come with it · <Link to={keepRange('/clients/apps', search)} className="text-accent">Apps &amp; versions</Link><br /><Mono>claude_code.session.count</Mono></dd>
                <dt className="text-fg-3">Logs, traces</dt><dd className="min-w-0 text-fg-2">{relayed.content.length ? <>relayed to {relayed.content.map((d) => d.url).join(', ')}: they carry commands, file paths and tool inputs</> : 'not relayed (they would carry commands, file paths and tool inputs)'}</dd>
                <dt className="text-fg-3">Prompts</dt><dd className="min-w-0 text-fg-2">never in telemetry · none kept at the gateway</dd>
              </dl>
              {!relayed.metrics && c.data && <p className="mt-3 text-xs text-fg-3">No destination receives metrics, so none of the above is collected.</p>}
            </Scroll>
          )}
        </Panel>
      </Fill>
    </Page>
  );
}
