import { useEffect, useState } from 'react';
import { Badge, Empty, Rows, Unavailable, cn } from '@/components/ui';
import { DiffViewer } from '@/components/DiffViewer';
import { fmtDateTime } from '@/lib/format';
import { usePolicyHistory } from '@/lib/api';
import { RotateCcw } from 'lucide-react';
import { Fill, Scroll } from '@/components/layout';
import { BTN, useStartDraft } from '../edit/DraftsPanel';
import { startRestore } from '../edit/start';

/** History: this policy's block in each saved config version, and what changed from the version before. */
export function HistoryTab({ i, policyId = null }: { i: number; /** Set in local edit mode: enables Restore as draft. */ policyId?: string | null }) {
  const q = usePolicyHistory(i);
  const start = useStartDraft();
  const entries = q.data?.entries ?? [];
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => { if (!sel && entries.length) setSel((entries.find((e) => e.changed) ?? entries[0]).versionId); }, [entries, sel]);
  if (q.error) return <Unavailable title="History unavailable" message="The config bucket's versions couldn't be read." />;
  if (!q.data) return <Rows n={5} />;
  if (!entries.length) return <Empty title="No saved versions" detail={q.data.source ? 'The config bucket has no versions of gateway.yaml yet.' : 'CONFIG_S3_URI isn\'t set, so there is no version history.'} />;
  const cur = entries.find((e) => e.versionId === sel) ?? entries[0];
  const idx = entries.indexOf(cur);
  const prev = entries[idx + 1];
  // Versions and the selected version's changes each scroll in their own pane.
  return (
    <Fill className="pt-1">
    <div className="grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[380px_minmax(0,1fr)]">
      <Scroll label="Versions" className="panel">
        <ul role="listbox" aria-label="Versions" className="divide-y divide-line/60">
          {entries.map((e) => (
            <li key={e.versionId} role="option" aria-selected={e.versionId === cur.versionId}>
              <button type="button" onClick={() => setSel(e.versionId)} className={cn('w-full px-4 py-2.5 text-left', e.versionId === cur.versionId ? 'bg-accent/10' : 'hover:bg-panel-2/50')}>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-fg">{e.hash12}</span>
                  {e.running && <Badge sev="ok">running</Badge>}
                  {!e.present ? <Badge sev="off">policy not in this version</Badge> : e.changed ? <Badge sev="info">+{e.added} −{e.removed}</Badge> : <Badge sev="off">no change</Badge>}
                </div>
                <div className="mt-0.5 text-xs text-fg-3">{fmtDateTime(e.deployedAt ?? e.uploadedAt)}{e.imageTag ? ` · ${e.imageTag}` : ''}</div>
              </button>
            </li>
          ))}
        </ul>
      </Scroll>
      <Scroll label="Changes in this version" className="space-y-2 lg:pr-1">
        <div className="text-sm text-fg-2">{prev ? <>Changes in <span className="font-mono">{cur.hash12}</span> since <span className="font-mono">{prev.hash12}</span></> : <>First saved version: <span className="font-mono">{cur.hash12}</span></>}</div>
        {cur.changed
          ? <DiffViewer loading={false} error={null} diff={{ a: prev?.hash12 ?? 'none', b: cur.hash12, added: cur.added, removed: cur.removed, lines: cur.lines }} />
          : <Empty title="This policy didn't change in this version" detail="Other parts of gateway.yaml did." />}
        {policyId && cur.present && !cur.running && (
          <div className="flex items-center gap-3">
            <button type="button" className={BTN} disabled={!!start.busy} onClick={() => start.run('restore', () => startRestore(cur.versionId, policyId), 'access')}><RotateCcw size={13} aria-hidden /> Restore this version as a draft</button>
            <span className="text-xs text-fg-3">Opens a draft with this policy as it was in {cur.hash12}. Nothing changes until you publish.</span>
            {start.err && <span role="alert" className="text-xs text-bad">{start.err}</span>}
          </div>
        )}
        <p className="text-xs text-fg-3">{q.data.note}</p>
      </Scroll>
    </div>
    </Fill>
  );
}
