// Review (steps 2–3 of the change flow): the gateway check first, then what changes (by setting), what blocks, who
// moves policy, what each client receives, and the exact gateway.yaml diff. Saving writes a new S3 version of
// gateway.yaml (managed editing) or local files (local editing), after a confirm dialog; building and deploying
// follow on the same screen (SavedFlow) or on Deployment.
import { useState, type ReactNode } from 'react';
import { CheckCircle2, Loader2, Play } from 'lucide-react';
import type { Change } from '@shared/policyEdit';
import { Badge, CopyBtn, Panel, Rows } from '@/components/ui';
import { DiffViewer } from '@/components/DiffViewer';
import { confirmAction } from '@/components/feedback';
import { FLOW_BTN, FLOW_PRIMARY, FlowBar, type FlowBarProps, type FlowStep } from '@/components/flow/FlowBar';
import { draftErrorMessage, publishDraft, useDraftDiff, useEditMode, useInvalidateAfterPublish, type CheckIssue, type DraftDiff, type DraftView, type LocalPublishResult, type PublishResult } from '@/lib/drafts';
import { controlForKey, fmtValue } from './model';
import { LintList } from './sections';
import { CheckCard, useGatewayCheck } from './GatewayCheck';
import { configPath } from '../controls';

const KIND: Record<Change['kind'], string> = { added: 'New policy', removed: 'Deleted', moved: 'Order changed', set: 'Set', unset: 'Removed', changed: 'Changed' };
const KIND_PLAIN: Record<Change['kind'], string> = { ...KIND, added: 'Added' };
/** Groups whose entries aren't policies (catalog and telemetry drafts): plain labels, values shown as-is. */
const PLAIN_GROUPS = new Set(['Destinations', 'Resource attributes']);

export function ChangeList({ changes }: { changes: Change[] }) {
  if (!changes.length) return <p className="text-sm text-fg-3">No changes yet. This draft matches what's published.</p>;
  const by = new Map<string, Change[]>();
  for (const c of changes) by.set(c.policy, [...(by.get(c.policy) ?? []), c]);
  return (
    <div className="space-y-3">
      {[...by.entries()].map(([policy, cs]) => (
        <div key={policy}>
          <div className="mb-1 text-sm font-semibold text-fg">{policy === '(order)' ? 'Evaluation order' : policy}</div>
          <ul className="divide-y divide-line/60 rounded-ctl border border-line text-sm">
            {cs.map((c, k) => {
              const plain = PLAIN_GROUPS.has(policy);
              const ctl = plain ? undefined : controlForKey(c.key);
              const label = plain ? (c.key?.replace(/^forward_to\.?/, '') || 'destination') : c.key === 'order' ? 'Order' : c.key === 'name' ? 'Name' : c.key?.startsWith('match') ? 'Assignment' : ctl?.label ?? c.key;
              if (plain) return (
                <li key={k} className="grid grid-cols-[120px_minmax(0,1fr)] gap-3 px-3 py-1.5">
                  <Badge className="self-start justify-self-start" sev={c.kind === 'removed' || c.kind === 'unset' ? 'warn' : 'info'}>{KIND_PLAIN[c.kind]}</Badge>
                  <span className="min-w-0 break-words text-fg-2">
                    {c.kind === 'added' || c.kind === 'set' ? <span className="font-mono text-fg">{c.kind === 'set' ? `${label} = ` : ''}{c.after === '' ? <span className="text-fg-3">(empty URL)</span> : fmtValue(c.after)}</span>
                      : c.kind === 'removed' || c.kind === 'unset' ? <span className="font-mono text-fg-3 line-through decoration-fg-3/50">{c.kind === 'unset' ? `${label} = ` : ''}{fmtValue(c.before)}</span>
                      : <><span className="font-mono text-fg">{label}</span>: <span className="text-fg-3 line-through decoration-fg-3/50">{fmtValue(c.before)}</span>{' → '}<span className="text-fg">{fmtValue(c.after)}</span></>}
                  </span>
                </li>
              );
              return (
                <li key={k} className="grid grid-cols-[120px_200px_minmax(0,1fr)] gap-3 px-3 py-1.5">
                  <Badge className="self-start justify-self-start" sev={c.kind === 'removed' || c.kind === 'unset' ? 'warn' : 'info'}>{KIND[c.kind]}</Badge>
                  <span className="text-fg">{c.kind === 'added' || c.kind === 'removed' ? '' : label}<span className="block font-mono text-xs text-fg-3">{c.kind === 'added' || c.kind === 'removed' || c.key === 'order' || !c.key ? '' : configPath(c.key)}</span></span>
                  <span className="min-w-0 break-words text-fg-2">
                    {c.kind === 'moved' ? <>{(c.after as string[]).join(' → ')}</>
                      : c.kind === 'added' ? 'Added above the base'
                      : c.kind === 'removed' ? 'Its people fall through to the next matching policy'
                      : <><span className="text-fg-3 line-through decoration-fg-3/50">{fmtValue(c.before)}</span>{' → '}<span className="text-fg">{fmtValue(c.after)}</span></>}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** What a local publish wrote, with the deploy and undo commands. `bare`: without the success line and Done (SavedFlow's bar has them). Managed saves carry on in SavedFlow. */
export function PublishedResult({ r, onDone, bare }: { r: LocalPublishResult; onDone: () => void; bare?: boolean }) {
  const cmds = r.deploy.commands.join('\n');
  return (
    <div className="space-y-4">
      {!bare && <div className="flex items-start gap-3 rounded-card border border-line border-l-[3px] border-l-ok bg-panel px-4 py-3">
        <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-ok" aria-hidden />
        <div className="space-y-1 text-sm">
          <div className="font-semibold text-fg">Published locally: {r.title}</div>
          <p className="text-fg-2">{r.deploy.note}</p>
        </div>
      </div>}
      {bare && <p className="text-sm text-fg-2">Published locally: {r.title}. {r.deploy.note}</p>}
      <Panel title="Files written">
        <ul className="space-y-1 text-sm">
          <li><span className="text-fg-3">gateway.yaml</span> <span className="font-mono text-xs break-all">{r.files.config}</span></li>
          <li><span className="text-fg-3">Template</span> {r.files.template.written ? <span className="font-mono text-xs break-all">{r.files.template.file}</span> : <span className="text-warn">not updated: {r.files.template.reason}</span>}</li>
          <li><span className="text-fg-3">Backup</span> <span className="font-mono text-xs break-all">{r.backup}</span></li>
        </ul>
      </Panel>
      <Panel title="Deploy when you're ready" right={<CopyBtn text={cmds} />}>
        <pre className="overflow-x-auto rounded-ctl bg-panel-2 px-3 py-2 font-mono text-xs leading-5">{cmds}</pre>
        <p className="mt-2 text-xs text-fg-3">The Admin Center doesn't deploy. Run your usual deploy from the gateway's cdk folder.</p>
      </Panel>
      <Panel title="Undo this publish" right={<CopyBtn text={r.deploy.undo} />}>
        <pre className="overflow-x-auto rounded-ctl bg-panel-2 px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap break-all">{r.deploy.undo}</pre>
      </Panel>
      {!bare && <button type="button" onClick={onDone} className="rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg">Done</button>}
    </div>
  );
}

/** A draft that changes whether Claude Desktop sessions get the policy's Claude Code settings (serve_to_desktop). */
function SessionsRow({ policy, s }: { policy: string; s: NonNullable<DraftDiff['clients'][number]['desktopSessions']> }) {
  const state = (served: boolean) => <Badge sev={served ? 'ok' : 'warn'}>{served ? 'Sent' : 'Not sent'}</Badge>;
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 text-sm">
      <span><span className="font-medium text-fg">{policy}</span> <span className="text-fg-3">· Claude Desktop Cowork (/managed/settings)</span></span>
      <span className="flex items-center gap-2 text-fg-3">{s.gatewayVersion && <span className="text-xs">gateway {s.gatewayVersion}</span>}{state(s.before)}<span aria-hidden>→</span><span className="sr-only">becomes</span>{state(s.after)}</span>
    </li>
  );
}

export interface ReviewFlowOpts {
  onPublished: (r: PublishResult) => void;
  /** "← Back to editing" (the editors' own sections). */
  onBack?: () => void;
  /** Publishing started / ended: the caller locks leaving while it runs. */
  onBusy?: (busy: boolean) => void;
  /** Open the setting a gateway issue points at (falls back to onBack). */
  onGoTo?: (i: CheckIssue) => void;
  /** Open the first draft error (falls back to onBack). */
  onFixErrors?: () => void;
  /** Off while the editor shows a section: nothing is read for the review until it opens. */
  active?: boolean;
}

/**
 * Review's state: the gateway check, the save, and the flow bar for steps 1–5. The editors render the bar where their
 * save bar was (DraftEditor above its sections, Catalog/Telemetry on top of Review) and ReviewBody under it.
 */
export function useReviewFlow(v: DraftView | null, { onPublished, onBack, onBusy, onGoTo, onFixErrors, active = true }: ReviewFlowOpts) {
  const diff = useDraftDiff(v?.draft.id ?? null, v?.draft.version, active && !!v);
  const refresh = useInvalidateAfterPublish();
  const edit = useEditMode();
  const check = useGatewayCheck(v, active);
  const [busy, setBusy] = useState(false);
  const lints = v?.lints ?? [];
  const errors = lints.filter((l) => l.severity === 'error'), warnings = lints.filter((l) => l.severity === 'warning');
  const managed = (diff.data?.mode ?? edit.mode) === 'managed';
  const gatewayVersion = edit.meta?.buildVersion ?? edit.meta?.gatewayVersion ?? null;
  const goTo = onGoTo ?? (onBack ? () => onBack() : undefined);
  const nChanges = v?.changes.length ?? 0;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

  const publish = async () => {
    if (!v || busy) return;
    let result: PublishResult | null = null;
    const ok = await confirmAction({
      title: managed ? 'Save a new version of gateway.yaml?' : 'Publish this draft locally?',
      body: managed
        ? <><p>The gateway keeps running its current image until this version is built and deployed.</p><p>It's saved only if no one saved a version since this draft started.</p></>
        : <><p>Rewrites gateway.yaml and the template on this machine, with a backup of both.</p><p>The gateway changes only after you deploy.</p></>,
      confirmLabel: managed ? 'Save new version' : 'Publish locally', busyLabel: managed ? 'Saving…' : 'Publishing…',
      run: async () => {
        setBusy(true); onBusy?.(true);
        try { result = await publishDraft(v.draft.id, v.draft.version); await refresh(); }
        catch (e) { throw new Error(draftErrorMessage(e)); }
        finally { setBusy(false); onBusy?.(false); }
      },
    });
    if (ok && result) onPublished(result);
  };

  /* ───── the bar ───── */
  const r = check.r;
  const saveLabel = managed ? 'Save version' : 'Publish locally';
  const later = managed ? '—' : 'from your shell';
  const back = onBack && <button key="back" type="button" className={FLOW_BTN} disabled={busy || check.running} onClick={onBack}>← Back to editing</button>;
  let s1: FlowStep = { label: 'Edit', state: 'done', sub: v ? `${plural(nChanges, 'change')} · v${v.draft.version}` : undefined };
  let s2: FlowStep = { label: 'Gateway check', state: 'todo', sub: 'needs a pass' };
  let s3: FlowStep = { label: saveLabel, state: 'todo', sub: managed ? 'not saved' : 'not published' };
  let kicker: ReactNode = null, message: ReactNode = null, actions: ReactNode = back, tone: FlowBarProps['tone'] = 'plain';
  if (!v) message = 'Reading the draft…';
  else if (errors.length) {
    s1 = { ...s1, state: 'failed', sub: plural(errors.length, 'error') };
    s2 = { ...s2, sub: 'blocked' };
    tone = 'bad';
    message = <><b className="text-fg">{plural(errors.length, 'error')}.</b> Fix {errors.length === 1 ? 'it' : 'them'} before the gateway check can run.</>;
    actions = (onFixErrors ?? onBack) && <button type="button" className={FLOW_PRIMARY} onClick={onFixErrors ?? onBack}>{onFixErrors ? 'Go to first error →' : '← Back to editing'}</button>;
  } else if (v.held) {
    s1 = { ...s1, state: 'current', sub: 'read-only' };
    message = <><b className="text-fg">Read-only.</b> {v.held.email} is editing this draft.</>;
  } else if (v.stale) {
    s1 = { ...s1, state: 'current', sub: 'needs update' };
    tone = 'warn';
    message = <><b className="text-fg">Someone saved a newer version since this draft started.</b> Update the draft to bring their changes in; saving stays off until then.</>;
  } else if (!nChanges) {
    s1 = { ...s1, state: 'current', sub: 'no changes' };
    message = <><b className="text-fg">No changes yet.</b> This draft matches what's saved, so there's nothing to check or save.</>;
  } else if (check.running || r?.status === 'running') {
    s2 = { ...s2, state: 'running', sub: check.running ? `checking · ${check.elapsed} s` : 'checking' };
    message = <><b className="text-fg">Checking…</b> {check.running ? 'booting the gateway on this file.' : r?.message ?? 'running in the Admin Center\'s build project.'}</>;
    actions = <>{onBack && <button type="button" className={FLOW_BTN} disabled onClick={onBack}>← Back to editing</button>}<button type="button" className={FLOW_PRIMARY} disabled><Loader2 size={14} className="animate-spin" aria-hidden />Checking…{check.running ? ` ${check.elapsed} s` : ''}</button></>;
  } else if (check.err || r?.status === 'error') {
    s2 = { ...s2, state: 'failed', sub: 'didn\'t run' };
    tone = 'warn';
    message = <><b className="text-fg">The check didn't run.</b> {check.err ?? r?.message}</>;
    actions = <>{back}<button type="button" className={FLOW_PRIMARY} onClick={() => { void check.run(); }}><Play size={13} aria-hidden />Run again</button></>;
  } else if (r?.status === 'rejected') {
    const first = r.issues.find((i) => i.policyIndex !== null);
    s2 = { ...s2, state: 'failed', sub: `rejected${r.issues.length ? ` · ${plural(r.issues.length, 'issue')}` : ''}` };
    tone = 'bad';
    message = <><b className="text-bad">The gateway rejected this config.</b> Fix the setting, then check again.</>;
    actions = <><button type="button" className={FLOW_BTN} onClick={() => { void check.run(); }}>Run again</button>{goTo && first ? <button type="button" className={FLOW_PRIMARY} onClick={() => goTo(first)}>Go to the setting →</button> : back}</>;
  } else if (r?.status === 'passed') {
    s2 = { ...s2, state: 'done', sub: `passed · ${(r.ms / 1000).toFixed(0)} s` };
    s3 = { ...s3, state: busy ? 'running' : 'current' };
    kicker = 'Step 3 of 5';
    message = managed
      ? <><b className="text-fg">Save it as a new version of gateway.yaml.</b> Nothing changes for people until it's built and deployed.</>
      : <><b className="text-fg">Publish it locally.</b> Rewrites gateway.yaml and the template on this machine; you deploy from your shell.</>;
    actions = <>{back}<button type="button" className={FLOW_PRIMARY} disabled={busy} onClick={() => { void publish(); }}>{busy ? (managed ? 'Saving…' : 'Publishing…') : managed ? 'Save new version…' : 'Publish locally…'}</button></>;
  } else {
    s2 = { ...s2, state: 'current', sub: check.q.isLoading ? 'reading…' : 'not run yet' };
    kicker = 'Step 2 of 5';
    message = <><b className="text-fg">Run the gateway check.</b> It boots {gatewayVersion ? `gateway ${gatewayVersion}` : 'the gateway'} on this exact file; saving needs a pass.</>;
    actions = <>{back}<button type="button" className={FLOW_PRIMARY} disabled={check.q.isLoading} onClick={() => { void check.run(); }}><Play size={13} aria-hidden />Run gateway check</button></>;
  }
  const bar: FlowBarProps = {
    steps: [s1, s2, s3, { label: 'Build image', state: 'todo', sub: later }, { label: 'Deploy', state: 'todo', sub: later }],
    kicker, message, actions, tone,
  };
  return { v, diff, check, managed, errors, warnings, busy, publish, bar, goTo };
}
export type ReviewFlow = ReturnType<typeof useReviewFlow>;

/** Everything Review shows under the bar: the check first (step 2), then what the save would change. */
export function ReviewBody({ rf }: { rf: ReviewFlow }) {
  const { v, diff, check, errors, warnings, managed, goTo } = rf;
  const [open, setOpen] = useState<string | null>(null);
  if (!v) return <Rows n={6} />;
  const d = diff.data;
  return (
    <div className="space-y-4">
      <div><h2 className="text-md font-semibold text-fg">Review and save</h2><p className="text-xs text-fg-3">{v.changes.length} change{v.changes.length === 1 ? '' : 's'} · {errors.length} error{errors.length === 1 ? '' : 's'} · {warnings.length} warning{warnings.length === 1 ? '' : 's'}</p></div>

      {errors.length > 0 && <Panel title="Fix before publishing"><LintList lints={[...errors, ...warnings]} /></Panel>}
      {errors.length === 0 && <CheckCard v={v} c={check} onGoTo={goTo} />}
      {errors.length === 0 && warnings.length > 0 && <Panel title="Warnings"><LintList lints={warnings} /></Panel>}

      <Panel title="What changes"><ChangeList changes={v.changes} /></Panel>

      <div className={`grid gap-4 ${v.draft.kind === 'policies' ? 'xl:grid-cols-2' : ''}`}>
        {v.draft.kind === 'policies' && <Panel title="Who moves policy">
          {!d ? <Rows n={2} /> : !d.impact.available ? <p className="text-sm text-fg-3">Unavailable: {d.impact.reason}</p> : (
            <div className="space-y-2 text-sm">
              {d.impact.moves.length === 0 ? <p className="text-fg-2">No one changes policy. {d.impact.people} {d.impact.people === 1 ? 'person' : 'people'} checked against the directory.</p> : (
                <ul className="divide-y divide-line/60">{d.impact.moves.map((m, k) => <li key={k} className="flex justify-between gap-2 py-1"><span className="text-fg">{m.email ?? 'unknown'}</span><span className="text-fg-2">{m.from} → <span className="text-fg">{m.to}</span></span></li>)}</ul>
              )}
              {d.impact.reason && <p className="text-xs text-fg-3">{d.impact.reason}</p>}
            </div>
          )}
        </Panel>}
        <Panel title="Where it's written">
          {!d ? <Rows n={2} /> : (
            <ul className="space-y-1.5 text-sm">
              <li><span className="text-fg-3">gateway.yaml</span> <span className="font-mono text-xs break-all">{d.files.config}</span> <Badge sev="info">+{d.yaml.added} −{d.yaml.removed}</Badge></li>
              <li><span className="text-fg-3">Template</span> {d.files.template.ok ? <><span className="font-mono text-xs break-all">{d.files.template.file}</span> <Badge sev="ok">updated too</Badge></> : <span className="text-warn">won't be updated: {d.files.template.reason}</span>}</li>
              <li className="text-xs text-fg-3">{managed ? 'Saved as a new version of gateway.yaml in the config bucket, only if no one saved one since this draft\'s base. Nothing else in AWS changes.' : 'A backup of both files is kept under .local/published. Nothing is sent to AWS.'}</li>
            </ul>
          )}
        </Panel>
      </div>

      <Panel title="What clients receive" pad={false}>
        {!d ? <div className="p-4"><Rows n={3} /></div> : d.clients.length === 0 ? <p className="px-4 py-3 text-sm text-fg-3">No client payload changes.</p> : (
          <ul className="divide-y divide-line/60">
            {d.clients.map((c) => [...(['desktop', 'code'] as const).map((kind) => {
              const part = c[kind]; const id = `${c.policy}|${kind}`;
              if (!part.added && !part.removed) return null;
              return (
                <li key={id}>
                  <button type="button" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)} className="flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-sm hover:bg-panel-2/50">
                    <span><span className="font-medium text-fg">{c.policy}</span> <span className="text-fg-3">· {kind === 'desktop' ? 'Claude Desktop (/user/bootstrap)' : 'Claude Code (/managed/settings)'}</span></span>
                    <span className="flex items-center gap-2">{c.status !== 'changed' && <Badge sev="off">{c.status}</Badge>}<Badge sev="info">+{part.added} −{part.removed}</Badge></span>
                  </button>
                  {open === id && <div className="px-4 pb-3"><DiffViewer loading={false} error={null} diff={{ a: 'published', b: 'draft', added: part.added, removed: part.removed, lines: part.lines }} /></div>}
                </li>
              );
            }), c.desktopSessions && <SessionsRow key={`${c.policy}|sessions`} policy={c.policy} s={c.desktopSessions} />])}
          </ul>
        )}
        {d && <p className="border-t border-line px-4 py-2 text-xs text-fg-3">{d.note}</p>}
      </Panel>

      <Panel title="gateway.yaml diff">
        <DiffViewer loading={diff.isLoading} error={diff.error} diff={d ? { a: 'published', b: 'draft', added: d.yaml.added, removed: d.yaml.removed, lines: d.yaml.lines } : undefined} />
      </Panel>
    </div>
  );
}

/**
 * Review for editors without a section list (catalog, telemetry, tests): the flow bar pinned on top, the body under it.
 * DraftEditor uses useReviewFlow + ReviewBody directly so its bar sits above its section list.
 */
export function Review({ v, onPublished, onBack, onBusy }: { v: DraftView; onPublished: (r: PublishResult) => void; onBack?: () => void; onBusy?: (busy: boolean) => void }) {
  const rf = useReviewFlow(v, { onPublished, onBack, onBusy });
  return (
    <div className="space-y-4">
      <FlowBar {...rf.bar} className="sticky top-0 z-20" />
      <ReviewBody rf={rf} />
    </div>
  );
}
