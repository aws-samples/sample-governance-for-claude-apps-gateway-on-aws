import { useState } from 'react';
import { Seg } from '@/components/ui';
import { Fill, Scroll } from '@/components/layout';
import { DiffViewer } from '@/components/DiffViewer';
import { usePreviewDiff } from '@/lib/api';
import { Preview } from '../Preview';

/** What clients receive: the derived payload per client, in full or as a diff against the base. */
export function ClientsTab({ i, isBase }: { i: number; isBase: boolean }) {
  const [kind, setKind] = useState<'desktop' | 'code'>('desktop');
  const [mode, setMode] = useState<'full' | 'diff'>('full');
  const diff = usePreviewDiff(i, kind, mode === 'diff' && !isBase);
  // The client switch stays in view; the payload scrolls in its own pane.
  return (
    <Fill mode="max" className="space-y-3 pt-1">
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <Seg ariaLabel="Client" value={kind} onChange={setKind} options={[{ id: 'desktop', label: 'Claude Desktop · /user/bootstrap' }, { id: 'code', label: 'Claude Code · /managed/settings' }]} />
        <Seg ariaLabel="View" value={isBase ? 'full' : mode} onChange={(v) => !isBase && setMode(v)} options={[{ id: 'full', label: 'Full' }, { id: 'diff', label: 'Diff vs base' }]} />
        {isBase && <span id="diff-reason" className="text-xs text-fg-3">Diff vs base isn't available on the base itself.</span>}
      </div>
      <Scroll label="Client payload" className="lg:pr-1">
        {mode === 'diff' && !isBase ? (
          <DiffViewer loading={diff.isLoading} error={diff.error}
            diff={diff.data ? { a: 'base', b: 'this policy', added: diff.data.added ?? 0, removed: diff.data.removed ?? 0, lines: diff.data.lines } : undefined} />
        ) : (
          <Preview key={kind} i={i} kind={kind} defaultOpen />
        )}
      </Scroll>
      <p className="shrink-0 text-xs text-fg-3">
        Derived from gateway.yaml the way the gateway builds it; the live response needs a user's token.
        {' '}<span className="font-mono">bootstrapUrl</span>, <span className="font-mono">forceLoginMethod</span>, <span className="font-mono">forceLoginGatewayUrl</span> and proxy keys come from MDM, not this policy.
      </p>
    </Fill>
  );
}
