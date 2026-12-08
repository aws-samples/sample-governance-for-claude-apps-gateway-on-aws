// Set a cap for people, a group or everyone, for one period.
// - The preview is computed by the API from the live caps and this period's spend: who the cap would change under the
//   gateway's precedence, and who is already over it. It waits 0.4 s after typing stops; older requests are cancelled;
//   at most 50 people are listed with "+N more" and a total line. If it fails, it says so and Set is disabled.
// - Saving locks the fields and the panel (✕, Esc, scrim); people are sent in batches so the button counts "i of n".
//   Results are per target; Retry resends only the failures. All succeeded → the results show for 2 s ("Closing in 2 s…",
//   Done closes at once), then the panel closes; a notification says what changed. Slow (>10 s): Keep waiting / Close
//   and notify me when done.
// - What the panel showed is sent along (`expected`): the API re-reads the caps just before writing and refuses with
//   409 if one changed; the panel then shows both values and lets the admin choose.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import { PERIODS, type Period, type Resolved } from '@shared/caps';
import { Seg, Sheet, cn } from '@/components/ui';
import { confirmDiscard, errorText, notify } from '@/components/feedback';
import { actorLabel, handleViewOnly, money, parseUsd } from '@/lib/caps';
import { CapConflictError, periodReset, targetKeys, useCapPreview, useCapRefresh, useSetCap, type CapConflict, type CapExpected, type CapPreviewRow, type CapTarget, type ScopeResult } from '@/lib/groups';
import type { SpendLimit, UserRow } from '@/lib/api';
import { clearPending, holdPending, resumedLine } from '@/lib/resume';
import { PeoplePicker } from './PeoplePicker';
import { accessOf } from '@/lib/offboarding';
import { ACCESS_LABEL, cantSignIn } from '@shared/access';

const BTN = 'inline-flex h-9 items-center justify-center gap-1.5 rounded-ctl border border-line bg-panel px-3 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
const PRIMARY = 'inline-flex h-9 items-center justify-center gap-1.5 rounded-ctl bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50';
const DANGER = 'inline-flex h-9 items-center justify-center gap-1.5 rounded-ctl bg-bad px-3 text-sm font-medium text-[color:var(--bg)] disabled:opacity-50';
const lbl = 'mb-1 block text-sm font-medium text-fg';
const box = 'rounded-ctl border px-3 py-2 text-sm';
type ScopeId = 'user' | 'rbac_group' | 'organization';
const PERIOD_LABEL: Record<Period, string> = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
const THIS: Record<Period, string> = { daily: 'today', weekly: 'this week', monthly: 'this month' };
export const DEBOUNCE_MS = 400;
const SLOW_MS = 10_000;
const DISCARD_TITLE = 'Discard this cap?';
/** 07·4b: after everything succeeded the results stay up this long, then the panel closes. */
export const CLOSE_AFTER_MS = 2000;
/** The API's MAX_CAP_USERS (api/src/routes/caps.ts). */
export const MAX_CAP_PEOPLE = 200;
const short = (email: string | null | undefined, fallback: string) => (email ? email.split('@')[0] : fallback);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const capText = (r: Resolved) => (!r.source ? 'no cap' : r.amountUsd === null ? 'unlimited' : money(r.amountUsd));
const hhmm = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(11, 16) + ' UTC' : null);
function resetWords(period: Period, now = new Date()): string {
  const d = periodReset(period, now);
  const md = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return period === 'daily' ? 'the day resets at 00:00 UTC' : period === 'weekly' ? `the week resets on ${d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${md}` : `the month resets on ${md}`;
}
const sameLimitScope = (l: SpendLimit, key: string) => (key === 'organization' ? l.scope.type === 'organization' : key.startsWith('group:') ? l.scope.type === 'rbac_group' && l.scope.rbac_group_id === key.slice(6) : l.scope.type === 'user' && l.scope.user_id === key);

/** What Set a cap keeps while open, so a timed-out session can reopen it (lib/resume.ts). */
export const SETCAP_KEY = 'setcap';
export interface SetCapHeld { scope: 'user' | 'rbac_group' | 'organization'; users: string[]; group: string; period: Period; text: string; lock: boolean }
export interface CapDone { target: CapTarget; period: Period; amountUsd: number | null; results: ScopeResult[] }

export function SetCapSheet({ open, onClose, initial, groups, people, limits, groupLimitMode = 'min', lockScope, onViewChange, resumed, leftOut = 0 }: {
  open: boolean; onClose: () => void; initial: CapTarget & { period?: Period; /** Typed amount to start from (resumed after a timeout). */ text?: string };
  /** Selected but left out before opening because they're suspended (People's bulk bar): said
   *  with the ones the preview finds, so 50 selected and "49 people" add up. */
  leftOut?: number;
  /** Reopened after the session timed out: says the cap wasn't sent. */ resumed?: boolean;
  /** Policy groups to choose from, and the directory for the people picker (also gives group member counts). */
  groups: string[]; people: UserRow[]; limits: SpendLimit[] | null; groupLimitMode?: string; lockScope?: boolean;
  /** "View" on the success notification: open the cap history at this change (who = sub / group name). */
  onViewChange?: (who: string | null, entry?: string) => void;
}) {
  const [scope, setScope] = useState<ScopeId>(initial.scope);
  const [users, setUsers] = useState<string[]>(initial.scope === 'user' ? initial.users : []); // subs
  const [group, setGroup] = useState(initial.scope === 'rbac_group' ? initial.group : '');
  const [groupQ, setGroupQ] = useState('');
  const [period, setPeriod] = useState<Period>(initial.period ?? 'monthly');
  const target: CapTarget | null = scope === 'user' ? (users.length ? { scope, users } : null) : scope === 'rbac_group' ? (group ? { scope, group } : null) : { scope: 'organization' };
  const keys = useMemo(() => (target ? targetKeys(target) : []), [target]);
  const capOf = (key: string, p: Period = period) => limits?.find((l) => l.period === p && sameLimitScope(l, key));

  // The amount is seeded once, from the cap the sheet opened on; changing period or scope keeps what was typed.
  const [text, setText] = useState('');
  const seeded = useRef<string | null>(null);
  useEffect(() => {
    if (!open || seeded.current !== null || !limits) return;
    const k = targetKeys(initial.scope === 'user' ? { scope: 'user', users: initial.users } : initial);
    const c = (initial.scope !== 'user' || k.length === 1) ? limits.find((l) => l.period === (initial.period ?? 'monthly') && sameLimitScope(l, k[0] ?? '')) : undefined;
    const t = c?.amountUsd != null ? String(c.amountUsd) : '';
    seeded.current = t; setText(initial.text ?? t);
  }, [open, limits]); // eslint-disable-line react-hooks/exhaustive-deps

  // What the panel showed for each target, the first time it showed it: sent as `expected` so a change made
  // elsewhere meanwhile is caught just before writing.
  const shown = useRef(new Map<string, Map<Period, { id: string | null; amountUsd: number | null }>>());
  useEffect(() => {
    if (!limits) return;
    for (const k of keys) {
      const m = shown.current.get(k) ?? new Map();
      if (!m.has(period)) { const c = capOf(k); m.set(period, { id: c?.id ?? null, amountUsd: c ? c.amountUsd : null }); }
      shown.current.set(k, m);
    }
  }); // every render: cheap, and only fills gaps
  const expectedFor = (ks: string[]): CapExpected => Object.fromEntries(ks.map((k) => [k, shown.current.get(k)?.get(period) ?? { id: capOf(k)?.id ?? null, amountUsd: capOf(k)?.amountUsd ?? null }]));

  const amount = parseUsd(text);
  const invalid = Number.isNaN(amount);
  const remove = amount === null;

  // 0.4 s after the last change: the preview's inputs. Older requests are aborted by the query key changing.
  const live = { key: JSON.stringify([target, period, invalid ? 'x' : amount]), target, period, amount: invalid ? null : amount };
  const [deb, setDeb] = useState(live);
  useEffect(() => { if (live.key === deb.key) return; const t = setTimeout(() => setDeb(live), DEBOUNCE_MS); return () => clearTimeout(t); }, [live.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const settling = live.key !== deb.key;
  const preview = useCapPreview(open && !invalid && deb.target ? deb.target : null, deb.period, deb.amount);
  const pv = preview.data;
  const previewFailed = !!preview.error;
  const pending = settling || (preview.isFetching && !preview.data) || preview.isPlaceholderData === true;
  const rows: CapPreviewRow[] = pv?.rows ?? [];
  const applies = rows.filter((r) => r.changes && !r.suspended);
  const over = applies.filter((r) => r.over);
  const changeCount = pv?.summary?.changes ?? applies.length;
  const overCount = pv?.summary?.over ?? over.length;
  const keepCount = pv?.summary ? pv.summary.keep : rows.filter((r) => !r.changes).length;
  const suspendedPicked = scope === 'user' ? rows.filter((r) => r.suspended) : [];

  const set = useSetCap();
  const refresh = useCapRefresh();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [slow, setSlow] = useState(false);
  const detached = useRef(false);
  const [results, setResults] = useState<ScopeResult[] | null>(null);
  const [conflict, setConflict] = useState<CapConflict[] | null>(null);
  const [allDone, setAllDone] = useState(false);
  useEffect(() => { if (!busy) { setSlow(false); return; } const t = setTimeout(() => setSlow(true), SLOW_MS); return () => clearTimeout(t); }, [busy]);
  useEffect(() => { if (!allDone) return; const t = setTimeout(onClose, CLOSE_AFTER_MS); return () => clearTimeout(t); }, [allDone]); // eslint-disable-line react-hooks/exhaustive-deps

  const byKey = (k: string) => (k === 'organization' ? null : k.startsWith('group:') ? null : people.find((p) => p.sub === k));
  const nameOf = (k: string) => (k === 'organization' ? 'Everyone' : k.startsWith('group:') ? k.slice(6) : byKey(k)?.email ?? rows.find((r) => r.sub === k)?.email ?? k);
  const pickerSelected = useMemo(() => { const set = new Set(users); return people.filter((p) => set.has(p.sub)).map((p) => p.username); }, [people, users]);
  const groupStats = useMemo(() => new Map(groups.map((g) => [g, people.filter((p) => p.groups.includes(g)).length])), [groups, people]);
  const hasOwn = (k: string) => !!capOf(k);
  const canRemove = !!target && keys.some(hasOwn);
  const noneReason = !target ? null : scope === 'user' ? (keys.length === 1 ? 'They have no cap of their own.' : 'None of them has a cap of their own.') : scope === 'rbac_group' ? `${group} has no ${period} cap.` : `There's no ${period} organization cap.`;
  const n = keys.length;
  const who = scope === 'user' ? (n === 1 ? short(nameOf(keys[0]), keys[0]) : plural(n, 'person', 'people')) : scope === 'rbac_group' ? `the ${group} group` : 'everyone';

  const label = (() => {
    if (!target && !busy) return scope === 'user' ? 'Set cap' : 'Set group cap'; // nothing picked yet: the label names the action once someone is
    if (busy) return scope === 'user' && progress.total > 1 ? `Setting caps… ${progress.done} of ${progress.total}` : remove ? 'Removing…' : 'Setting cap…';
    const verb = remove ? (scope === 'user' ? (n === 1 ? 'Remove their cap' : `Remove caps for ${plural(n, 'person', 'people')}`) : scope === 'rbac_group' ? 'Remove group cap' : 'Remove organization cap')
      : scope === 'user' ? `Set cap for ${plural(n || 0, 'person', 'people')}` : scope === 'rbac_group' ? 'Set group cap' : 'Set organization cap';
    return overCount > 0 && !pending && !previewFailed ? `${verb.replace(/^Set cap for .*/, 'Set cap')} and stop ${plural(overCount, 'person', 'people')}` : verb;
  })();
  // The API sets caps for at most MAX_CAP_PEOPLE people per change; say so here instead of sending and failing.
  const tooMany = scope === 'user' && users.length > MAX_CAP_PEOPLE;
  const blockedWhy = !target ? (scope === 'user' ? 'Pick at least one person.' : 'Pick a group.')
    : tooMany ? `Set caps for at most ${MAX_CAP_PEOPLE} people at a time. ${users.length} are selected; set the rest in a second change.`
    : !invalid && remove && !canRemove ? noneReason : null;
  const disabled = busy || invalid || !target || previewFailed || pending || tooMany || (remove && !canRemove);
  const danger = overCount > 0 && !pending && !previewFailed;

  /** Send targets in batches (people: one at a time up to 10, else 20) so the button can count; stop at the first 409. */
  const send = async (t: CapTarget, expected: CapExpected) => {
    const ks = targetKeys(t);
    const batches: CapTarget[] = t.scope === 'user' ? (() => { const size = ks.length <= 10 ? 1 : 20; const out: CapTarget[] = []; for (let i = 0; i < ks.length; i += size) out.push({ scope: 'user', users: ks.slice(i, i + size) }); return out; })() : [t];
    setBusy(true); setConflict(null); setProgress({ done: 0, total: ks.length });
    const got: ScopeResult[] = [];
    let conflicts: CapConflict[] | null = null;
    try {
      for (let i = 0; i < batches.length; i++) {
        try {
          const r = await set(batches[i], period, amount as number | null, i === 0 ? expected : undefined);
          got.push(...r.results);
        } catch (e) {
          if (e instanceof CapConflictError && i === 0) { conflicts = e.conflicts; break; }
          if (handleViewOnly(e)) { detached.current = true; onClose(); return; }
          // Whatever this batch and the rest were: not sent, or unknown. Say so per target, word for word.
          const msg = errorText(e);
          for (const k of batches.slice(i).flatMap(targetKeys)) got.push({ target: k, ok: false, message: msg });
          break;
        } finally { setProgress({ done: got.length, total: ks.length }); }
      }
    } finally {
      setBusy(false);
      await refresh();
    }
    if (conflicts) { if (detached.current) notify({ tone: 'bad', title: `${who[0].toUpperCase()}${who.slice(1)}: cap changed elsewhere; nothing sent`, detail: 'Open Set a cap again to see the new value.' }); else setConflict(conflicts); return; }
    const merged = [...(results ?? []).filter((p) => !got.some((x) => x.target === p.target)), ...got];
    const failed = merged.filter((r) => !r.ok);
    const done: CapDone = { target: t, period, amountUsd: amount as number | null, results: merged };
    if (!failed.length) {
      notify({ tone: 'ok', title: successTitle(done, nameOf), detail: 'Live on their next request.', action: onViewChange ? { label: 'View change', onClick: () => onViewChange(viewWho(t), merged.length === 1 ? merged[0].auditId : undefined) } : undefined });
      if (!detached.current) { setResults(merged); setAllDone(true); }
      return;
    }
    if (detached.current) { notify({ tone: 'bad', title: `Caps set for ${merged.length - failed.length} of ${merged.length}`, detail: failed.map((f) => `${nameOf(f.target)}: ${f.message}`).join(' · ') }); return; }
    setResults(merged);
  };
  const submit = () => { if (target && !disabled) void send(target, expectedFor(keys)); };
  const failed = results?.filter((r) => !r.ok) ?? [];
  const okRows = results?.filter((r) => r.ok) ?? [];
  const okNames = okRows.length === 1 ? `${short(nameOf(okRows[0].target), okRows[0].target)}'s new cap` : `the ${plural(okRows.length, 'new cap')}`;
  const retry = () => {
    if (!target || !failed.length) return;
    const t: CapTarget = scope === 'user' ? { scope: 'user', users: failed.map((f) => f.target) } : target;
    void send(t, expectedFor(targetKeys(t)));
  };
  /** "Set $25.00 anyway": send again, expecting what's there now. */
  const anyway = () => { if (!target || !conflict) return; for (const c of conflict) shown.current.get(c.target)?.set(period, { id: c.current.id, amountUsd: c.current.amountUsd }); void send(target, expectedFor(keys)); };

  // Keep a copy of unsent input while open (and while sending): a timed-out session brings it back after sign-in.
  useEffect(() => {
    if (!open || results) { clearPending(SETCAP_KEY); return; }
    const held: SetCapHeld = { scope, users, group, period, text, lock: !!lockScope };
    if (busy || text !== (seeded.current ?? '') || users.length || group) holdPending(SETCAP_KEY, held); else clearPending(SETCAP_KEY);
  }, [open, results, scope, users, group, period, text, busy, lockScope]);
  useEffect(() => () => clearPending(SETCAP_KEY), []);

  const dirty = !results && !conflict && !busy && (text !== (seeded.current ?? '') || (!lockScope && (users.length > 0 || !!group)))
    ? `You entered ${remove ? 'no cap' : invalid ? text : money(amount as number)} ${period} for ${who}.` : false;

  /** Cancel asks first when something was entered, like ✕ / Esc (the Sheet guards those). */
  const cancel = async () => { if (dirty && !(await confirmDiscard(dirty, DISCARD_TITLE))) return; onClose(); };

  /* ---------- the panel ---------- */
  const footer = results ? (
    <div className="flex flex-col-reverse gap-2 md:flex-row md:justify-end">
      <button type="button" className={BTN} disabled={busy} onClick={onClose}>Done</button>
      {failed.length > 0 && <button type="button" className={PRIMARY} disabled={busy} onClick={retry}>{busy ? label : `Retry ${failed.length === 1 ? short(nameOf(failed[0].target), failed[0].target) : plural(failed.length, 'failed target', 'failed')}`}</button>}
    </div>
  ) : conflict ? (
    <div className="flex flex-col-reverse gap-2 md:flex-row md:justify-end">
      <button type="button" className={BTN} disabled={busy} onClick={() => { void refresh(); onClose(); }}>{conflict.length === 1 && conflict[0].current.amountUsd !== null && conflict[0].current.id ? `Use ${money(conflict[0].current.amountUsd)} and close` : 'Keep theirs and close'}</button>
      <button type="button" className={danger ? DANGER : PRIMARY} disabled={busy} onClick={anyway}>{busy ? label : remove ? 'Remove anyway' : `Set ${money(amount as number)} anyway`}</button>
    </div>
  ) : (
    <div className="space-y-2">
      {slow && busy && <p role="status" className="text-xs text-fg-2">The gateway is taking a while. <button type="button" className="text-accent hover:underline" onClick={() => setSlow(false)}>Keep waiting</button> · <button type="button" className="text-accent hover:underline" onClick={() => { detached.current = true; onClose(); }}>Close and notify me when done</button></p>}
      {blockedWhy && !busy && <p className="text-xs text-fg-3">{blockedWhy}</p>}
      {/* The narrowest cap wins (docs/user-guide/spend-limits.md), so removing a wide one can leave people uncapped. */}
      {remove && !blockedWhy && !busy && scope === 'organization' && <p role="note" className="text-xs text-warn">Removing the organization cap leaves everyone without their own or a group {period} cap with no {period} limit.</p>}
      {remove && !blockedWhy && !busy && scope === 'rbac_group' && group && <p role="note" className="text-xs text-warn">Members of {group} without their own {period} cap fall back to another group&apos;s cap or the organization cap, or have no {period} limit.</p>}
      <div className="flex flex-col-reverse gap-2 md:flex-row md:justify-end">
        <button type="button" className={BTN} disabled={busy} onClick={() => { void cancel(); }}>Cancel</button>
        <button type="button" className={danger ? DANGER : PRIMARY} disabled={disabled} aria-busy={busy || undefined} onClick={submit}>{label}</button>
      </div>
    </div>
  );

  const doneNoun = scope === 'user' ? plural(results?.length ?? 0, 'person', 'people') : scope === 'rbac_group' ? `the ${group} group` : 'everyone';
  const title = results ? (failed.length ? `Caps set for ${results.length - failed.length} of ${results.length}` : `${remove ? 'Caps removed' : 'Caps set'} for ${doneNoun}`) : 'Set a cap';
  return (
    <Sheet open={open} onClose={onClose} title={title} width={480} busy={busy && !detached.current} dirty={dirty} dirtyTitle={DISCARD_TITLE} footer={footer} backLabel="Spend limits">
      {results ? (
        <div className="space-y-3 text-sm">
          <ul aria-label="Results" className="space-y-2">{results.map((r) => (
            <li key={r.target} className="flex gap-2">
              {r.ok ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-ok" aria-label="Done" /> : <XCircle size={15} className="mt-0.5 shrink-0 text-bad" aria-label="Failed" />}
              <div className="min-w-0"><div className="truncate text-fg">{nameOf(r.target)} <span className="text-fg-3">· {r.ok ? `${remove ? `no ${period} cap of their own` : `${money(amount as number)} ${period}`}${failed.length ? ' · live on the next request' : ''}` : 'not changed'}</span></div>
                {!r.ok && <div className="break-words font-mono text-xs text-fg-2">{r.message}</div>}</div>
            </li>
          ))}</ul>
          <p className="text-fg-2">{failed.length ? <>Nothing else changed. The list and the change history now show {okNames}.</> : <>Live on their next request.{allDone && <span className="text-fg-3"> Closing in {CLOSE_AFTER_MS / 1000} s…</span>}</>}</p>
        </div>
      ) : (
        <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm">
          {resumed && <p role="status" className={cn(box, 'border-line border-l-[3px] border-l-warn text-fg-2')}>{resumedLine('The cap')}</p>}
          <div><span className={lbl}>Who</span>
            {lockScope ? <p className="text-fg-2">{scope === 'user' ? (n === 1 ? nameOf(keys[0]) : `${plural(n, 'person', 'people')}: each person's own cap, which beats group and organization caps.`) : scope === 'rbac_group' ? `The ${group} group` : 'Everyone (organization cap)'}</p>
              : <Seg<ScopeId> ariaLabel="Who" value={scope} onChange={setScope} options={[{ id: 'user', label: 'People' }, { id: 'rbac_group', label: 'A group' }, { id: 'organization', label: 'Everyone' }]} />}
          </div>
          {scope === 'user' && !lockScope && (
            <div><span className={lbl}>People · {users.length} selected · up to {MAX_CAP_PEOPLE}</span>
              <PeoplePicker chips disabled={busy} people={people} selected={pickerSelected} onChange={(us) => { const set = new Set(us); setUsers(people.filter((p) => set.has(p.username)).map((p) => p.sub)); }}
                disabledWhy={(p) => (cantSignIn(accessOf(p)) ? ACCESS_LABEL[accessOf(p)].short.toLowerCase() : null)}
                note={(p) => { const c = capOf(p.sub); return c ? `${c.amountUsd == null ? 'unlimited' : money(c.amountUsd)} own cap` : 'no cap'; }} /></div>
          )}
          {scope === 'rbac_group' && !lockScope && (
            <div><span className={lbl}>Group</span>
              <input aria-label="Search groups" value={groupQ} onChange={(e) => setGroupQ(e.target.value)} placeholder={`Search ${plural(groups.length, 'group')}`} className="mb-1.5 w-full rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg outline-none focus:border-accent" />
              <div role="radiogroup" aria-label="Group" className="max-h-52 divide-y divide-line/60 overflow-y-auto rounded-ctl border border-line">
                {groups.filter((g) => g.toLowerCase().includes(groupQ.trim().toLowerCase())).map((g) => { const c = capOf(`group:${g}`); const m = groupStats.get(g) ?? 0; return (
                  <label key={g} className={cn('flex cursor-pointer items-center gap-2 px-3 py-1.5', group === g && 'bg-accent-soft')}>
                    <input type="radio" name="cap-group" checked={group === g} onChange={() => setGroup(g)} className="accent-[var(--accent)]" />
                    <span className="min-w-0 flex-1 truncate text-fg">{g}</span>
                    <span className="shrink-0 text-xs text-fg-3">{plural(m, 'person', 'people')} · {c ? `${c.amountUsd == null ? 'unlimited' : money(c.amountUsd)} ${period}` : 'no cap'}</span>
                  </label>
                ); })}
                {!groups.length && <p className="px-3 py-2 text-xs text-fg-3">No policy groups yet. Create one on Groups.</p>}
              </div>
            </div>
          )}
          <div><span className={lbl}>Period</span>
            <Seg<Period> ariaLabel="Period" value={period} onChange={setPeriod} options={PERIODS.map((p) => ({ id: p, label: PERIOD_LABEL[p] }))} />
            <span className="mt-1 block text-xs text-fg-3">UTC; weeks start Monday. Each period is enforced on its own, so a weekly cap works alongside a monthly one.</span></div>
          <label className="block"><span className={lbl}>{PERIOD_LABEL[period]} cap (USD)</span>
            <span className="relative block w-fit"><span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-3" aria-hidden>$</span>
              <input aria-label={`${PERIOD_LABEL[period]} cap (USD)`} value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" aria-invalid={invalid} placeholder="no cap" className={cn('w-36 rounded-ctl border border-line bg-panel py-1.5 pl-6 pr-2.5 tabular-nums text-fg outline-none focus:border-accent', invalid && 'border-bad')} /></span>
            <span className={cn('mt-1 block text-xs', invalid ? 'text-bad' : 'text-fg-3')}>{invalid ? 'Enter an amount such as 50 or 12.50.' : `Leave empty to remove ${scope === 'user' ? 'their own cap' : scope === 'rbac_group' ? 'the group cap' : 'the organization cap'}. $0 stops all their requests.`}</span>
            {!invalid && <span className="block text-xs text-fg-3">The preview updates 0.4 s after you stop typing.</span>}</label>

          {conflict ? <ConflictBox conflicts={conflict} nameOf={nameOf} /> : target && !invalid && (
            <section aria-label="What changes" aria-busy={pending || undefined}>
              <h3 className={lbl}>What changes · {period}{pending && <span className="ml-2 text-xs font-normal text-fg-3">updating…</span>}</h3>
              {previewFailed ? (
                <div role="alert" className={cn(box, 'border-line border-l-[3px] border-l-bad')}>
                  <p className="font-medium text-fg">Couldn&apos;t work out who this changes.</p>
                  <p className="mt-0.5 break-words font-mono text-xs text-fg-2">{errorText(preview.error)}</p>
                  <button type="button" className="mt-1 text-sm text-accent hover:underline" onClick={() => { void preview.refetch(); }}>Try again</button>
                </div>
              ) : !pv ? <p className="text-xs text-fg-3">Working out who this changes…</p> : (
                <div className={cn('space-y-2', pending && 'opacity-60')}>
                  <ScopeLine scope={scope} group={group} period={period} amount={amount} current={scope !== 'user' ? capOf(keys[0] ?? '') : undefined} />
                  <ul aria-label="Preview" className="max-h-56 divide-y divide-line/60 overflow-y-auto rounded-ctl border border-line">
                    {applies.map((r) => (
                      <li key={r.sub} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-1.5 text-xs">
                        <span className="min-w-0 flex-1 truncate text-sm text-fg">{r.email ?? r.username}</span>
                        <span className="tabular-nums text-fg-2">{capText(r.before)} → {capText(r.after)}</span>
                        <span className={cn('tabular-nums', r.over ? 'text-bad' : 'text-fg-3')}>{r.spendUsd === null ? 'spend unknown' : `spent ${money(r.spendUsd)}${r.after.amountUsd ? ` · ${Math.round((r.spendUsd / r.after.amountUsd) * 100)}% of the new cap` : ''}`}{r.over ? ' · stopped' : ''}</span>
                      </li>
                    ))}
                    {!applies.length && <li className="px-3 py-2 text-xs text-fg-3">{scope === 'organization' ? 'Nobody changes: everyone has a cap of their own or from a group.' : scope === 'rbac_group' ? 'Nobody changes: their own caps or a lower group cap still win.' : 'Nobody changes: that is already their cap.'}</li>}
                  </ul>
                  <p className="text-xs text-fg-3">{changeCount > applies.length && <>+{(changeCount - applies.length).toLocaleString('en-US')} more · </>}{plural(changeCount, 'person changes', 'people change')}{overCount ? `, ${overCount.toLocaleString('en-US')} already over` : ''}{keepCount ? `; ${plural(keepCount, 'other keeps', 'others keep')} their cap` : ''}.</p>
                  <p className="text-xs text-fg-3">{scope === 'user' ? ownCapNote(applies) : `With group mode ${groupLimitMode}, the ${groupLimitMode === 'max' ? 'highest' : 'lowest'} of a person's group caps applies; a person's own cap still wins.`} Live on their next request.{pv.spendAvailable === false ? ' Spend to date is unavailable, so nobody is shown as over.' : ''}</p>
                  {suspendedPicked.length + leftOut > 0 && <p className="text-xs text-fg-3">{plural(suspendedPicked.length + leftOut, 'suspended person is', 'suspended people are')} skipped: their cap belongs to offboarding (Restore access or Finish suspending on their page).</p>}
                  {overCount > 0 && <OverBox over={over} total={overCount} amount={amount} period={period} />}
                </div>
              )}
            </section>
          )}
        </fieldset>
      )}
    </Sheet>
  );
}

/** 07·2: under a person's own cap, what they'd otherwise get. Uses the preview's fallback (group / organization cap). */
function ownCapNote(rows: CapPreviewRow[]): string {
  const withFallback = rows.filter((r) => r.fallback?.source);
  if (!rows.length || rows.every((r) => !r.fallback)) return "A person's own cap beats group and organization caps.";
  if (!withFallback.length) return rows.length === 1 ? 'No group or organization cap applies to them.' : 'No group or organization caps apply to them.';
  const grp = withFallback.filter((r) => r.fallback!.source!.type === 'rbac_group').length;
  const org = withFallback.length - grp;
  const parts = [grp && `${plural(grp, 'has a group cap', 'have a group cap')}`, org && `${plural(org, 'gets the organization cap', 'get the organization cap')}`].filter(Boolean).join(', ');
  return `${rows.length === 1 ? 'They also have a cap from ' + (grp ? 'a group' : 'the organization') : `Of these, ${parts}`}; their own cap wins.`;
}
const viewWho = (t: CapTarget): string | null => (t.scope === 'user' ? (t.users.length === 1 ? t.users[0] : null) : t.scope === 'rbac_group' ? t.group : null);
function successTitle(d: CapDone, nameOf: (k: string) => string): string {
  const ks = targetKeys(d.target);
  const amt = d.amountUsd === null ? null : money(d.amountUsd);
  if (d.target.scope === 'rbac_group') return amt ? `Set the ${d.target.group} ${d.period} cap to ${amt}` : `Removed the ${d.target.group} ${d.period} cap`;
  if (d.target.scope === 'organization') return amt ? `Set the organization ${d.period} cap to ${amt}` : `Removed the organization ${d.period} cap`;
  if (ks.length === 1) { const who = short(nameOf(ks[0]), ks[0]); return amt ? `Set ${who}'s ${d.period} cap to ${amt}` : `Removed ${who}'s ${d.period} cap`; }
  return amt ? `Caps set for ${plural(ks.length, 'person', 'people')}` : `Removed caps for ${plural(ks.length, 'person', 'people')}`;
}
function ScopeLine({ scope, group, period, amount, current }: { scope: ScopeId; group: string; period: Period; amount: number | null; current?: SpendLimit }) {
  if (scope === 'user') return null;
  const now = current ? (current.amountUsd == null ? 'unlimited' : money(current.amountUsd)) : scope === 'organization' ? 'No organization cap' : 'no cap';
  return <p className="text-sm text-fg"><span className="font-medium">{scope === 'rbac_group' ? group : 'Everyone'}</span> <span className="tabular-nums text-fg-2">{now} → {amount === null ? 'no cap' : money(amount)} {period}</span></p>;
}
function OverBox({ over, total, amount, period }: { over: CapPreviewRow[]; total: number; amount: number | null; period: Period }) {
  const one = total === 1 && over[0];
  return (
    <div role="alert" className={cn(box, 'border-line border-l-[3px] border-l-bad text-fg-2')}>
      {one ? <><b className="font-semibold text-fg">{short(one.email, one.username)} has already spent {money(one.spendUsd ?? 0)} {THIS[period]}.</b> {amount === null ? 'Without their own cap, the cap that applies' : `A ${money(amount)} cap`} stops their requests from the next one until {resetWords(period)}.</>
        : <><b className="font-semibold text-fg">{total.toLocaleString('en-US')} people have already spent more than the cap {THIS[period]}.</b> It stops their requests from the next one until {resetWords(period)}.</>}
    </div>
  );
}
function ConflictBox({ conflicts, nameOf }: { conflicts: CapConflict[]; nameOf: (k: string) => string }): ReactNode {
  const money2 = (x: { id: string | null; amountUsd: number | null }) => (!x.id ? 'no cap' : x.amountUsd === null ? 'unlimited' : money(x.amountUsd));
  if (conflicts.length === 1) {
    const c = conflicts[0]; const at = hhmm(c.current.updatedAt); const by = c.current.updatedBy ? actorLabel(c.current.updatedBy) : null;
    return (
      <div role="alert" className={cn(box, 'border-line border-l-[3px] border-l-warn text-fg-2')}>
        <b className="font-semibold text-fg">{short(nameOf(c.target), c.target)}&apos;s cap changed while this was open.</b> It&apos;s now <b className="font-semibold text-fg">{money2(c.current)}</b> (was {money2(c.expected)} when you opened this){at || by ? ` · changed${by ? ` by ${by}` : ''}${at ? ` at ${at}` : ''}` : ''}. Nothing has been sent yet.
      </div>
    );
  }
  return (
    <div role="alert" className={cn(box, 'border-line border-l-[3px] border-l-warn text-fg-2')}>
      <b className="font-semibold text-fg">{conflicts.length} caps changed while this was open.</b> Nothing has been sent yet.
      <ul className="mt-1 space-y-0.5 text-xs">{conflicts.map((c) => <li key={c.target}>{nameOf(c.target)}: {money2(c.expected)} → {money2(c.current)}</li>)}</ul>
    </div>
  );
}
