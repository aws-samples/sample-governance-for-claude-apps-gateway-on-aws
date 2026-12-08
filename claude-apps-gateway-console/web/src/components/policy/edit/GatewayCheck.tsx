// Gateway check (step 2 of the change flow): runs the draft's exact gateway.yaml on the gateway the service runs now
// and shows the gateway's own verdict. Saving needs a pass for this exact version of the draft.
// useGatewayCheck holds the run; the flow bar's "Run gateway check" and the card below it share it, so the button is
// always where the next step is and the card shows the result (first card in Review).
import { useEffect, useState } from 'react';
import { useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { Panel, cn } from '@/components/ui';
import { draftErrorMessage, runDraftCheck, useDraftCheck, type CheckIssue, type CheckResp, type CheckResult, type DraftView } from '@/lib/drafts';
import { ago } from '@/lib/format';
import { controlForKey } from './model';

const EDGE = { passed: 'border-l-ok', rejected: 'border-l-bad', error: 'border-l-warn', running: 'border-l-accent' } as const;

/** Where an issue points, in the editor's own words ("Everyone (base) · Claude Desktop app → Desktop telemetry"). */
function issueLabel(i: CheckIssue, v: DraftView): string {
  const control = i.block && i.key ? controlForKey(`${i.block}.${i.key}`) : undefined;
  const setting = control ? control.label : i.key ?? i.path;
  if (i.policyIndex === null || v.draft.kind !== 'policies') return setting;
  const p = v.draft.policies[i.policyIndex];
  const policy = p?.name ?? (p && !p.match.groups && !p.match.email_domain ? 'Everyone (base)' : `Policy ${i.policyIndex + 1}`);
  return `${policy} · ${setting}`;
}

/** The gateway's findings, each named in the editor's words with its config path. A warning about the whole file has no path. */
function IssueList({ items, v, onGoTo }: { items: CheckIssue[]; v: DraftView; onGoTo?: (i: CheckIssue) => void }) {
  return (
    <ul className="mt-1.5 space-y-1">{items.map((i, k) => (
      <li key={k}>
        {i.key || i.policyIndex !== null ? <><span className="font-medium text-fg">{issueLabel(i, v)}</span> <span className="text-fg-2">· {i.message}</span></>
          : <span className="text-fg-2">{i.message}</span>}
        {onGoTo && i.policyIndex !== null && <> · <button type="button" className="text-accent" onClick={() => onGoTo(i)}>Go to setting →</button></>}
        {i.path && <div className="font-mono text-xs text-fg-3">{i.path}</div>}
      </li>
    ))}</ul>
  );
}

export interface CheckState {
  q: UseQueryResult<CheckResp>;
  /** The latest result for this exact version (null: never checked, or changed since). */
  r: CheckResult | null;
  /** This tab started a check that hasn't answered yet. */
  running: boolean;
  /** A run that couldn't start (the API refused or failed), word for word. */
  err: string | null;
  passed: boolean;
  /** A check is in progress: this tab's, or one running in the build project. */
  busy: boolean;
  /** Seconds since this tab started the run. */
  elapsed: number;
  run: () => Promise<void>;
  /** The draft matches what's published: nothing to check. */
  nothing: boolean;
}

/** Back-compat: the result for this version and whether it passed. */
export function useCheckState(v: DraftView) {
  const q = useDraftCheck(v.draft.id, v.draft.version);
  return { q, passed: q.data?.result?.status === 'passed' };
}

/** One draft version's gateway check: read the stored result, run it, follow it. `enabled` off: nothing is read. */
export function useGatewayCheck(v: DraftView | null, enabled = true): CheckState {
  const qc = useQueryClient();
  const q = useDraftCheck(v?.draft.id ?? null, v?.draft.version, enabled && !!v);
  const [running, setRunning] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [err, setErr] = useState<string | null>(null);
  // The run's own answer shows at once; the query cache carries it for the save gate.
  const [fresh, setFresh] = useState<{ version: number; resp: CheckResp } | null>(null);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  // A new version of the draft starts with no run error.
  useEffect(() => { setErr(null); }, [v?.draft.version]);
  // The query carries the latest (it polls while a CodeBuild check runs); the run's own answer fills in until it loads.
  const r = q.data?.result ?? (v && fresh?.version === v.draft.version ? fresh.resp.result : null) ?? null;
  const run = async () => {
    if (!v || running) return;
    setRunning(true); setErr(null); setStartedAt(Date.now()); setNow(Date.now());
    try { const out = await runDraftCheck(v.draft.id); setFresh({ version: v.draft.version, resp: out }); qc.setQueryData<CheckResp>(['draft-check', v.draft.id, v.draft.version], out); }
    catch (e) { setErr(draftErrorMessage(e)); }
    finally { setRunning(false); }
  };
  return {
    q, r, running, err, run, passed: r?.status === 'passed', busy: running || r?.status === 'running',
    elapsed: running && startedAt ? Math.max(0, Math.round((now - startedAt) / 1000)) : 0,
    nothing: !v || v.changes.length === 0,
  };
}

/** The check as step 2 of Review: what it does before a run, progress while it runs, the gateway's verdict after. */
export function CheckCard({ v, c, onGoTo, step = 'Step 2 of 5' }: { v: DraftView; c: CheckState; onGoTo?: (i: CheckIssue) => void; step?: string }) {
  const { r, running, err, nothing } = c;
  // `!`: .panel is declared after Tailwind's utilities, so a plain border-l-* would lose to it.
  const edge = running || !r ? (nothing ? '' : '!border-l-[3px] !border-l-accent') : r.status === 'passed' ? '!border-l-[3px] !border-l-ok' : r.status === 'rejected' ? '!border-l-[3px] !border-l-bad' : r.status === 'error' ? '!border-l-[3px] !border-l-warn' : '!border-l-[3px] !border-l-accent';
  return (
    <Panel title="Gateway check" kicker={step} className={edge}
      right={!nothing && r && !c.busy && <button type="button" onClick={() => { void c.run(); }} className="rounded-ctl border border-line bg-panel px-2.5 py-1 text-xs font-medium text-fg hover:bg-panel-2">Run again</button>}>
      <div className="space-y-3 text-sm" aria-live="polite">
        {nothing ? <p className="text-fg-3">Nothing to check: the draft matches what's published.</p>
          : running ? (
            <div className="rounded-ctl border border-line border-l-[3px] border-l-accent px-3 py-2"><b>Checking… {c.elapsed} s</b> <span className="text-fg-2">booting the gateway on this file</span></div>
          ) : err ? <div role="alert" className="rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2"><b>The check didn't run.</b> <span className="text-fg-2">{err}</span></div>
          : !r ? (
            <p className="text-fg-2">{c.q.isLoading ? 'Loading…' : `Not run for this version of the draft (v${v.draft.version}). Saving needs a pass. Boots the gateway on this exact gateway.yaml and shows its verdict.`}</p>
          ) : (
            <div className={cn('rounded-ctl border border-line border-l-[3px] px-3 py-2', EDGE[r.status])}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                {r.status === 'passed' && <><b className="text-ok">Passed</b><span className="text-fg-2">gateway {r.gatewayVersion ?? ''} accepted this config</span></>}
                {r.status === 'rejected' && <><b className="text-bad">Gateway rejected this config</b></>}
                {r.status === 'error' && <><b>The check didn't run.</b><span className="text-fg-2">{r.message}</span></>}
                {r.status === 'running' && <><b>Checking…</b><span className="text-fg-2">{r.message ?? 'running in the Admin Center\'s build project'}</span></>}
              </div>
              {r.status === 'rejected' && (
                <>
                  {r.issues.length > 0 ? <IssueList items={r.issues} v={v} onGoTo={onGoTo} />
                    : <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-xs text-fg-2">{r.message}</pre>}
                </>
              )}
              {(r.status === 'passed' || r.status === 'rejected') && (r.warnings?.length ?? 0) > 0 && (
                <div className="mt-2">
                  <div className="text-xs font-medium text-warn">Gateway warnings ({r.warnings!.length})</div>
                  <IssueList items={r.warnings!} v={v} onGoTo={onGoTo} />
                </div>
              )}
              <div className="mt-1 text-xs text-fg-3">sha <span className="font-mono">{r.sha.slice(0, 12)}</span> · {(r.ms / 1000).toFixed(0)} s · checked {ago(r.at)}{r.image ? <> · image <span className="font-mono">{r.image.split(':').pop()}</span></> : null}</div>
            </div>
          )}
        {!nothing && <p className="text-xs text-fg-3">It doesn't test sign-in, Bedrock access or how Desktop uses a setting.</p>}
        {r && r.log.length > 0 && r.status !== 'passed' && (
          <details className="text-xs"><summary className="cursor-pointer text-fg-3">Gateway log ({r.log.length} lines)</summary>
            <pre className="mt-1 max-h-48 overflow-auto rounded-ctl bg-panel-2 px-2 py-1.5 font-mono leading-5 text-fg-2">{r.log.join('\n')}</pre></details>
        )}
      </div>
    </Panel>
  );
}

/** Back-compat wrapper: the card with its own state (the bar isn't shown). */
export function GatewayCheck({ v, onGoTo }: { v: DraftView; onGoTo?: (i: CheckIssue) => void }) {
  const c = useGatewayCheck(v);
  return <CheckCard v={v} c={c} onGoTo={onGoTo} />;
}
