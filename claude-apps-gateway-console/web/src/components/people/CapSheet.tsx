// Set or remove the monthly spend cap for one or more people. Opened from the People list (selected rows) and from
// a person's page. Says who would be blocked straight away (already at or over the amount) before applying.
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Sheet, cn } from '@/components/ui';
import { draftErrorMessage } from '@/lib/drafts';
import { monthlyReset, parseUsd, usd, useSetMonthlyCaps, type CapResult } from '@/lib/caps';

export interface CapPerson { sub: string; email: string | null; monthToDate: number | null; cap: number | null; source?: string | null }
const BTN = 'inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
const PRIMARY = 'inline-flex items-center gap-1.5 rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50';
const FIELD = 'w-36 rounded-ctl border border-line bg-panel py-1.5 pl-6 pr-2.5 text-sm tabular-nums text-fg outline-none focus:border-accent';

export function CapSheet({ open, onClose, people, defaultUsd, onDone }: { open: boolean; onClose: () => void; people: CapPerson[]; defaultUsd: number | null; onDone?: () => void }) {
  const set = useSetMonthlyCaps();
  const single = people.length === 1 ? people[0] : null;
  const start = single?.cap ?? defaultUsd ?? 10;
  const [text, setText] = useState(String(start));
  const [busy, setBusy] = useState<null | 'set' | 'clear'>(null);
  const [results, setResults] = useState<CapResult[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (open) { setText(String(start)); setResults(null); setErr(null); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const amount = parseUsd(text);
  const invalid = amount === null || Number.isNaN(amount);
  const over = useMemo(() => (invalid ? [] : people.filter((p) => (p.monthToDate ?? 0) >= (amount as number))), [people, amount, invalid]);
  const name = (p: CapPerson) => p.email ?? p.sub;
  const reset = monthlyReset().toISOString().slice(0, 10);

  const apply = async (value: number | null) => {
    setBusy(value === null ? 'clear' : 'set'); setErr(null);
    try { const r = await set(people.map((p) => p.sub), value); setResults(r.results); if (r.results.every((x) => x.ok)) onDone?.(); }
    catch (e) { setErr(draftErrorMessage(e)); }
    finally { setBusy(null); }
  };
  const failed = results?.filter((r) => !r.ok) ?? [];
  const title = single ? `Monthly spend cap · ${name(single)}` : `Monthly spend cap · ${people.length} people`;

  return (
    <Sheet open={open} onClose={onClose} title={title} width={520}>
      {results ? (
        <div className="space-y-4">
          <p className={cn('flex items-center gap-2 text-sm', failed.length ? 'text-bad' : 'text-fg')}>
            {!failed.length && <CheckCircle2 size={15} className="text-ok" aria-hidden />}
            {results.length - failed.length} of {results.length} updated{failed.length ? `; ${failed.length} failed` : ''}.
          </p>
          {failed.length > 0 && <ul className="space-y-1 text-sm">{failed.map((f) => <li key={f.sub}><span className="font-mono">{name(people.find((p) => p.sub === f.sub) ?? { sub: f.sub, email: null, monthToDate: null, cap: null })}</span>: {f.message}</li>)}</ul>}
          <div className="flex justify-end"><button type="button" className={PRIMARY} onClick={onClose}>Done</button></div>
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-fg-2">
            {single ? <>Their own cap, which replaces any default. Spent this month: <span className="font-medium tabular-nums text-fg">{usd(single.monthToDate ?? 0)}</span>; cap now: <span className="font-medium text-fg">{single.cap == null ? 'none' : usd(single.cap)}</span>.</>
              : <>Sets each person&apos;s own monthly cap. Caps are per person, not shared.</>}
          </p>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-fg">Monthly cap (USD)</span>
            <span className="relative block w-fit">
              <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-fg-3" aria-hidden>$</span>
              <input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" aria-invalid={invalid} aria-describedby="cap-help" className={cn(FIELD, invalid && 'border-bad')} autoFocus />
            </span>
            <span id="cap-help" className={cn('block text-xs', invalid ? 'text-bad' : 'text-fg-3')}>
              {invalid ? 'Enter an amount such as 10 or 12.50. To remove the cap, use Remove cap.' : `Resets on ${reset} (UTC). Measured by the gateway's spend meter, which estimates from token counts.`}
            </span>
          </label>
          {over.length > 0 && (
            <div className="flex gap-2 rounded-ctl border border-line border-l-[3px] border-l-warn bg-panel px-3 py-2 text-sm text-fg-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              <span>
                {over.length === 1 && single ? 'They have' : `${over.length} of these people have`} already spent {usd(amount as number)} or more this month, so their next request will be refused until {reset} or until the cap is raised.
                {!single && <span className="mt-1 block text-xs">{over.slice(0, 5).map((p) => `${name(p)} (${usd(p.monthToDate ?? 0)})`).join(', ')}{over.length > 5 ? ` and ${over.length - 5} more` : ''}</span>}
              </span>
            </div>
          )}
          {err && <p role="alert" className="text-sm text-bad">{err}</p>}
          <div className="flex items-center justify-between gap-2">
            <button type="button" className={BTN} disabled={!!busy || (!!single && single.cap == null && single.source !== 'user')} onClick={() => apply(null)}
              title="Remove their own cap. They fall back to the default for everyone, which is no cap today.">{busy === 'clear' ? 'Removing…' : 'Remove cap'}</button>
            <span className="flex gap-2">
              <button type="button" className={BTN} disabled={!!busy} onClick={onClose}>Cancel</button>
              <button type="button" className={PRIMARY} disabled={!!busy || invalid} onClick={() => apply(amount as number)}>
                {busy === 'set' ? 'Saving…' : `Set ${invalid ? '' : usd(amount as number)} cap${people.length > 1 ? ` for ${people.length}` : ''}`}
              </button>
            </span>
          </div>
        </div>
      )}
    </Sheet>
  );
}
