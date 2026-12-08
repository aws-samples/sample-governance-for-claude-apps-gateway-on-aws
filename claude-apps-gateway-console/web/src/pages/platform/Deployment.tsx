// Deployment: what is running, whether it matches the saved config, and what
// each deploy changed. Four facts up top; ECS events and database details open in side sheets from their cards.
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Container, Database, Loader2, Rocket, ShieldCheck, XCircle } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useDeploys, type DeployRun } from '@/lib/deploys';
import { useApi, useConfigHistory, useConfigState, useInfra, usePosture } from '@/lib/api';
import { apiSend, draftErrorMessage } from '@/lib/drafts';
import { Kpi, Badge, Empty, KV, Mono, Sheet, Skeleton, StateChip } from '@/components/ui';
import { ConfigHistory } from '@/components/ConfigHistory';
import { Page } from '@/components/page';
import { ago, fmtDateTime } from '@/lib/format';
import type { ConfigIntegrity, SavedState } from '@shared/types';

const INTEGRITY: Record<ConfigIntegrity['status'], { label: string; cls: string }> = { match: { label: 'Matches running', cls: 'text-ok' }, drift: { label: 'Differs from running', cls: 'text-bad' }, unknown: { label: 'Unverified', cls: 'text-fg-2' } };
const when = (iso: string) => `${iso.slice(5, 10)} ${iso.slice(11, 16)} UTC`;
const linkBtn = 'text-xs text-accent hover:underline';
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The Saved config card. Exact like integrity (hashes), but counts saved versions ahead of what runs. */
function savedCard(st: SavedState | undefined, integ: ConfigIntegrity | undefined, latestBuilt: boolean): { value: string; cls: string; sub?: ReactNode } | null {
  if (!st || st.status === 'unknown') return integ ? { value: INTEGRITY[integ.status].label, cls: INTEGRITY[integ.status].cls } : null;
  const by = st.latest?.saved ? ` by ${st.latest.saved.publishedBy}` : '';
  if (st.status === 'ahead') return { value: `${plural(st.ahead, 'version')} ahead`, cls: 'text-info', sub: <>saved {st.latest ? <span title={fmtDateTime(st.latest.uploadedAt)}>{ago(st.latest.uploadedAt)}</span> : null}{by} · {latestBuilt ? 'built, not deployed' : 'not built yet'}</> };
  if (st.status === 'outside') return { value: "Running isn't a saved version", cls: 'text-warn' };
  return { value: 'Matches running', cls: 'text-ok' };
}

/** The running image's config isn't any saved version. Import saves it as one (managed editing, matching local file). */
function OutsideBanner({ st }: { st: SavedState }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async () => {
    setBusy(true); setErr(null);
    try { await apiSend('POST', '/config/import', {}); await qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/config') || q.queryKey[0] === '/meta' }); }
    catch (e) { setErr(draftErrorMessage(e)); }
    finally { setBusy(false); }
  };
  return (
    <div role="status" className="flex flex-wrap items-start gap-3 rounded-card border border-line border-l-[3px] border-l-warn bg-panel px-4 py-3">
      <AlertTriangle size={18} className="mt-0.5 shrink-0 text-warn" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1 text-sm">
        <div className="text-fg">The running image <Mono>{st.running.tag ?? st.running.hash12 ?? 'unknown'}</Mono> was deployed outside the Admin Center.</div>
        <p className="text-xs text-fg-3">Its config isn't any saved version, so History can't show what it changed.{!st.import.available && st.import.reason ? ` ${st.import.reason}` : ''}</p>
        {err && <p role="alert" className="text-sm text-bad">{err}</p>}
      </div>
      {st.import.available && <button type="button" disabled={busy} onClick={run} className="rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50">{busy ? 'Importing…' : 'Import its config as a saved version'}</button>}
    </div>
  );
}

/** A deploy that's running, or one that failed in the last hour, above everything else. Links to its version. */
function DeployBanner({ run }: { run: DeployRun }) {
  const { search } = useLocation();
  const failed = run.state === 'failed' || run.rollingBack;
  const step = run.steps.find((x) => x.status === 'running') ?? run.steps.find((x) => x.status === 'failed');
  const sp = new URLSearchParams(search); if (run.versionId) { sp.set('v', run.versionId); sp.set('tab', 'build'); }
  return (
    <div role="status" className={`flex flex-wrap items-start gap-3 rounded-card border border-line border-l-[3px] bg-panel px-4 py-3 ${failed ? 'border-l-bad' : 'border-l-info'}`}>
      {failed ? <XCircle size={18} className="mt-0.5 shrink-0 text-bad" aria-hidden /> : <Loader2 size={18} className="mt-0.5 shrink-0 animate-spin text-info" aria-hidden />}
      <div className="min-w-0 flex-1 space-y-0.5 text-sm">
        <div className="text-fg">{run.state === 'in_progress' ? (run.rollingBack ? 'Rolling back' : 'Deploying') : 'Deploy rolled back'}{run.to ? <> <Mono>{run.to}</Mono></> : null}{run.by ? <span className="text-fg-3"> · {run.by}</span> : null}</div>
        <p className="text-xs text-fg-3">{failed ? (run.message ?? 'The update failed.') : step ? `${step.label}${step.detail ? `: ${step.detail}` : ''}` : 'Starting…'} · started {ago(run.startedAt)}</p>
      </div>
      {run.versionId && <Link to={`/platform/deployment?${sp.toString()}`} className="text-sm text-accent">Details →</Link>}
    </div>
  );
}

export function Deployment() {
  const integ = useApi<ConfigIntegrity>('/config/integrity', undefined, { ranged: false, refetchInterval: 120_000 });
  const st = useConfigState();
  const h = useConfigHistory();
  const inf = useInfra();
  const posture = usePosture();
  const [sheet, setSheet] = useState<'image' | 'events' | 'db' | null>(null);
  const ecs = inf.data?.ecs, rds = inf.data?.rds, image = posture.data?.image;
  const running = h.data?.entries.find((e) => e.running);
  const lastEvent = ecs?.events[0];
  const steady = ecs?.events.find((e) => /steady state/.test(e.message));
  const scanFindings = image?.findings ? Object.entries(image.findings).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]) : [];
  const sk = <Skeleton h={24} w={120} />;
  const latest = h.data?.entries.find((e) => e.isLatest);
  const saved = savedCard(st.data, integ.data, !!latest?.imageTag);
  const dep = useDeploys();
  const run = dep.data?.latest;
  const showRun = !!run && (run.state === 'in_progress' || (run.state === 'failed' && !!run.endedAt && Date.now() - Date.parse(run.endedAt) < 3600e3));
  const [sp, setSp] = useSearchParams();
  // "2 versions ahead": a link straight to the newest one's next step, like the other cards' links.
  const openLatest = latest && st.data?.status === 'ahead' ? () => { const n = new URLSearchParams(sp); n.set('v', latest.versionId); n.set('tab', 'build'); n.delete('cmp'); setSp(n, { replace: true }); } : null;

  return (
    <Page>
      {showRun && run && <DeployBanner run={run} />}
      {st.data?.status === 'outside' && <OutsideBanner st={st.data} />}
      <div className="grid gap-4 grid-cols-2 xl:grid-cols-4 items-stretch">
        <Kpi icon={Rocket} kicker="Running version" value={h.data ? (running ? <Mono className="text-lg">{running.runningTag ?? running.imageTag ?? running.hash12}</Mono> : <span className="text-lg text-fg-2">not matched to a saved version</span>) : h.error ? '—' : sk}
          sub={running?.deployedAt ? <span title={fmtDateTime(running.deployedAt)}>deployed {ago(running.deployedAt)}{running.taskDefRevisions.length ? ` · rev ${running.taskDefRevisions[running.taskDefRevisions.length - 1].revision}` : ''}</span> : running ? 'deploy time unknown' : undefined}
          hint="The saved gateway.yaml version whose image tag the running ECS task definition points at, and when that task definition was registered."
          right={<button type="button" className={linkBtn} onClick={() => setSheet('image')}>Image →</button>} />
        <Kpi icon={ShieldCheck} kicker="Saved config" value={saved ? <span className={`text-lg ${saved.cls}`}>{saved.value}</span> : integ.error ? '—' : sk}
          sub={saved?.sub ?? (integ.data ? <>by image tag{integ.data.savedSha256 ? <> · sha <span className="font-mono">{integ.data.savedSha256.slice(0, 12)}</span></> : null}</> : undefined)}
          hint={<><div>The running image's tag carries the hash of the gateway.yaml it was built from; it's compared with the saved versions' hashes, so this is exact whenever it's read. "Ahead" counts versions saved after the running one.</div>{integ.data?.note && <div>{integ.data.note}</div>}</>}
          right={openLatest && <button type="button" className={`${linkBtn} font-semibold`} onClick={openLatest}>{latest?.imageTag ? 'Deploy →' : 'Build →'}</button>} />
        <Kpi icon={Container} kicker="Tasks" value={ecs ? <span className="text-lg">{ecs.running} / {ecs.desired}</span> : inf.error ? '—' : sk}
          sub={ecs ? `rollout ${ecs.rollout.toLowerCase()}${steady ? ` · steady since ${steady.t.slice(11, 16)}` : ''}${ecs.pending ? ` · ${ecs.pending} pending` : ''}` : undefined}
          hint={ecs ? <>Running / desired tasks of the ECS service, with the deployment state. Task definition <Mono>{ecs.taskDefinition.split('/').pop() ?? ''}</Mono>.</> : undefined}
          right={<button type="button" className={linkBtn} onClick={() => setSheet('events')}>Events →</button>} />
        <Kpi icon={Database} kicker="Database" value={rds ? <Badge sev={rds.status === 'available' ? 'ok' : 'warn'}>{rds.status}</Badge> : inf.error ? '—' : inf.data ? <span className="text-lg text-fg-2">none</span> : sk}
          sub={rds ? `${rds.engine} · backups ${rds.backupRetentionDays} d · ${rds.multiAz ? 'multi-AZ' : 'single-AZ'}` : undefined}
          hint="The gateway's Postgres (spend meter and sessions), as RDS reports it now."
          right={rds && <button type="button" className={linkBtn} onClick={() => setSheet('db')}>Details →</button>} />
      </div>

      <ConfigHistory />

      <Sheet open={sheet === 'image'} onClose={() => setSheet(null)} title="Running image">
        {posture.error ? <Empty title="Image details unavailable" /> : !posture.data ? <Skeleton h={120} /> : !image ? <Empty title="No image" detail="The task definition did not resolve to an ECR image." /> : (
          <KV rows={[
            ['Image', <Mono copy className="break-all">{image.ref}</Mono>],
            ['Pushed', image.pushedAt ? `${fmtDateTime(image.pushedAt)} (${ago(image.pushedAt)})` : 'unknown'],
            ['Scan', image.scanStatus ? <span className="inline-flex flex-wrap items-center gap-1"><Badge sev={image.scanStatus === 'COMPLETE' ? 'ok' : image.scanStatus === 'FAILED' ? 'bad' : 'info'}>{image.scanStatus.toLowerCase()}</Badge>{image.findings != null && (scanFindings.length === 0 ? <Badge sev="ok">no findings</Badge> : scanFindings.map(([sev, n]) => <Badge key={sev} sev={/critical|high/i.test(sev) ? 'bad' : /medium/i.test(sev) ? 'warn' : 'off'}>{sev.toLowerCase()} {n}</Badge>))}</span> : <span className="text-fg-3">not scanned</span>],
            ['Saved version', running ? <Mono>{running.runningTag ?? running.imageTag ?? running.hash12}</Mono> : <span className="text-fg-3">not matched</span>],
          ]} />
        )}
      </Sheet>

      <Sheet open={sheet === 'events'} onClose={() => setSheet(null)} title="ECS service events" width={640}>
        {inf.error ? <Empty title="Infrastructure metrics unavailable" /> : !inf.data ? <Skeleton h={160} /> : !ecs ? <Empty title="No ECS service found" /> : !ecs.events.length ? <Empty title="No recent events" /> : (
          <>
            <p className="mb-3 text-xs text-fg-3">The scheduler's own messages for the gateway service, newest first. "Steady state" means every desired task is running and healthy.</p>
            <ol className="divide-y divide-line/60 text-sm">
              {ecs.events.map((e, k) => <li key={k} className="grid grid-cols-[120px_minmax(0,1fr)] gap-3 py-2"><span className="tabular-nums text-fg-3" title={fmtDateTime(e.t)}>{when(e.t)}</span><span className="break-words text-fg-2">{e.message.replace(/^\(service [^)]*\) /, '')}</span></li>)}
            </ol>
            {lastEvent && <p className="mt-3 text-xs text-fg-3">Latest {ago(lastEvent.t)}.</p>}
          </>
        )}
      </Sheet>

      <Sheet open={sheet === 'db'} onClose={() => setSheet(null)} title="Database">
        {!rds ? <Empty title="No database" /> : (
          <KV rows={[
            ['Instance', <Mono>{rds.id}</Mono>],
            ['Engine', rds.engine],
            ['Class', <Mono>{rds.class}</Mono>],
            ['Status', <Badge sev={rds.status === 'available' ? 'ok' : 'warn'}>{rds.status}</Badge>],
            ['Storage', `${rds.storageGb} GB`],
            ['Multi-AZ', <StateChip state={rds.multiAz} />],
            ['Deletion protection', <StateChip state={rds.deletionProtection} />],
            ['Backups kept', `${rds.backupRetentionDays} days`],
          ]} />
        )}
      </Sheet>
    </Page>
  );
}
