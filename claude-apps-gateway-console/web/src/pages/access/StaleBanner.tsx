// "Someone published since this draft started": rebase the draft, with a choice for every setting both sides changed.
// Used by the policy draft editor and the catalog editor.
import { useState } from 'react';
import type { Conflict } from '@shared/policyEdit';
import { draftErrorMessage, rebaseDraft, type DraftView } from '@/lib/drafts';
import { controlForKey, fmtValue } from '@/components/policy/edit/model';

const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';

/** Stale draft: someone published first. Shows same-key conflicts with a choice each. */
export function StaleBanner({ id, onRebased, disabled, title = 'Someone published since this draft started.', detail = 'Update the draft to bring in their changes before you publish.', actionLabel = 'Update draft', disabledReason }: {
  id: string; onRebased: (v: DraftView) => void; disabled: boolean;
  /** Catalog wording: "The running catalog changed since this draft started." */
  title?: string; detail?: string; actionLabel?: string; disabledReason?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<Conflict[] | null>(null);
  const [orderConflict, setOrderConflict] = useState(false);
  const [res, setRes] = useState<Record<string, 'mine' | 'theirs' | 'union'>>({});
  const [err, setErr] = useState<string | null>(null);
  const run = async (r: Record<string, 'mine' | 'theirs' | 'union'> = {}) => {
    setBusy(true); setErr(null);
    try {
      const out = await rebaseDraft(id, r);
      if (out.rebased || out.upToDate) { setConflicts(null); onRebased(out as DraftView); }
      else { setConflicts(out.conflicts ?? []); setOrderConflict(!!out.orderConflict); }
    } catch (e) { setErr(draftErrorMessage(e)); } finally { setBusy(false); }
  };
  const all = [...(conflicts ?? []).map((c) => c.key), ...(orderConflict ? ['order'] : [])];
  return (
    <div role="status" className="space-y-2 rounded-card border border-line border-l-[3px] border-l-warn bg-panel px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-fg-2"><span className="font-semibold text-fg">{title}</span>{detail ? ` ${detail}` : ''}</span>
        {!conflicts && <button type="button" className={BTN} disabled={busy || disabled} title={disabled ? disabledReason : undefined} onClick={() => run()}>{busy ? 'Updating…' : actionLabel}</button>}
      </div>
      {err && <p role="alert" className="text-bad">{err}</p>}
      {conflicts && (
        <div className="space-y-2">
          <p className="text-fg-2">You and the other publish changed the same {all.length === 1 ? 'setting' : `${all.length} settings`}. Pick a version for each.</p>
          <ul className="divide-y divide-line/60 rounded-ctl border border-line">
            {conflicts.map((c) => {
              const key = c.key.split('|').pop()!;
              const label = key === '*' ? 'Whole policy (they removed or re-matched it)' : controlForKey(key)?.label ?? key;
              return (
                <li key={c.key} className="space-y-1 px-3 py-2">
                  <div className="font-medium text-fg">{c.policy} · {label}</div>
                  <div className="grid gap-1 text-xs md:grid-cols-2"><span><span className="text-fg-3">Yours: </span>{key === '*' ? 'your edited policy' : fmtValue(c.mine)}</span><span><span className="text-fg-3">Published: </span>{key === '*' ? 'gone' : fmtValue(c.theirs)}</span></div>
                  <div role="radiogroup" aria-label={`Resolve ${label}`} className="flex flex-wrap gap-3 text-sm">
                    {(['mine', 'theirs', ...(c.union ? ['union'] : [])] as Array<'mine' | 'theirs' | 'union'>).map((o) => (
                      <label key={o} className="inline-flex items-center gap-1.5"><input type="radio" name={c.key} checked={res[c.key] === o} onChange={() => setRes({ ...res, [c.key]: o })} />{o === 'mine' ? 'Keep mine' : o === 'theirs' ? 'Take published' : 'Combine both lists'}</label>
                    ))}
                  </div>
                </li>
              );
            })}
            {orderConflict && (
              <li className="space-y-1 px-3 py-2">
                <div className="font-medium text-fg">Evaluation order</div>
                <div className="flex gap-3 text-sm">{(['mine', 'theirs'] as const).map((o) => <label key={o} className="inline-flex items-center gap-1.5"><input type="radio" name="order" checked={res.order === o} onChange={() => setRes({ ...res, order: o })} />{o === 'mine' ? 'Keep my order' : 'Take published order'}</label>)}</div>
              </li>
            )}
          </ul>
          <button type="button" className={BTN} disabled={busy || all.some((k) => !res[k])} onClick={() => run(res)}>{busy ? 'Applying…' : 'Apply and update draft'}</button>
        </div>
      )}
    </div>
  );
}

