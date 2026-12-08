// Confirm-then-run sheet for every destructive or access-changing People action: Suspend, Restore access, Remove
// permanently, Revoke invite, Remove console access. Says exactly what changes and what's kept before anything runs;
// Remove also needs the email (one person) or the count (several) typed. Then shows the outcome per person, step by step.
import { useEffect, useId, useState } from 'react';
import { AlertTriangle, CheckCircle2, CircleX } from 'lucide-react';
import { Sheet, cn } from '@/components/ui';
import { REASON_LABEL, STEP_LABEL, eligible, useRunOffboarding, type Op, type Reason, type RunResult } from '@/lib/offboarding';
import type { UserRow } from '@/lib/api';

export type OffboardPerson = Pick<UserRow, 'username' | 'sub' | 'email' | 'enabled' | 'status' | 'console' | 'access'>;
const BTN = 'inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
const PRIMARY = 'inline-flex items-center gap-1.5 rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50';
const DANGER = 'inline-flex items-center gap-1.5 rounded-ctl bg-bad px-3 py-1.5 text-sm font-medium text-[color:var(--bg)] disabled:opacity-50'; // canvas colour on red reads in both themes
const FIELD = 'w-full rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg outline-none focus:border-accent';
const MAX_NOTE = 500;

const TITLE: Record<Op, (n: number, who: string) => string> = {
  suspend: (n, w) => (n === 1 ? `Suspend ${w}` : `Suspend ${n} people`),
  restore: (n, w) => (n === 1 ? `Restore access · ${w}` : `Restore access · ${n} people`),
  remove: (n, w) => (n === 1 ? `Remove ${w} permanently` : `Remove ${n} people permanently`),
  'revoke-invite': (n, w) => (n === 1 ? `Revoke invite · ${w}` : `Revoke ${n} invites`),
  'no-console': (n, w) => (n === 1 ? `Remove Admin Center access · ${w}` : `Remove Admin Center access · ${n} people`),
};
const CONFIRM: Record<Op, (n: number) => string> = {
  suspend: (n) => (n === 1 ? 'Suspend' : `Suspend ${n}`),
  restore: (n) => (n === 1 ? 'Restore access' : `Restore ${n}`),
  remove: (n) => (n === 1 ? 'Remove permanently' : `Remove ${n} permanently`),
  'revoke-invite': (n) => (n === 1 ? 'Revoke invite' : `Revoke ${n} invites`),
  'no-console': (n) => (n === 1 ? 'Remove access' : `Remove access for ${n}`),
};
const BUSY: Record<Op, string> = { suspend: 'Suspending…', restore: 'Restoring…', remove: 'Removing…', 'revoke-invite': 'Revoking…', 'no-console': 'Removing…' };

export function OffboardSheet({ open, onClose, op, people, me, capsEnforced, sessionTtlHours, auditRetentionDays, onDone }: {
  open: boolean; onClose: () => void; op: Op; people: OffboardPerson[]; me: { email: string | null };
  capsEnforced: boolean; sessionTtlHours: number; auditRetentionDays: number | null | undefined; onDone?: () => void;
}) {
  const run = useRunOffboarding();
  const ids = useId();
  const [reason, setReason] = useState<Reason | ''>('');
  const [note, setNote] = useState('');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<RunResult[] | null>(null);
  useEffect(() => { if (open) { setReason(''); setNote(''); setTyped(''); setResults(null); setBusy(false); } }, [open, op]);

  const go = people.filter((p) => eligible(op, p, me) === true);
  const skip = people.map((p) => ({ p, why: eligible(op, p, me) })).filter((x): x is { p: OffboardPerson; why: string } => x.why !== true);
  const name = (p: { email: string | null; username: string }) => p.email ?? p.username;
  const single = go.length === 1 ? go[0] : null;
  const withReason = op === 'suspend' || op === 'remove' || op === 'revoke-invite';
  const withNote = op !== 'no-console';
  const typedTarget = op === 'remove' ? (single ? name(single) : String(go.length)) : null;
  const typedOk = !typedTarget || typed.trim().toLowerCase() === typedTarget.toLowerCase();
  const noteTooLong = note.length > MAX_NOTE;
  const viewers = go.filter((p) => p.console === 'viewer').length;
  const retention = auditRetentionDays === undefined ? null : auditRetentionDays === null ? 'kept indefinitely' : `kept ${auditRetentionDays} days`;

  const apply = async () => {
    setBusy(true);
    const r = await run(op, go, { reason: reason || null, note: note.trim() || null });
    setBusy(false); setResults(r);
    if (r.every((x) => x.ok && x.steps.every((s) => s.ok))) onDone?.();
  };

  const changes: Record<Op, { does: string[]; keeps: string[]; warn?: string }> = {
    suspend: {
      does: [
        'Sign-in turned off, and they are signed out everywhere.',
        capsEnforced ? 'Claude requests are blocked from the next one: their own monthly cap is set to $0. The cap they have now is saved so Restore can put it back.' : '',
        viewers ? `View-only Admin Center access removed${go.length > 1 ? ` (${viewers} of them ${viewers === 1 ? 'has' : 'have'} it)` : ''}.` : '',
      ].filter(Boolean),
      keeps: ['App groups and policy (so Restore is one step)', 'Spend history, logs and usage', 'Claude Desktop config on their device: it stops working once sign-in fails'],
      warn: capsEnforced ? undefined : `Spend caps are off on this gateway, so a session they already have keeps working for up to ${sessionTtlHours} h.`,
    },
    restore: {
      does: ['Sign-in turned back on.', capsEnforced ? 'Their monthly cap goes back to what it was before the suspension.' : '', 'View-only Admin Center access comes back if they had it.'].filter(Boolean),
      keeps: ['The offboarding record, with this restore added to its history'],
    },
    remove: {
      does: ['Deleted from the directory. This can’t be undone: coming back needs a new invite, which creates a new account with separate history.'],
      keeps: ['An offboarding record: email, groups, console role, spend at offboarding, who did it, when and why', 'Spend history, logs and usage, still labelled with their email', 'Their $0 cap (it no longer matters, and it stays in the cap audit trail)'],
    },
    'revoke-invite': {
      does: ['The pending invite is deleted, so the temporary password stops working.', capsEnforced ? 'The cap set when they were invited is removed.' : ''].filter(Boolean),
      keeps: ['An offboarding record (email, who revoked it, when and why)'],
    },
    'no-console': {
      does: ['They can no longer open the Admin Center (within a minute).'],
      keeps: ['Claude Desktop and Claude Code access, unchanged'],
    },
  };
  const c = changes[op];
  const failed = results?.filter((r) => !r.ok || r.steps.some((s) => !s.ok)) ?? [];

  return (
    <Sheet open={open} onClose={busy ? () => undefined : onClose} title={TITLE[op](go.length || people.length, single ? name(single) : '')} width={560}>
      {results ? (
        <div className="space-y-4">
          <p className={cn('flex items-center gap-2 text-sm', failed.length ? 'text-bad' : 'text-fg')}>
            {!failed.length && <CheckCircle2 size={15} className="text-ok" aria-hidden />}
            {results.filter((r) => r.ok).length} of {results.length} done{failed.length ? `; ${failed.length} need attention` : ''}.
          </p>
          <ul className="space-y-3">
            {results.map((r) => (
              <li key={r.username} className="text-sm">
                <span className="flex items-center gap-1.5">
                  {r.ok && r.steps.every((s) => s.ok) ? <CheckCircle2 size={13} className="text-ok" aria-label="Done" /> : <CircleX size={13} className="text-bad" aria-label="Needs attention" />}
                  <span className="font-mono">{name(r)}</span>
                  {!r.ok && <span className="text-bad">{r.message}</span>}
                </span>
                {r.steps.length > 0 && (
                  <ul className="ml-5 mt-1 space-y-0.5 text-fg-2">
                    {r.steps.map((s) => <li key={s.step} className={cn(!s.ok && 'text-bad')}><span className="text-fg-3">{STEP_LABEL[s.step] ?? s.step}:</span> {s.message}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          <div className="flex justify-end"><button type="button" className={PRIMARY} onClick={onClose}>Done</button></div>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (go.length && typedOk && !noteTooLong && !busy) void apply(); }}>
          {go.length > 1 && (
            <div className="text-sm">
              <p className="font-medium text-fg">{go.length} people</p>
              <p className="mt-1 max-h-24 overflow-y-auto font-mono text-xs text-fg-2">{go.map(name).join(', ')}</p>
            </div>
          )}
          <div className="space-y-1.5 text-sm">
            <p className="font-medium text-fg">What happens</p>
            <ul className="list-disc space-y-1 pl-5 text-fg-2">{c.does.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
          <div className="space-y-1.5 text-sm">
            <p className="font-medium text-fg">What’s kept</p>
            <ul className="list-disc space-y-1 pl-5 text-fg-2">{c.keeps.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
          {c.warn && (
            <div className="flex gap-2 rounded-ctl border border-line border-l-[3px] border-l-warn bg-panel px-3 py-2 text-sm text-fg-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden /><span>{c.warn}</span>
            </div>
          )}
          {skip.length > 0 && (
            <div className="text-sm text-fg-2">
              <p className="font-medium text-fg">Skipped ({skip.length})</p>
              <ul className="mt-1 space-y-0.5 text-xs">{skip.slice(0, 8).map(({ p, why }) => <li key={p.username}><span className="font-mono">{name(p)}</span>: {why}</li>)}{skip.length > 8 && <li>and {skip.length - 8} more</li>}</ul>
            </div>
          )}
          {go.length > 0 && withReason && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">Reason <span className="font-normal text-fg-3">(optional)</span></span>
              <select value={reason} onChange={(e) => setReason(e.target.value as Reason | '')} className={cn(FIELD, 'w-64')}>
                <option value="">Not given</option>
                {(Object.keys(REASON_LABEL) as Reason[]).map((r) => <option key={r} value={r}>{REASON_LABEL[r]}</option>)}
              </select>
            </label>
          )}
          {go.length > 0 && withNote && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">Note <span className="font-normal text-fg-3">(optional)</span></span>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} aria-invalid={noteTooLong} aria-describedby={`${ids}-note`} className={cn(FIELD, noteTooLong && 'border-bad')} />
              <span id={`${ids}-note`} className={cn('block text-xs', noteTooLong ? 'text-bad' : 'text-fg-3')}>{noteTooLong ? `Keep it under ${MAX_NOTE} characters (${note.length} now).` : 'Saved in the offboarding record and the audit log.'}</span>
            </label>
          )}
          {go.length > 0 && typedTarget && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">To confirm, type {single ? <span className="font-mono">{typedTarget}</span> : <>the number of people (<span className="font-mono">{typedTarget}</span>)</>}</span>
              <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} className={cn(FIELD, 'font-mono')} />
            </label>
          )}
          {retention && op !== 'no-console' && <p className="text-xs text-fg-3">Logged to the Admin Center audit log, {retention} (set when the Admin Center is deployed).</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {go.length > 0 && !busy && (!typedOk || noteTooLong) && <span className="mr-auto text-xs text-fg-3">{!typedOk ? `Type ${single ? 'the email' : 'the number'} exactly to enable ${CONFIRM[op](go.length)}.` : `Shorten the note to ${MAX_NOTE} characters.`}</span>}
            <button type="button" className={BTN} disabled={busy} onClick={onClose}>{go.length ? 'Cancel' : 'Close'}</button>
            {go.length > 0 && (
              <button type="submit" className={op === 'restore' ? PRIMARY : DANGER} disabled={busy || !typedOk || noteTooLong}>
                {busy ? BUSY[op] : CONFIRM[op](go.length)}
              </button>
            )}
          </div>
        </form>
      )}
    </Sheet>
  );
}
