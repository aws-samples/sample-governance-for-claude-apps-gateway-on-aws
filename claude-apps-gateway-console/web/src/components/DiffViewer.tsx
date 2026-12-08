import { useMemo, useState } from 'react';
import type { ConfigDiffResp, DiffLine } from '@/lib/api';
import { cn, Empty, Pills, Skeleton } from '@/components/ui';
import { short } from '@/lib/format';
import { useInPane } from '@/lib/useFillHeight';

type View = 'all' | 'changes';
type Row = { kind: 'line'; line: DiffLine; key: number } | { kind: 'gap'; hidden: number; key: number };

const CONTEXT = 3;

/** Keep only lines within CONTEXT of a +/- line, inserting a gap row between kept blocks. */
function collapse(lines: DiffLine[]): Row[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((ln, i) => {
    if (ln.t === ' ') return;
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(lines.length - 1, i + CONTEXT); j++) keep[j] = true;
  });
  const out: Row[] = [];
  let hidden = 0;
  lines.forEach((ln, i) => {
    if (keep[i]) {
      if (hidden > 0) { out.push({ kind: 'gap', hidden, key: -i }); hidden = 0; }
      out.push({ kind: 'line', line: ln, key: i });
    } else hidden++;
  });
  if (hidden > 0) out.push({ kind: 'gap', hidden, key: -lines.length - 1 });
  return out;
}

export function DiffViewer({ diff, loading, error }: { diff?: ConfigDiffResp; loading: boolean; error: unknown }) {
  const [view, setView] = useState<View>('changes');
  const inPane = useInPane();
  const rows = useMemo<Row[]>(() => {
    if (!diff) return [];
    return view === 'all' ? diff.lines.map((line, i) => ({ kind: 'line', line, key: i })) : collapse(diff.lines);
  }, [diff, view]);

  if (error) return <Empty title="Diff unavailable" />;
  if (loading || !diff) return <Skeleton h={320} />;
  if (diff.added === 0 && diff.removed === 0) return <Empty title="No changes between these versions" />;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 text-sm">
          <span className="text-ok tabular-nums font-medium">+{diff.added}</span>
          <span className="text-bad tabular-nums font-medium">−{diff.removed}</span>
          <span className="font-mono text-fg-3">{short(diff.a, 8)} → {short(diff.b, 8)}</span>
          <span className="text-fg-3">{diff.lines.length} lines</span>
        </div>
        <Pills<View> options={[{ id: 'all', label: 'All lines' }, { id: 'changes', label: `Changes ±${CONTEXT}` }]} value={view} onChange={setView} ariaLabel="Diff view" />
      </div>
      <div role="table" aria-label="Unified diff" className={`${inPane ? '' : 'max-h-[640px] '}overflow-auto rounded-ctl border border-line bg-panel-2 font-mono text-xs leading-[1.5] py-1`}>
        {rows.map((r) =>
          r.kind === 'gap' ? (
            <div key={r.key} role="row" className="grid grid-cols-[2.5rem_2.5rem_1rem_1fr] px-2 text-fg-3 bg-panel-2/40 border-y border-line/60 my-0.5">
              <span aria-hidden className="text-right pr-1 select-none">⋯</span>
              <span aria-hidden className="text-right pr-1 select-none">⋯</span>
              <span aria-hidden className="select-none" />
              <span role="cell" className="italic">⋯ {r.hidden} unchanged {r.hidden === 1 ? 'line' : 'lines'}</span>
            </div>
          ) : (
            <div key={r.key} role="row" className={cn('grid grid-cols-[2.5rem_2.5rem_1rem_1fr] px-2', r.line.t === '+' && 'bg-ok/10 text-ok', r.line.t === '-' && 'bg-bad/10 text-bad', r.line.t === ' ' && 'text-fg-2')}>
              <span aria-hidden className="text-right pr-1 text-fg-3 select-none tabular-nums">{r.line.an ?? ''}</span>
              <span aria-hidden className="text-right pr-1 text-fg-3 select-none tabular-nums">{r.line.bn ?? ''}</span>
              <span aria-hidden className="select-none">{r.line.t.trim()}</span>
              <span role="cell" className="whitespace-pre">{r.line.l}</span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}
