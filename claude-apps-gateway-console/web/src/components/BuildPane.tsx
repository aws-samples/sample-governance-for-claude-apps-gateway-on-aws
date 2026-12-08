// Build & deploy of a saved version (steps 3–5 of the change flow): Build runs the
// script and shows its steps and log; once the image exists, Deploy rolls the gateway onto it and shows the
// rollout until it's done or rolled back. The same roll as aws CLI commands stays one click away. View-only people see
// the status only.
// useVersionFlow holds the state and the flow bar (the one filled button is the next step); BuildDetails shows the
// steps and logs. Deployment puts the bar above its tabs and the details in Build & deploy; after a save the same two
// continue on the draft's own screen (SavedFlow).
import { useEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, Loader2, MinusCircle, XCircle } from 'lucide-react';
import type { Meta } from '@shared/types';
import { useApi, type ConfigVersion, type VersionImage } from '@/lib/api';
import { useIsAdmin } from '@/lib/access';
import { draftErrorMessage } from '@/lib/drafts';
import { startBuild, useBuilds, useVersionBuild, type BuildStep } from '@/lib/builds';
import { Badge, CopyBtn, Mono, Rows, cn } from '@/components/ui';
import { confirmAction, notify } from '@/components/feedback';
import { FLOW_BTN, FLOW_PRIMARY, FlowBar, type FlowBarProps, type FlowStep } from '@/components/flow/FlowBar';
import { manualFor, startDeploy, useDeploys, type DeployRun, type DeployStatus, type DeployStep } from '@/lib/deploys';
import { ago } from '@/lib/format';

const ICON: Record<BuildStep['status'] | DeployStep['status'], { icon: typeof Circle; cls: string; label: string }> = {
  waiting: { icon: Circle, cls: 'text-fg-3', label: 'waiting' }, running: { icon: Loader2, cls: 'text-accent animate-spin', label: 'running' },
  done: { icon: CheckCircle2, cls: 'text-ok', label: 'done' }, failed: { icon: XCircle, cls: 'text-bad', label: 'failed' }, skipped: { icon: MinusCircle, cls: 'text-fg-3', label: 'skipped' },
};

function Steps({ steps, label }: { steps: Array<BuildStep | DeployStep>; label: string }) {
  return (
    <ol aria-label={label} className="divide-y divide-line/60 rounded-ctl border border-line text-sm">
      {steps.map((s) => {
        const I = ICON[s.status];
        return (
          <li key={s.name} className="flex items-start gap-2.5 px-3 py-2">
            <I.icon size={16} className={cn('mt-0.5 shrink-0', I.cls)} aria-hidden />
            <span className="min-w-0 flex-1"><span className="text-fg">{s.label}</span>{s.detail && <span className="block break-words text-xs text-fg-3">{s.detail}</span>}</span>
            <span className="text-xs text-fg-3">{I.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** The same roll without the console (aws CLI, no CDK or .env). */
function ManualDeploy({ d, tag, open }: { d: DeployStatus; tag: string; open?: boolean }) {
  const text = manualFor(d, tag).join('\n');
  return (
    <details className="text-xs" open={open}>
      <summary className="cursor-pointer text-fg-3">Deploy from a shell instead</summary>
      <div className="mt-1.5 space-y-1.5">
        <div className="flex items-center justify-between gap-2"><span className="text-fg-3">Any shell with AWS credentials for this account. Same change as Deploy: only the image tag.</span><CopyBtn text={text} /></div>
        <pre className="overflow-x-auto rounded-ctl bg-panel-2 px-3 py-2 font-mono leading-5">{text}</pre>
      </div>
    </details>
  );
}

function RunStatus({ run }: { run: DeployRun }) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {run.state === 'in_progress' ? <Badge sev={run.rollingBack ? 'warn' : 'info'}>{run.rollingBack ? 'Rolling back' : 'Deploying'}</Badge> : run.state === 'succeeded' ? <Badge sev="ok">Deployed</Badge> : <Badge sev="bad">Deploy failed</Badge>}
        <span className="text-fg-3">started {ago(run.startedAt)}{run.by ? ` by ${run.by}` : run.byConsole ? '' : ' outside the Admin Center'}{run.endedAt ? ` · took ${Math.max(1, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 60000))} min` : ''}</span>
      </div>
      <Steps steps={run.steps} label="Deploy steps" />
      {run.state !== 'succeeded' && run.message && (
        <div role="alert" className="rounded-ctl border border-line border-l-[3px] border-l-bad px-3 py-2 text-sm">
          <b>{run.state === 'in_progress' ? 'The new tasks didn\'t settle; CloudFormation is rolling back.' : 'Rolled back.'}</b> <span className="break-words text-fg-2">{run.message}</span>
          {run.from && <div className="text-xs text-fg-3"><Mono>{run.from}</Mono> keeps running.</div>}
        </div>
      )}
    </div>
  );
}

/**
 * One saved version's build and deploy: what has happened, what's next, and the bar for steps 3–5.
 * `older`: the version is older than the running one, so deploying it is a rollback: offered, but not as the filled
 * next-step button.
 */
export function useVersionFlow(e: ConfigVersion | null, { older = false }: { older?: boolean } = {}) {
  const qc = useQueryClient();
  const admin = useIsAdmin();
  const meta = useApi<Meta>('/meta', undefined, { ranged: false });
  const all = useBuilds();
  const v = useVersionBuild(e?.versionId ?? null);
  const d = useDeploys();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // When a build finishes with an image, History, Saved config and the nav badge should say so now, not on their next poll.
  const stale = !!v.data?.historyStale;
  useEffect(() => {
    if (stale) void qc.invalidateQueries({ predicate: (q) => { const k = String(q.queryKey[0]); return k.startsWith('/config/history') || k.startsWith('/config/state') || k.startsWith('/config/integrity'); } });
  }, [stale, qc]);

  const job = v.data?.job ?? null;
  // Builds use the pinned gateway version (the next build's); a version is built when it has an image on that version.
  const pinned = meta.data?.buildVersion ?? meta.data?.gatewayVersion ?? null;
  const jobBuilt = (job?.outcome === 'built' || job?.outcome === 'exists') && (!pinned || !job.tag || job.tag.startsWith(`${pinned}-`));
  const built = !!e?.imageTag || jobBuilt;
  const tag = e?.imageTag ?? (jobBuilt ? job?.tag : null) ?? (pinned && e ? `${pinned}-${e.hash12}` : null);
  const images = e?.images ?? [];
  const runningImg = images.find((i) => i.running) ?? null;
  /** Running on an image built on another gateway version than the pinned one (an upgrade or a downgrade pending). */
  const otherVersion = !!runningImg && !!pinned && !!runningImg.gatewayVersion && runningImg.gatewayVersion !== pinned;
  const other = all.data?.current && all.data.current.versionId !== e?.versionId ? all.data.current : null;
  const canBuild = admin && !!v.data?.available && !other && job?.status !== 'running';
  /** A rebuild of the running version is ready: the newest image of this config isn't the one that runs. */
  const newer = !!e?.running && !!e.runningTag && !!e.imageTag && e.runningTag !== e.imageTag;
  const run = d.data?.latest ?? null;
  // A deploy of any image of this version is this version's (the default one or one chosen from its images).
  const mine = run && run.to && (run.to === tag || images.some((i) => i.tag === run.to)) ? run : null;
  const deploying = run?.state === 'in_progress';
  const runningTag = d.data?.stack?.imageTag ?? null;
  const recent = (x: DeployRun | null) => !!x?.endedAt && Date.now() - Date.parse(x.endedAt) < 30 * 60_000;
  /** The run to show under Deploy: this version's, while it runs or for 30 min after (a failure stays while not running). */
  const shownRun = mine && (mine.state === 'in_progress' || !e?.running || recent(mine)) ? mine : null;

  const build = async () => {
    if (!e || !canBuild || busy) return;
    setBusy(true); setErr(null);
    try { await startBuild(e.versionId); await qc.invalidateQueries({ queryKey: ['builds'] }); }
    catch (x) { setErr(draftErrorMessage(x)); await qc.invalidateQueries({ queryKey: ['builds'] }); }
    finally { setBusy(false); }
  };
  const rebuild = () => e && canBuild && !busy && confirmAction({
    title: 'Rebuild this version\'s image?',
    body: <>
      <p>Builds the same config again with today&apos;s Dockerfile, base images and gateway binary, for example after a base image pin is refreshed. The gateway checks the config again first.</p>
      <p>The new image gets its own tag (<Mono>{(e.imageTag ?? '').replace(/-(?:r\d+-)?([0-9a-f]{12})$/, '-r<N>-$1')}</Mono>), so nothing that runs changes until you deploy it.</p>
    </>,
    confirmLabel: 'Rebuild image', busyLabel: 'Starting…',
    run: async () => {
      setErr(null);
      try { await startBuild(e.versionId, { rebuild: true }); }
      finally { await qc.invalidateQueries({ queryKey: ['builds'] }); }
    },
  });
  const rebuildBtn = admin && canBuild && e?.imageTag ? <button type="button" className={FLOW_BTN} disabled={busy} onClick={() => { void rebuild(); }}>Rebuild image…</button> : null;
  /** Deploy the version's default image, or `img`, one of its images (an earlier build, a build on another gateway version). */
  const deploy = (img?: VersionImage) => {
    const to = img?.tag ?? tag;
    if (!e || !to) return;
    return confirmAction({
      title: `Deploy ${to}?`,
      body: <>
        <p>The gateway&apos;s tasks are replaced one at a time with this image, about 5 minutes. Requests keep being answered during the rollout.</p>
        <p>If the new tasks don&apos;t become healthy, it rolls back to {runningTag ? <Mono>{runningTag}</Mono> : 'the running image'} by itself.</p>
        {older && <p>This version is older than the running one, so its settings replace newer ones.</p>}
        {img && pinned && img.gatewayVersion && img.gatewayVersion !== pinned && <p>This image runs gateway {img.gatewayVersion}. The Admin Center builds and checks with gateway {pinned}.</p>}
        <p className="text-xs text-fg-3">People get this version&apos;s settings from then on; Claude Desktop re-reads them within about 10 minutes.</p>
      </>,
      confirmLabel: 'Deploy', busyLabel: 'Starting…',
      run: async () => {
        await (img ? startDeploy(e.versionId, img.tag) : startDeploy(e.versionId));
        await qc.invalidateQueries({ queryKey: ['deploys'] });
        notify({ tone: 'info', id: 'deploy', title: `Deploying ${to}`, detail: 'Follow it on Deployment, under this version.' });
      },
    });
  };

  /* ───── the bar: steps 3–5 ───── */
  const save: FlowStep = { label: 'Save version', state: 'done', sub: e ? e.hash12 : undefined };
  let bstep: FlowStep = { label: 'Build image', state: 'todo', sub: '—' };
  let dstep: FlowStep = { label: 'Deploy', state: 'todo', sub: '—' };
  let kicker: ReactNode = null, message: ReactNode, actions: ReactNode = null, tone: FlowBarProps['tone'] = 'plain';
  let done = false;
  const primary = (label: ReactNode, onClick: () => void, disabled = false) => <button type="button" className={older ? FLOW_BTN : FLOW_PRIMARY} disabled={disabled} onClick={onClick}>{label}</button>;
  const logLink = job?.logUrl ? <a href={job.logUrl} target="_blank" rel="noreferrer" className="whitespace-nowrap text-sm text-accent">View build log</a> : null;
  if (!e || (!v.data && !v.error)) message = 'Reading the build status…';
  else if (v.error) message = 'Build status unavailable.';
  else if (job?.status === 'running') {
    const k = job.steps.findIndex((s) => s.status === 'running');
    const building = job.tag ?? tag;
    bstep = { ...bstep, state: 'running', sub: k >= 0 ? `step ${k + 1} of ${job.steps.length}` : 'building' };
    message = <><b className="text-fg">{e.imageTag && job.tag && job.tag !== e.imageTag ? 'Rebuilding' : 'Building'} {building ? <Mono>{building}</Mono> : 'the image'}</b>{k >= 0 ? ` · ${job.steps[k].label}` : ''}. You can leave this page; the build carries on.</>;
    actions = <>{logLink}{admin && <button type="button" className={FLOW_PRIMARY} disabled><Loader2 size={14} className="animate-spin" aria-hidden />Building…</button>}</>;
  } else if (e.running && !deploying && !newer && built) {
    bstep = { ...bstep, state: 'done', sub: 'built' }; dstep = { ...dstep, state: 'done', sub: 'running' };
    done = true; tone = 'ok';
    message = mine?.state === 'succeeded' && recent(mine)
      ? <><b className="text-ok">Running on the gateway.</b> Claude Desktop re-reads settings within about 10 minutes.</>
      : <><b className="text-ok">This version is running</b> on the gateway.</>;
    actions = rebuildBtn;
  } else if (!built && mine?.state === 'in_progress') {
    // One of this version's images (chosen below) is being deployed although none is on the pinned version.
    dstep = { ...dstep, state: 'running', sub: mine.rollingBack ? 'rolling back' : 'deploying' };
    tone = mine.rollingBack ? 'warn' : 'plain';
    message = <><b className="text-fg">{mine.rollingBack ? 'Rolling back' : 'Deploying'} {mine.to ? <Mono>{mine.to}</Mono> : null}</b>. Requests keep being answered.</>;
    actions = admin ? <button type="button" className={FLOW_PRIMARY} disabled><Loader2 size={14} className="animate-spin" aria-hidden />Deploying…</button> : null;
  } else if (!built) {
    const failed = job?.status === 'failed';
    const stepLabel = failed ? job.steps.find((s) => s.name === job.failedStep)?.label ?? 'Build' : '';
    if (failed) {
      const rejected = job.error === 'rejected';
      bstep = { ...bstep, state: 'failed', sub: rejected ? 'rejected' : `failed at ${stepLabel}` };
      tone = 'bad';
      message = rejected ? <><b className="text-bad">The gateway rejected this config.</b> Fix it in a new draft; retrying builds the same file.</> : <><b className="text-bad">{stepLabel} failed.</b> Nothing was pushed.</>;
      actions = admin && v.data?.available ? <>{logLink}{rejected ? <button type="button" className={FLOW_BTN} disabled={!canBuild || busy} onClick={() => { void build(); }}>Retry build</button> : primary(busy ? 'Starting…' : 'Retry build', () => { void build(); }, !canBuild || busy)}</> : logLink;
    } else if (other) {
      bstep = { ...bstep, state: 'current', sub: 'waiting' };
      message = <>One build runs at a time. {other.tag ? <Mono>{other.tag}</Mono> : 'Another version'} is building now; this one can start when it finishes.</>;
      actions = admin ? primary('Build image', () => undefined, true) : null;
    } else if (!v.data?.available) {
      bstep = { ...bstep, state: 'current', sub: 'not built' };
      message = v.data?.reason ?? 'The Admin Center has no build path.';
    } else if (!admin) {
      bstep = { ...bstep, state: 'current', sub: 'not built' };
      message = 'Not built yet. The admin builds and deploys it.';
    } else {
      bstep = { ...bstep, state: older ? 'todo' : 'current', sub: images.length ? `not on ${pinned ?? 'the pinned version'}` : 'not built' };
      if (!older) kicker = 'Step 4 of 5';
      message = e.running && otherVersion
        ? <><b className="text-fg">Build this version on gateway {pinned}.</b> It runs as <Mono>{runningImg!.tag}</Mono> on gateway {runningImg!.gatewayVersion}; the build checks it with {pinned} and pushes {tag ? <Mono>{tag}</Mono> : 'the image'}. Then deploy it.</>
        : older
          ? <>Older than the running version and not built{images.length ? ` on gateway ${pinned}` : ''}. Building it is the first step of rolling back to it{images.length ? ', or deploy one of its images below' : ''}.</>
          : <><b className="text-fg">Build the image for this version.</b> The build checks it with the gateway again, then pushes {tag ? <Mono>{tag}</Mono> : 'the image'}.</>;
      actions = primary(busy ? 'Starting…' : 'Build image', () => { void build(); }, !canBuild || busy);
    }
  } else {
    bstep = { ...bstep, state: 'done', sub: 'built' };
    if (mine?.state === 'in_progress') {
      const k = mine.steps.findIndex((s) => s.status === 'running');
      dstep = { ...dstep, state: 'running', sub: mine.rollingBack ? 'rolling back' : k >= 0 ? `step ${k + 1} of ${mine.steps.length}` : 'deploying' };
      tone = mine.rollingBack ? 'warn' : 'plain';
      message = <><b className="text-fg">{mine.rollingBack ? 'Rolling back' : 'Deploying'} {mine.to ? <Mono>{mine.to}</Mono> : null}</b>{k >= 0 ? ` · ${mine.steps[k].label}` : ''}. Requests keep being answered.</>;
      actions = admin ? <button type="button" className={FLOW_PRIMARY} disabled><Loader2 size={14} className="animate-spin" aria-hidden />Deploying…</button> : null;
    } else if (deploying) {
      dstep = { ...dstep, state: 'current', sub: 'waiting' };
      message = <>One deploy runs at a time. {run?.to ? <>The gateway is moving to <Mono>{run.to}</Mono>.</> : 'The gateway stack is being updated.'}</>;
      actions = admin ? primary('Deploy to the gateway…', () => undefined, true) : null;
    } else if (d.error) {
      dstep = { ...dstep, state: 'current', sub: 'not running' };
      message = 'Deploy status unavailable.';
    } else if (!d.data) {
      message = 'Reading the deploy status…';
    } else if (!admin) {
      dstep = { ...dstep, state: 'current', sub: 'not running' };
      message = 'Not running. The admin deploys it.';
    } else if (!d.data.available) {
      dstep = { ...dstep, state: 'current', sub: 'not running' };
      message = <>{d.data.reason} The same roll as aws CLI commands is under Build &amp; deploy.</>;
    } else if (mine?.state === 'failed' && !e.running) {
      dstep = { ...dstep, state: 'failed', sub: 'rolled back' };
      tone = 'bad';
      message = <><b className="text-bad">Rolled back.</b> {mine.from ? <Mono>{mine.from}</Mono> : 'The previous image'} keeps running.</>;
      actions = primary('Deploy again…', () => { void deploy(); });
    } else if (newer) {
      dstep = { ...dstep, state: 'current', sub: otherVersion ? `gateway ${pinned}` : 'rebuilt' };
      message = otherVersion
        ? <><b className="text-fg">This version is built on gateway {pinned}: <Mono>{tag ?? ''}</Mono>.</b> The gateway runs <Mono>{e.runningTag ?? ''}</Mono> (gateway {runningImg?.gatewayVersion}), the same config. Deploy it to move the gateway to {pinned}.</>
        : <><b className="text-fg">A rebuild of this version is ready: <Mono>{tag ?? ''}</Mono>.</b> The gateway runs <Mono>{e.runningTag ?? ''}</Mono>, the same config. Deploy it to move onto the new image.</>;
      actions = <>{rebuildBtn}{primary(otherVersion ? `Deploy on gateway ${pinned}…` : 'Deploy the rebuild…', () => { void deploy(); })}</>;
    } else {
      dstep = { ...dstep, state: older ? 'todo' : 'current', sub: 'not running' };
      if (!older) kicker = 'Step 5 of 5';
      message = older
        ? <>Older than the running version. Deploying it rolls the gateway back to this config{runningTag ? <> (replaces <Mono>{runningTag}</Mono>)</> : null}.</>
        : <><b className="text-fg">Deploy {tag ? <Mono>{tag}</Mono> : 'this image'}.</b> Replaces {runningTag ? <Mono>{runningTag}</Mono> : 'the running image'}. Rolls back by itself if the new tasks don&apos;t become healthy.</>;
      actions = <>{rebuildBtn}{primary(older ? 'Deploy this older version…' : 'Deploy to the gateway…', () => { void deploy(); })}</>;
    }
  }
  if (err) message = <>{message} <span role="alert" className="text-bad">{err}</span></>;
  const steps: FlowStep[] = [save, bstep, dstep];
  return { e, v, d, job, built, tag, other, admin, run, mine, shownRun, deploying, runningTag, newer, busy, err, done, steps, kicker, message, actions, tone, build, rebuild, deploy, older, images, pinned };
}
export type VersionFlow = ReturnType<typeof useVersionFlow>;

/** Steps 3–5 of a saved version as a flow bar (numbered 3, 4, 5 like the draft flow). */
export function VersionFlowBar({ vf, className }: { vf: VersionFlow; className?: string }) {
  return <FlowBar steps={vf.steps} first={3} kicker={vf.kicker} message={vf.message} actions={vf.actions} tone={vf.tone} className={className} label="Build and deploy progress" />;
}

/**
 * Every image of the version, newest first: which runs, which Deploy uses, which gateway version each runs. An admin
 * can deploy any of them, for example the build before a rebuild, or a build on the gateway version that ran before.
 */
function Images({ vf }: { vf: VersionFlow }) {
  const { e, images, pinned, admin, d, deploying } = vf;
  if (!e || !images.length || (images.length === 1 && images[0].tag === e.imageTag)) return null;
  const canDeploy = admin && !!d.data?.available && !deploying;
  return (
    <div className="space-y-2 border-t border-line pt-3">
      <div className="text-sm font-medium text-fg">Images of this version</div>
      <ul className="divide-y divide-line/60 rounded-ctl border border-line text-sm" aria-label="Images of this version">
        {images.map((i) => (
          <li key={i.tag} className="flex flex-wrap items-center gap-2 px-3 py-2">
            <Mono>{i.tag}</Mono>
            {i.running && <Badge sev="ok">Running</Badge>}
            {i.tag === e.imageTag && !i.running && <Badge sev="info">Deploy uses this</Badge>}
            <span className="text-xs text-fg-3">gateway {i.gatewayVersion ?? 'unknown'}{pinned && i.gatewayVersion && i.gatewayVersion !== pinned ? ` (builds use ${pinned})` : ''}{i.pushedAt ? ` · pushed ${ago(i.pushedAt)}` : ''}</span>
            {canDeploy && !i.running && <button type="button" className="ml-auto text-sm text-accent" onClick={() => { void vf.deploy(i); }}>Deploy this image…</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What the build and the deploy did, step by step, with their logs and the shell fallback. No buttons: the bar has them. */
export function BuildDetails({ vf }: { vf: VersionFlow }) {
  const { e, v, d, job, built, tag, other, admin, shownRun, deploying, newer } = vf;
  if (!e) return <Rows n={4} />;
  if (v.error) return <p className="text-sm text-fg-3">Build status unavailable.</p>;
  if (!v.data) return <Rows n={4} />;
  return (
    <div className="space-y-4" aria-live="polite">
      {!built && !job && (
        <p className="text-sm text-fg-2">This saved config isn't in an image yet. Building checks it with the gateway, then makes the image{tag ? <> <Mono>{tag}</Mono></> : null}. Nothing changes for people until it's deployed.</p>
      )}
      {built && !job && e.imageTag && <p className="text-sm text-fg-2">Built as <Mono>{e.imageTag}</Mono>{e.builtAt ? ` ${ago(e.builtAt)}` : ''}.</p>}
      {job && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {job.status === 'running' ? <Badge sev="info">Building</Badge> : job.outcome === 'built' ? <Badge sev="ok">Built</Badge> : job.outcome === 'exists' ? <Badge sev="ok">Already built</Badge> : <Badge sev="bad">Build failed</Badge>}
            <span className="text-fg-3">{job.runner === 'codebuild' ? 'CodeBuild' : 'this laptop (Docker)'} · started {ago(job.startedAt)}{job.startedBy ? ` by ${job.startedBy}` : ''}</span>
          </div>
          <Steps steps={job.steps} label="Build steps" />
          {job.status === 'failed' && (
            <div role="alert" className="rounded-ctl border border-line border-l-[3px] border-l-bad px-3 py-2 text-sm">
              <b>{job.steps.find((s) => s.name === job.failedStep)?.label ?? 'Build'} failed.</b> <span className="text-fg-2">{job.error === 'rejected' ? 'The gateway rejected this config. Fix it in a new draft.' : job.error}</span>
              <div className="text-xs text-fg-3">Nothing was pushed.</div>
            </div>
          )}
          {job.log.length > 0 && !job.logUrl && (
            <details className="text-xs"><summary className="cursor-pointer text-fg-3">Build log ({job.log.length} lines)</summary>
              <pre className="mt-1 max-h-64 overflow-auto rounded-ctl bg-panel-2 px-2 py-1.5 font-mono leading-5 text-fg-2">{job.log.join('\n')}</pre></details>
          )}
        </div>
      )}
      {other && !built && <p className="text-sm text-fg-2"><Badge sev="info">Build in progress</Badge> Another version is building now{other.tag ? <> (<Mono>{other.tag}</Mono>)</> : null}. One build runs at a time.</p>}
      {!v.data.available && !built && <p className="text-xs text-fg-3">{v.data.reason}</p>}
      {built && tag && (
        <div className="space-y-3 border-t border-line pt-3">
          <div className="text-sm font-medium text-fg">Deploy</div>
          {d.error ? <p className="text-xs text-fg-3">Deploy status unavailable.</p> : !d.data ? null : <>
            {shownRun && <RunStatus run={shownRun} />}
            {e.running && !deploying && !newer && <p className="text-sm text-fg-2">This image is running.</p>}
            {newer && !deploying && <p className="text-sm text-fg-2"><Mono>{e.runningTag ?? ''}</Mono> runs; <Mono>{e.imageTag ?? ''}</Mono> is the newer build of the same config.</p>}
            {admin && (!e.running || newer) && <ManualDeploy d={d.data} tag={e.imageTag ?? tag} open={!d.data.available} />}
          </>}
        </div>
      )}
      {!built && shownRun && <RunStatus run={shownRun} />}
      <Images vf={vf} />
    </div>
  );
}

/** A saved version's build and deploy as one block: the bar (with the next-step button) and the details. */
export function BuildPane({ e, older }: { e: ConfigVersion; older?: boolean }) {
  const vf = useVersionFlow(e, { older });
  return (
    <div className="space-y-4">
      <VersionFlowBar vf={vf} />
      <BuildDetails vf={vf} />
    </div>
  );
}
