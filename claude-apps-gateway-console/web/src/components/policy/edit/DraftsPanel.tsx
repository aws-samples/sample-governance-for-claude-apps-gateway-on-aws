import { useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { FileUp } from 'lucide-react';
import { Badge, Panel, cn } from '@/components/ui';
import { discardWithConfirm, draftErrorMessage, useDraftCheck, useDrafts, useEditMode, type DraftKind, type DraftSummary, type DraftView } from '@/lib/drafts';
import { ago } from '@/lib/format';
import { keepRange } from '@/shell/nav';
import { parsePolicyYaml, startImport } from './start';

export const BTN = 'inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
export const PRIMARY = 'inline-flex items-center gap-1.5 rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50';
export const draftHref = (id: string, section?: string) => `/access/policies/drafts/${id}${section ? `#${section}` : ''}`;

/** Run a "start a draft" action, then open the editor. Errors show next to the button. */
export function useStartDraft() {
  const navigate = useNavigate();
  const { search } = useLocation();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (label: string, fn: () => Promise<DraftView>, section?: string) => {
    setBusy(label); setErr(null);
    try { const v = await fn(); qc.setQueryData(['draft', v.draft.id], v); qc.invalidateQueries({ queryKey: ['drafts'] }); navigate(keepRange(draftHref(v.draft.id, section), search)); }
    catch (e) { setErr(draftErrorMessage(e)); }
    finally { setBusy(null); }
  };
  return { run, busy, err };
}

/** Import an exported policy YAML as a new draft. */
export function ImportButton({ disabled }: { disabled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const { run, busy, err } = useStartDraft();
  const [parseErr, setParseErr] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-col items-end">
      <button type="button" className={BTN} disabled={disabled || !!busy} onClick={() => ref.current?.click()}><FileUp size={13} aria-hidden /> Import</button>
      <input ref={ref} type="file" accept=".yaml,.yml,text/yaml" className="sr-only" aria-label="Import policy YAML" onChange={async (e) => {
        const f = e.target.files?.[0]; e.target.value = ''; if (!f) return;
        try { const p = parsePolicyYaml(await f.text()); setParseErr(null); await run('import', () => startImport(p), 'basics'); }
        catch (x) { setParseErr((x as Error).message); }
      }} />
      {(parseErr || err) && <span role="alert" className="mt-1 max-w-xs text-right text-xs text-bad">{parseErr ?? err}</span>}
    </span>
  );
}

/** Where a draft is in the change flow, from its stored gateway check for its current version. */
function DraftStatus({ d }: { d: DraftSummary }) {
  const c = useDraftCheck(d.id, d.version, !d.errors && !d.stale && d.changes > 0);
  if (d.errors > 0) return <Badge sev="bad">{d.errors} error{d.errors === 1 ? '' : 's'}</Badge>;
  if (d.stale) return <Badge sev="warn">needs update</Badge>;
  if (!d.changes) return <Badge sev="off">no changes</Badge>;
  const r = c.data?.result;
  if (r?.status === 'passed') return <Badge sev="ok">check passed · ready to save</Badge>;
  if (r?.status === 'rejected') return <Badge sev="bad">check rejected</Badge>;
  if (r?.status === 'running') return <Badge sev="info">checking</Badge>;
  return <Badge sev="off">{c.isLoading ? '…' : 'not checked'}</Badge>;
}

/** Open drafts, newest first, each with where it is in the flow and a way back in. */
export function DraftsPanel({ kind = 'policies', className }: { kind?: DraftKind; className?: string }) {
  const q = useDrafts(kind);
  const qc = useQueryClient();
  const { search } = useLocation();
  const { mode } = useEditMode();
  const drafts = q.data?.drafts ?? [];
  if (!drafts.length) return null;
  return (
    <Panel className={className} title={`Drafts (${drafts.length})`} subtitle={mode === 'managed' ? 'In the config bucket · live only after save, build, deploy' : 'On this machine · live only after publish and deploy'} pad={false}>
      <ul className="divide-y divide-line/60">
        {drafts.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
            <span className="min-w-0 flex-1">
              <Link to={keepRange(draftHref(d.id), search)} className="font-medium text-fg hover:text-accent">{d.title}</Link>
              <span className="block text-xs text-fg-3">{d.author} · edited {ago(d.updatedAt)} · {d.changes} change{d.changes === 1 ? '' : 's'}</span>
            </span>
            {d.held && <Badge sev="info">open elsewhere</Badge>}
            <DraftStatus d={d} />
            <Link to={keepRange(draftHref(d.id), search)} className={BTN} aria-label={`Continue ${d.title}`}>Continue →</Link>
            <button type="button" className={cn('text-xs text-fg-3 hover:text-bad')} onClick={() => { void discardWithConfirm(qc, d, kind === 'catalog' ? 'catalog draft' : kind === 'telemetry' ? 'telemetry draft' : 'draft'); }}>Discard</button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
