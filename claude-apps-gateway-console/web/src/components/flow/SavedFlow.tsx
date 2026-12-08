// After a draft is saved (steps 4–5 of the change flow): the flow carries on on the same
// screen. Managed editing: the new version's Build image and Deploy run here, with the same controls as Deployment
// (useVersionFlow), so nobody has to find the version there. A catalog save that added models offers "Offer the new
// model in policies…" first, so one build covers both. Local editing: steps 4–5 happen in your shell; the commands
// are below.
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { useConfigHistory } from '@/lib/api';
import type { PublishResult } from '@/lib/drafts';
import { CopyBtn, Mono, Panel, Rows } from '@/components/ui';
import { BuildDetails, useVersionFlow } from '@/components/BuildPane';
import { PublishedResult } from '@/components/policy/edit/Review';
import { FLOW_BTN, FLOW_PRIMARY, FlowBar, type FlowStep } from './FlowBar';

/** "Offer the new models" between Save and Build (catalog drafts that added models). */
export interface OfferStep { text: ReactNode; label: string; busy: boolean; err: string | null; run: () => void; skip: () => void }

export function SavedFlow({ r, onDone, offer }: { r: PublishResult; onDone: () => void; offer?: OfferStep | null }) {
  const managed = r.mode === 'managed';
  const h = useConfigHistory();
  const e = managed ? h.data?.entries.find((x) => x.versionId === r.versionId) ?? null : null;
  const vf = useVersionFlow(e);
  const sha12 = r.afterSha.slice(0, 12);
  const head: FlowStep[] = [{ label: 'Edit', state: 'done', sub: `${r.changes} change${r.changes === 1 ? '' : 's'}` }, { label: 'Gateway check', state: 'done', sub: 'passed' }];
  const offerActions = offer && <>
    <button type="button" className={FLOW_BTN} disabled={offer.busy} onClick={offer.skip}>{managed ? 'Build without offering' : 'Not now'}</button>
    <button type="button" className={FLOW_PRIMARY} disabled={offer.busy} aria-busy={offer.busy || undefined} onClick={offer.run}>{offer.busy ? 'Opening the policy draft…' : offer.err ? 'Retry' : offer.label}</button>
  </>;

  if (!managed) {
    const steps: FlowStep[] = [...head, { label: 'Publish locally', state: 'done', sub: sha12 }, { label: 'Build image', state: 'todo', sub: 'from your shell' }, { label: 'Deploy', state: 'todo', sub: 'from your shell' }];
    return (
      <div className="space-y-4">
        <FlowBar steps={steps} tone="ok" status
          message={<><b className="text-ok">✓ Published.</b> Live after the next gateway redeploy from your shell: the commands are below.</>}
          actions={offer ? offerActions : <button type="button" className={FLOW_PRIMARY} onClick={onDone}>Done</button>} />
        {offer && <Panel title="Offer the new models"><p className="text-sm text-fg-2">{offer.text}</p>{offer.err && <p role="alert" className="mt-2 text-sm text-bad">{offer.err}</p>}</Panel>}
        <PublishedResult r={r} onDone={onDone} bare />
      </div>
    );
  }

  const steps: FlowStep[] = [...head, ...vf.steps.map((s, i) => (i === 0 ? { ...s, sub: sha12 } : s))];
  const waiting = !e;
  const message = offer ? offer.text : waiting ? (h.error ? 'Saved. The version list couldn\'t be read; build and deploy it on Deployment.' : 'Saved. Reading the new version…') : vf.message;
  const actions = offer ? offerActions : waiting ? <button type="button" className={FLOW_BTN} onClick={onDone}>Done for now</button>
    : vf.done ? <button type="button" className={FLOW_PRIMARY} onClick={onDone}>Done</button>
    : <><button type="button" className={FLOW_BTN} onClick={onDone}>Done for now</button>{vf.actions}</>;
  const deployHref = `/platform/deployment?v=${encodeURIComponent(r.versionId ?? '')}&tab=build`;
  const cmds = r.deploy.commands.join('\n');
  return (
    <div className="space-y-4">
      <FlowBar steps={steps} first={1} kicker={offer || waiting ? null : vf.kicker} message={message} actions={actions} tone={offer ? 'plain' : vf.tone} status className="sticky top-0 z-20" />
      <div className="flex flex-wrap items-start gap-3 rounded-card border border-line border-l-[3px] border-l-ok bg-panel px-4 py-3">
        <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-ok" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1 text-sm">
          <div className="font-semibold text-fg">Saved as a new config version · "{r.title}"</div>
          <p className="text-fg-2">Not running yet{vf.done ? '' : ': build and deploy it below'}. Version <span className="font-mono text-xs break-all">{r.versionId ?? 'unknown'}</span> · sha <span className="font-mono text-xs">{sha12}</span> · by {r.publishedBy}</p>
        </div>
        {r.versionId && <Link to={deployHref} className="shrink-0 text-sm text-accent">Open on Deployment →</Link>}
      </div>
      {offer && (
        <Panel title="Offer the new models">
          <p className="text-sm text-fg-2">Opens a policy draft with them added. That draft runs its own gateway check and save; building its version then covers this catalog change too.</p>
          {offer.err && <p role="alert" className="mt-2 text-sm text-bad">{offer.err}</p>}
        </Panel>
      )}
      <Panel title="Build and deploy">{waiting ? (h.error ? <p className="text-sm text-fg-3">The version list couldn't be read. <Link to={deployHref} className="text-accent">Open Deployment →</Link></p> : <Rows n={4} />) : <BuildDetails vf={vf} />}</Panel>
      <details className="rounded-card border border-line bg-panel px-4 py-3 text-sm">
        <summary className="cursor-pointer text-fg-2">Keep the laptop copy in step</summary>
        <div className="mt-2 space-y-2">
          <div className="flex justify-end"><CopyBtn text={cmds} /></div>
          <pre className="overflow-x-auto rounded-ctl bg-panel-2 px-3 py-2 font-mono text-xs leading-5">{cmds}</pre>
          <p className="text-xs text-fg-3">Only needed before building an image from a laptop: pull-config brings this version into gateway.yaml.template. {r.deploy.note}</p>
          {r.location && <p className="text-xs text-fg-3">gateway.yaml <Mono>{r.location}</Mono></p>}
        </div>
      </details>
    </div>
  );
}
