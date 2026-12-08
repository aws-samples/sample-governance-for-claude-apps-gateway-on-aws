// The "Actions ▾" menu for one or more people: same items on the People bulk bar and a person's page header.
// Non-destructive actions (give view access, resend invite) run straight away and report on a status line;
// everything that removes access opens OffboardSheet to confirm first. Every action is always listed in the same
// order, destructive ones last in red: one that applies to nobody selected is disabled with the reason under it
// (an active person sees Restore greyed out with "Not suspended."), partly applicable ones say how many they cover.
// When nothing applies at all (the console admin, yourself) there's no menu, just the reason.
import { useState } from 'react';
import { Menu, type MenuEntry } from '@/components/Menu';
import { OffboardSheet, type OffboardPerson } from '@/components/people/OffboardSheet';
import { cn } from '@/components/ui';
import { useMe, useSetConsoleAccessMany } from '@/lib/access';
import { resendInvite } from '@/lib/onboarding';
import { accessOf, eligible, useOffboarding, type Op } from '@/lib/offboarding';
import { cantSignIn } from '@shared/access';
import { useQueryClient } from '@tanstack/react-query';

export function PeopleActions({ people, capsEnforced, onDone, align = 'left', label = 'Actions' }: {
  people: OffboardPerson[]; capsEnforced: boolean; onDone?: () => void; align?: 'left' | 'right'; label?: string;
}) {
  const me = useMe();
  const meta = useOffboarding(people.length > 0);
  const setMany = useSetConsoleAccessMany();
  const qc = useQueryClient();
  const [op, setOpState] = useState<Op | null>(null);
  // The sheet works on the people selected when it opened: the list refreshes (and the selection may clear) as it runs.
  const [frozen, setFrozen] = useState<OffboardPerson[]>([]);
  const [ran, setRan] = useState(false);
  const setOp = (o: Op | null) => { if (o) { setFrozen(people); setRan(false); } setOpState(o); };
  const closeSheet = () => { setOpState(null); if (ran) onDone?.(); };
  const [status, setStatus] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  type Action = Op | 'viewer' | 'resend';
  // true, or why it doesn't apply to this person (shown under a disabled item). Offboarding reasons come from eligible().
  const viewReason = (p: OffboardPerson): true | string => {
    const a = accessOf(p);
    if (p.console === 'admin') return "That's the admin (set at deploy).";
    if (p.console === 'viewer') return 'Already has view-only access.';
    if (a === 'removed') return 'Removed from the directory.';
    if (a === 'drift' || cantSignIn(a)) return 'Suspended. Restore access first.';
    return true;
  };
  const resendReason = (p: OffboardPerson): true | string =>
    p.status !== 'FORCE_CHANGE_PASSWORD' ? 'Already accepted the invite.' : !p.enabled || accessOf(p) !== 'invited' ? 'Sign-in is off. Restore access first.' : true;
  const reasonOf = (o: Action, p: OffboardPerson) => (o === 'viewer' ? viewReason(p) : o === 'resend' ? resendReason(p) : eligible(o, p, me));
  const canView = (p: OffboardPerson) => viewReason(p) === true;
  const canResend = (p: OffboardPerson) => resendReason(p) === true;
  const count = (o: Action) => people.filter((p) => reasonOf(o, p) === true).length;
  const hint = (o: Action) => { const n = count(o); return people.length > 1 && n > 0 && n < people.length ? `Applies to ${n} of ${people.length}` : undefined; };
  // Applies to nobody selected: the reason they share, or a general line when it differs per person.
  const blocked = (o: Action): string | false => {
    if (count(o) > 0) return false;
    const rs = [...new Set(people.map((p) => reasonOf(o, p)))];
    return rs.length === 1 && typeof rs[0] === 'string' ? rs[0] : "Doesn't apply to anyone selected.";
  };
  // Suspend on someone whose sign-in is already off finishes the job (blocks requests on sessions they have).
  const finishing = people.length > 0 && people.every((p) => { const a = accessOf(p); return a === 'signin_off' || a === 'suspend_incomplete'; });

  const giveView = async () => {
    setBusy(true); setStatus(null);
    const r = await setMany(people.filter(canView).map((p) => p.username), 'viewer');
    setBusy(false);
    setStatus({ text: `${r.done ? `Gave view-only access to ${r.done} ${r.done === 1 ? 'person' : 'people'}.` : ''}${r.failed.length ? ` ${r.failed.length} failed: ${r.failed.map((f) => f.message).join('; ')}` : ''}`.trim(), bad: r.failed.length > 0 });
    if (!r.failed.length) onDone?.();
  };
  const resend = async () => {
    setBusy(true); setStatus(null);
    const todo = people.filter(canResend);
    const failed: string[] = [];
    for (const p of todo) { try { await resendInvite(p.username); } catch (e) { const b = (e as { body?: { message?: string } }).body; failed.push(`${p.email ?? p.username}: ${b?.message ?? (e as Error).message}`); } }
    await qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && q.queryKey[0].startsWith('/users') });
    setBusy(false);
    setStatus({ text: `${todo.length - failed.length ? `Invite resent to ${todo.length - failed.length}.` : ''}${failed.length ? ` ${failed.length} failed: ${failed.join('; ')}` : ''}`.trim(), bad: failed.length > 0 });
  };

  type Item = Extract<MenuEntry, { onSelect: unknown }> & { op: Action };
  // Instant actions also wait while one is running; the sheet ones are confirmed in the sheet.
  const off = (o: Action, instant = false) => blocked(o) || (instant && busy ? 'Working…' : false);
  const sections: Array<{ heading?: string; items: Item[] }> = [
    { heading: 'Admin Center access', items: [
      { op: 'viewer', id: 'viewer', label: 'Give view-only access', onSelect: giveView, disabled: off('viewer', true), hint: hint('viewer') },
      { op: 'no-console', id: 'no-console', label: 'Remove Admin Center access…', onSelect: () => setOp('no-console'), disabled: off('no-console'), hint: hint('no-console') },
    ] },
    { items: [
      { op: 'resend', id: 'resend', label: 'Resend invite', onSelect: resend, disabled: off('resend', true), hint: hint('resend') },
      { op: 'restore', id: 'restore', label: 'Restore access…', onSelect: () => setOp('restore'), disabled: off('restore'), hint: hint('restore') },
    ] },
    { items: [
      { op: 'suspend', id: 'suspend', label: finishing ? 'Finish suspending…' : 'Suspend…', danger: true, onSelect: () => setOp('suspend'), disabled: off('suspend'), hint: hint('suspend') ?? (finishing ? 'Sign-in is off already; this blocks requests on sessions they have.' : 'Reversible. Cuts sign-in and Claude requests.') },
      { op: 'revoke-invite', id: 'revoke-invite', label: 'Revoke invite…', danger: true, onSelect: () => setOp('revoke-invite'), disabled: off('revoke-invite'), hint: hint('revoke-invite') },
      { op: 'remove', id: 'remove', label: 'Remove permanently…', danger: true, onSelect: () => setOp('remove'), disabled: off('remove'), hint: hint('remove') },
    ] },
  ];
  const anyApplies = sections.some((s) => s.items.some((x) => count(x.op) > 0));
  const items: MenuEntry[] = [];
  sections.forEach((s, i) => {
    if (items.length) items.push({ separator: true, id: `s${i}` });
    if (s.heading) items.push({ heading: s.heading, id: `h${i}` });
    items.push(...s.items.map(({ op: _op, ...x }) => x));
  });
  // Nothing applies at all: say why instead of a menu where every item is greyed out (one person: their reason,
  // e.g. the console admin or yourself).
  const none = people.length === 1 ? (() => { const r = eligible('suspend', people[0], me); return r === true ? 'No actions apply.' : r; })() : 'No actions apply to anyone selected.';

  return (
    <>
      {anyApplies ? <Menu label={label} items={items} align={align} /> : people.length > 0 && <span className="text-xs text-fg-3">{none}</span>}
      {status?.text && <span role="status" className={cn('text-xs', status.bad ? 'text-bad' : 'text-fg-3')}>{status.text}</span>}
      {op && (
        <OffboardSheet open={!!op} onClose={closeSheet} op={op} people={frozen} me={me}
          capsEnforced={meta.data?.capsEnforced ?? capsEnforced} sessionTtlHours={meta.data?.sessionTtlHours ?? 1} auditRetentionDays={meta.data ? meta.data.auditRetentionDays : undefined}
          onDone={() => setRan(true)} />
      )}
    </>
  );
}
