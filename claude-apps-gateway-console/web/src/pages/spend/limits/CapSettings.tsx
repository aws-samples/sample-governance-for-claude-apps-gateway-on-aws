// Cap settings: what new people get (a console setting, saved here) and what the gateway
// decides (what happens at a cap, if tracking is down, several group caps): plain text with the gateway.yaml key that
// changes each, never controls that look editable. The save carries the version it was read at: if
// someone else saved first, the API refuses it (409) and the panel shows both values. Viewers see text, no Save.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { Sheet, cn } from '@/components/ui';
import { errorText } from '@/components/feedback';
import type { QuotasResp } from '@/lib/api';
import { handleViewOnly, money, parseUsd, SettingsConflict, useSaveDefaultCap, type ConsoleSettings } from '@/lib/caps';
import { fmtDateTime } from '@/lib/format';
import { clearPending, dropResume, holdPending, peekResume, resumedLine } from '@/lib/resume';

const HELD = 'capsettings';
import { VIEWER } from './shared';

const BTN = 'inline-flex h-8 items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
const PRIMARY = 'inline-flex h-8 items-center gap-1.5 rounded-ctl bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50';
const amt = (n: number | null) => (n == null ? 'no cap' : money(n));
const hhmm = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(11, 16) + ' UTC' : null);

export function CapSettingsSheet({ open, onClose, d, writable }: { open: boolean; onClose: () => void; d: QuotasResp; writable: boolean }) {
  // The value and version this panel was opened on (a background refresh doesn't move them under the admin).
  const base = useRef({ value: d.defaultMonthlyCapUsd ?? null, version: d.settingsVersion, at: d.settingsUpdatedAt ?? null, by: d.settingsUpdatedBy ?? null });
  // A timed-out session brings back what was typed (lib/resume.ts).
  const [resumed] = useState(() => (open ? peekResume<string>(HELD) : null));
  const [text, setText] = useState<string | null>(resumed);
  useEffect(() => { if (resumed != null) dropResume(HELD); }, [resumed]);
  const [conflict, setConflict] = useState<ConsoleSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = useSaveDefaultCap();
  const current = base.current.value;
  const shown = text ?? (current == null ? '' : String(current));
  const value = parseUsd(shown);
  const invalid = Number.isNaN(value as number);
  const changed = text !== null && !invalid && value !== current;
  const submit = async (version: string | undefined) => {
    setError(null); setConflict(null);
    try {
      const r = await save.run(value, version);
      base.current = { value: r.defaultMonthlyCapUsd, version: r.version, at: r.updatedAt, by: r.updatedBy };
      setText(null);
    } catch (e) {
      if (e instanceof SettingsConflict) { setConflict(e.current); return; }
      if (handleViewOnly(e)) { onClose(); return; }
      setError(errorText(e));
    }
  };
  useEffect(() => { if (open && (changed || save.busy)) holdPending(HELD, shown); else clearPending(HELD); }, [open, changed, save.busy, shown]);
  useEffect(() => () => clearPending(HELD), []);
  const useTheirs = () => { if (!conflict) return; base.current = { value: conflict.defaultMonthlyCapUsd, version: conflict.version, at: conflict.updatedAt, by: conflict.updatedBy }; setConflict(null); setText(null); };
  // Read-only facts the gateway owns: shown as text with the gateway.yaml key that changes them, never as controls.
  const fact = (title: string, body: ReactNode, how: ReactNode) => (
    <div className="space-y-0.5 rounded-ctl border border-line px-3 py-2">
      <p className="text-sm font-medium text-fg">{title}</p>
      <div className="text-sm text-fg-2">{body}</div>
      <p className="text-xs text-fg-3">How to change: {how}</p>
    </div>
  );
  const key = (k: string) => <span className="font-mono">{k}</span>;
  return (
    <Sheet open={open} onClose={onClose} title="Cap settings" width={560} busy={save.busy} dirty={changed && !conflict ? `You entered ${amt(value)} for new people.` : false} backLabel="Spend limits">
      <div className="space-y-6">
        <section className="space-y-2" aria-label="Monthly cap for new people">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-fg"><SlidersHorizontal size={14} aria-hidden /> Monthly cap for new people</h3>
          <p className="text-sm text-fg-2">Given to each person invited from the Admin Center. People already in the pool keep their cap.</p>
          {resumed != null && text === resumed && <p role="status" className="rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2 text-sm text-fg-2">{resumedLine('The new amount')}</p>}
          {writable ? (
            <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (changed && !save.busy) void submit(base.current.version); }}>
              <span className="relative block">
                <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-fg-3" aria-hidden>$</span>
                <input aria-label="Monthly cap for new people, USD" value={shown} disabled={save.busy} onChange={(e) => { setText(e.target.value); setError(null); }} inputMode="decimal" placeholder="no cap" aria-invalid={invalid}
                  className={cn('w-32 rounded-ctl border border-line bg-panel py-1.5 pl-6 pr-2.5 text-sm tabular-nums text-fg outline-none focus:border-accent', invalid && 'border-bad')} />
              </span>
              {!conflict && <button type="submit" className={PRIMARY} disabled={!changed || save.busy}>{save.busy ? 'Saving…' : 'Save'}</button>}
              {changed && <span className="text-xs text-fg-3">was {amt(current)}</span>}
            </form>
          ) : <><p className="text-md font-semibold tabular-nums text-fg">{current == null ? 'No cap' : `${money(current)} / month`}</p><p className="text-xs text-fg-3">{VIEWER}</p></>}
          {conflict && (
            <div role="alert" className="space-y-2 rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2 text-sm text-fg-2">
              <p><b className="font-semibold text-fg">Changed while you were editing.</b> {conflict.updatedBy ?? 'Another admin'} set it to <b className="font-semibold text-fg">{amt(conflict.defaultMonthlyCapUsd)}</b>{hhmm(conflict.updatedAt) ? ` at ${hhmm(conflict.updatedAt)}` : ''}. Your {amt(value)} wasn&apos;t saved.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={BTN} disabled={save.busy} onClick={useTheirs}>Use {amt(conflict.defaultMonthlyCapUsd)}</button>
                <button type="button" className={PRIMARY} disabled={save.busy} onClick={() => { void submit(conflict.version); }}>{save.busy ? 'Saving…' : `Save ${amt(value)} instead`}</button>
              </div>
            </div>
          )}
          {error && <p role="alert" className="text-sm text-bad">Not saved: <span className="font-mono text-xs">{error}</span></p>}
          <p className={cn('text-xs', invalid ? 'text-bad' : 'text-fg-3')}>{invalid ? 'Enter an amount such as 10 or 12.50, or leave it empty for no cap.' : base.current.at ? `Last changed ${fmtDateTime(base.current.at)} by ${base.current.by ?? 'unknown'}.` : 'Last changed at Admin Center deploy.'}</p>
        </section>
        <section className="space-y-2" aria-label="Set by the gateway">
          <h3 className="text-sm font-semibold text-fg">Set by the gateway (read-only)</h3>
          <p className="text-sm text-fg-2">These come from the gateway&apos;s configuration, so the Admin Center shows them but can&apos;t change them. Each change is an edit to gateway.yaml and a gateway redeploy.</p>
          {fact('When someone reaches a cap',
            <>The gateway refuses their Claude requests (logged as <span className="font-mono">spend.blocked</span>){d.blockedMessage ? <> and shows: <q className="text-fg">{d.blockedMessage}</q>{/[.!?]$/.test(d.blockedMessage.trim()) ? '' : '.'}</> : ' with its default message.'} Nobody is suspended: requests work again when the cap&apos;s period starts over or the cap is raised.</>,
            <>set {key('admin.blocked_message')} for the message. To stop someone using Claude altogether, suspend them from People.</>)}
          {fact('If spend tracking is unavailable',
            d.failClosed ? 'Claude requests stop until tracking is back, so nobody spends past their cap.' : 'Claude keeps working and caps pause until tracking is back; that spend may not be counted.',
            <>set {key(`enforcement.fail_closed_on_error: ${d.failClosed ? 'false' : 'true'}`)} to {d.failClosed ? 'keep Claude working' : 'stop requests'} instead.</>)}
          {fact('Several group caps',
            <>When someone is in more than one capped group, the <b className="font-semibold text-fg">{d.groupLimitMode === 'min' ? 'lowest' : 'highest'}</b> group cap applies.</>,
            <>set {key(`admin.group_limit_mode: ${d.groupLimitMode === 'min' ? 'max' : 'min'}`)} for the {d.groupLimitMode === 'min' ? 'highest' : 'lowest'} instead.</>)}
        </section>
      </div>
    </Sheet>
  );
}
