// Shared pieces of the Spend limits page: breakpoints, cap wording, change sentences, the row menu and Remove.
import { useEffect, useState, type ReactNode } from 'react';
import { resolveCap, type Cap } from '@shared/caps';
import { ACCESS_LABEL, capMeasurable } from '@shared/access';
import { confirmAction, errorText, notify } from '@/components/feedback';
import type { MenuEntry } from '@/components/Menu';
import type { EffectiveSpendRow, Period, QuotaAuditRow, SpendLimit, UserRow } from '@/lib/api';
import { actorLabel, handleViewOnly, money } from '@/lib/caps';
import { CapConflictError, useCapRefresh, useSetCap, type CapExpected } from '@/lib/groups';

export const PERIOD_NOUN: Record<Period, string> = { daily: 'today', weekly: 'this week', monthly: 'this month' };
export const PERIOD_LABEL: Record<Period, string> = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
export const VIEWER = "Admins only. You're signed in as a viewer.";
export const linkBtn = 'text-xs text-accent hover:underline';
export const OUTLINE = 'inline-flex h-8 items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export const shortName = (r: { email: string | null; name?: string | null; userId?: string }) => (r.email ? r.email.split('@')[0] : r.name ?? r.userId?.slice(0, 8) ?? '—');

/** Width classes from media queries. jsdom matches nothing, which is the 1024 layout (full table, band below). */
export function useBreakpoint() {
  const q = (s: string) => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(s).matches;
  const read = () => ({ phone: q('(max-width: 767.98px)'), narrow: q('(max-width: 1023.98px)'), wide: q('(min-width: 1280px)') });
  const [bp, setBp] = useState(read);
  useEffect(() => {
    const on = () => setBp((p) => { const n = read(); return n.phone === p.phone && n.narrow === p.narrow && n.wide === p.wide ? p : n; });
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return bp;
}

/** "group gw-test" · "person" · "organization". */
export function capFrom(r: EffectiveSpendRow): string {
  const t = r.capSource?.type;
  if (t === 'rbac_group') { const g = (r.capSource as { rbac_group_id?: string; group?: string }).rbac_group_id ?? (r.capSource as { group?: string }).group; return g ? `group ${g}` : 'group'; }
  return t === 'organization' ? 'organization' : 'person';
}
export const groupOf = (r: EffectiveSpendRow) => (r.capSource?.type === 'rbac_group' ? String((r.capSource as { rbac_group_id?: string }).rbac_group_id ?? '') : null);
/** Only people who can sign in show a share (@shared/access), and never of a $0 cap. Same rule as the API. */
export const measurable = (r: EffectiveSpendRow) => (r.access ? capMeasurable(r.access) : !r.suspended) && !r.blocked && r.capUsd != null && r.utilization != null;
export const asCaps = (limits: SpendLimit[]): Cap[] => limits.map((l) => ({ id: l.id, scope: l.scope, period: l.period, amountUsd: l.amountUsd }));

/* ---------- cap changes as sentences ---------- */
interface RawLimit { scope?: { type?: string; rbac_group_id?: string; user_id?: string }; amount?: string | number | null; period?: string }
/** Audit before/after amounts are dollars (live 2.1.274: "amount 1 · period daily" for a $1.00 daily cap), unlike the
 *  spend_limits list, which sends cents. */
/** Audit entries carry the gateway's raw amount: USD cents as a string ("99800" = $998.00), like the caps list. */
const amountText = (x: RawLimit | null) => (x && x.amount != null ? `${money(Number(x.amount) / 100)} ${x.period ?? ''}`.trim() : 'none');
/** "Removed the daily cap on riley" · "$1.00 daily → none · console". Names come from the directory (id → email). */
export function describeChange(r: QuotaAuditRow, emailOf: (sub: string) => string | null): { title: ReactNode; detail: string; short: string } {
  const b = (r.before ?? null) as RawLimit | null, a = (r.after ?? null) as RawLimit | null;
  const cur = a ?? b; const s = cur?.scope;
  const per = cur?.period && cur.period !== 'monthly' ? `${cur.period} ` : '';
  const who = s?.type === 'rbac_group' ? s.rbac_group_id ?? '?' : s?.type === 'user' ? (s.user_id ? (emailOf(s.user_id)?.split('@')[0] ?? s.user_id.slice(0, 8)) : '?') : null;
  const kind = s?.type === 'rbac_group' ? 'group cap' : 'cap';
  const verb = r.kind === 'removed' || /delete/.test(r.action) ? 'Removed' : b ? 'Changed' : 'Set';
  const article = verb === 'Set' ? 'a' : 'the';
  // "a daily organization cap" but "an organization cap".
  const orgArticle = article === 'a' && !per ? 'an' : article;
  const isOrg = s?.type === 'organization' || !s;
  const title = isOrg ? <>{verb} {orgArticle} {per}organization cap</> : <>{verb} {article} {per}{kind} on <b className="font-semibold text-fg">{who}</b></>;
  const actor = actorLabel(r.actor);
  // One change to many people (Recent changes groups a bulk cap into one row).
  if (r.batch && r.batch.count > 1) {
    // Set or changed alike: everyone in the batch now has this amount (some may have had a cap before).
    const v = verb === 'Removed' ? 'Removed' : 'Set';
    const n = `${r.batch.count.toLocaleString('en-US')} people`;
    const detailN = v === 'Removed' ? actor : `${amountText(a)} · ${actor}`;
    return { title: <>{v} {per}caps on <b className="font-semibold text-fg">{n}</b></>, detail: detailN, short: `${v} ${per}caps on ${n}` };
  }
  const detail = verb === 'Removed' ? `${amountText(b)} · ${actor}` : verb === 'Changed' ? `${amountText(b)} → ${amountText(a)} · ${actor}` : `${amountText(a)} · ${actor}`;
  return { title, detail, short: isOrg ? `${verb} ${orgArticle} ${per}organization cap` : `${verb} ${article} ${per}${kind} on ${who}` };
}
export const whenShort = (iso?: string) => (iso ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : '—');
export const emailLookup = (directory: UserRow[], rows: EffectiveSpendRow[] = []) => {
  const m = new Map<string, string | null>();
  for (const r of rows) m.set(r.userId, r.email);
  for (const u of directory) m.set(u.sub, u.email);
  return (sub: string) => m.get(sub) ?? null;
};

/* ---------- row ⋯ menu (08 A / B) ---------- */
export interface RowActions {
  change: (r: EffectiveSpendRow) => void;
  remove: (r: EffectiveSpendRow) => void;
  changeGroup: (g: string) => void;
  changeOrg: () => void;
  history: (who: string) => void;
  open: (r: EffectiveSpendRow) => void;
}
/**
 * Only what applies to this row: someone who can't sign in gets no cap edits (the $0 cap belongs to offboarding;
 * Restore or Finish suspending lives on their page), and "Remove their cap" only shows when they have one of their own.
 * Viewers still see the edits, disabled with the reason.
 */
export function rowMenu(r: EffectiveSpendRow, writable: boolean, a: RowActions): { header: string; items: MenuEntry[] } {
  const src = r.capSource?.type;
  const g = groupOf(r);
  const off = !!r.suspended;
  const state = off ? (r.access ? ACCESS_LABEL[r.access].label.toLowerCase() : 'suspended') : null;
  const head = `${r.email ?? r.userId} · ${state ?? (src === 'user' ? `own cap ${r.capUsd == null ? 'unlimited' : money(r.capUsd)}` : src === 'rbac_group' ? `cap from group ${g}` : src === 'organization' ? 'cap from the organization' : 'no cap')}`;
  const admin = !writable ? VIEWER : false;
  const items: MenuEntry[] = [];
  if (!off) {
    if (src === 'user') {
      items.push({ id: 'change', label: 'Change cap…', onSelect: () => a.change(r), disabled: admin });
      items.push({ id: 'remove', label: 'Remove their cap…', onSelect: () => a.remove(r), disabled: admin });
    } else items.push({ id: 'give', label: 'Give them their own cap…', onSelect: () => a.change(r), disabled: admin });
    if (src === 'rbac_group' && g) items.push({ id: 'group', label: `Change the ${g} cap…`, onSelect: () => a.changeGroup(g), disabled: admin });
    if (src === 'organization') items.push({ id: 'org', label: 'Change the organization cap…', onSelect: () => a.changeOrg(), disabled: admin });
    items.push({ separator: true, id: 's1' });
  }
  items.push({ id: 'history', label: 'Cap history', onSelect: () => a.history(r.email ?? r.userId) });
  items.push({ id: 'open', label: off && writable ? (r.access === 'suspended' ? 'Open person to restore access' : 'Open person to finish suspending') : 'Open person', onSelect: () => a.open(r) });
  return { header: head, items };
}

/* ---------- Remove a cap (08 C – E) ---------- */
export interface RemoveTarget { kind: 'user'; sub: string; email: string | null; groups: string[]; spendUsd: number | null }
export interface RemoveScope { kind: 'rbac_group'; group: string; members: number }
export interface RemoveOrg { kind: 'organization' }
/**
 * The confirm dialog for removing a cap: the sentence says what applies after (group cap / organization cap /
 * unlimited, worked out from the live caps) and what they've spent. Red only if the cap that applies after stops them.
 * Success: notification with "View change". Failure: in the dialog with Retry; dismissed after a failure, a
 * notification stays with Retry.
 */
export function useRemoveCap({ limits, period: pagePeriod, mode, onViewChange }: { limits: SpendLimit[] | undefined; period: Period; mode: 'min' | 'max'; onViewChange: (who: string | null, entry?: string) => void }) {
  const set = useSetCap();
  const refresh = useCapRefresh();
  /** `period`: the cap's period (the caps list can show other periods than the page). */
  const go = async (t: RemoveTarget | RemoveScope | RemoveOrg, period: Period = pagePeriod): Promise<void> => {
    const caps = asCaps(limits ?? []);
    const key = t.kind === 'user' ? t.sub : t.kind === 'rbac_group' ? `group:${t.group}` : 'organization';
    const cap = (limits ?? []).find((l) => l.period === period && (t.kind === 'user' ? l.scope.type === 'user' && l.scope.user_id === t.sub : t.kind === 'rbac_group' ? l.scope.type === 'rbac_group' && l.scope.rbac_group_id === t.group : l.scope.type === 'organization'));
    const name = t.kind === 'user' ? (t.email?.split('@')[0] ?? t.sub.slice(0, 8)) : t.kind === 'rbac_group' ? t.group : 'organization';
    // The list this came from is older than the caps (removed elsewhere meanwhile): say so instead of doing nothing.
    if (!cap) { notify({ tone: 'info', title: t.kind === 'user' ? `${name} has no ${period} cap of their own now` : `There's no ${name} ${period} cap now`, detail: 'It changed since the list loaded. Nothing was sent.' }); await refresh(); return; }
    const was = cap.amountUsd == null ? 'unlimited' : money(cap.amountUsd);
    let body: ReactNode; let danger = false;
    if (t.kind === 'user') {
      const after = resolveCap({ sub: t.sub, groups: t.groups }, period, caps.filter((c) => c.id !== cap.id), mode);
      const then = !after.source ? <>No group or organization cap applies to them, so they&apos;ll be <b className="font-semibold text-fg">unlimited</b> {PERIOD_NOUN[period]}.</>
        : after.source.type === 'rbac_group' ? <>The <b className="font-semibold text-fg">{after.source.group}</b> group cap of {after.amountUsd == null ? 'unlimited' : money(after.amountUsd)} applies to them instead{mode === 'min' ? ' (the lowest of their group caps)' : ''}.</>
        : <>The organization cap of {after.amountUsd == null ? 'unlimited' : money(after.amountUsd)} applies to them instead.</>;
      danger = t.spendUsd != null && after.amountUsd != null && !!after.source && t.spendUsd >= after.amountUsd;
      body = <>
        <p><b className="font-semibold text-fg">{t.email ?? t.sub}</b> goes from {was} to no cap of their own. {then} {t.spendUsd != null ? `They've spent ${money(t.spendUsd)} so far.` : ''}</p>
        {danger && <p className="text-bad">That is already over the cap that applies after, so their requests are refused from the next one.</p>}
        <p>Live on their next request. You can set a cap again at any time; the change history keeps both.</p>
      </>;
    } else if (t.kind === 'rbac_group') {
      body = <><p>The <b className="font-semibold text-fg">{t.group}</b> group goes from {was} to no {period} group cap. Its {plural(t.members, 'person', 'people')} fall back to their other group caps, the organization cap, or no cap. Their own caps stay.</p><p>Live on their next request. The change history keeps both.</p></>;
    } else {
      body = <><p>The organization&apos;s {period} cap goes from {was} to none. People with no cap of their own or from a group become unlimited {PERIOD_NOUN[period]}.</p><p>Live on their next request. The change history keeps both.</p></>;
    }
    const expected: CapExpected = { [key]: { id: cap.id, amountUsd: cap.amountUsd } };
    let failure: string | null = null;
    let auditId: string | undefined;
    const ok = await confirmAction({
      title: t.kind === 'user' ? `Remove ${name}'s ${period} cap?` : t.kind === 'rbac_group' ? `Remove the ${t.group} ${period} cap?` : `Remove the organization ${period} cap?`,
      body, confirmLabel: 'Remove cap', busyLabel: 'Removing…', danger,
      run: async () => {
        try {
          const r = await set(t.kind === 'user' ? { scope: 'user', users: [t.sub] } : t.kind === 'rbac_group' ? { scope: 'rbac_group', group: t.group } : { scope: 'organization' }, period, null, expected);
          const res = r.results[0];
          if (!res?.ok) throw new Error(res?.message ?? 'The gateway did not confirm the change.');
          auditId = res.auditId; failure = null;
        } catch (e) {
          if (handleViewOnly(e)) { failure = "You're now a viewer; nothing was changed."; throw new Error(failure); }
          if (e instanceof CapConflictError) {
            const c = e.conflicts[0];
            expected[key] = { id: c.current.id, amountUsd: c.current.amountUsd };
            failure = `${name === 'organization' ? 'The organization' : name}'s cap changed while this was open: it's now ${!c.current.id ? 'no cap' : c.current.amountUsd == null ? 'unlimited' : money(c.current.amountUsd)}. Nothing was sent. Remove cap again to remove the new one.`;
            throw new Error(failure);
          }
          failure = errorText(e); throw e;
        } finally { await refresh(); }
      },
    });
    if (ok) {
      notify({ tone: 'ok', title: t.kind === 'user' ? `Removed ${name}'s ${period} cap` : t.kind === 'rbac_group' ? `Removed the ${t.group} ${period} cap` : `Removed the organization ${period} cap`, detail: 'Live on their next request.', action: { label: 'View change', onClick: () => onViewChange(t.kind === 'user' ? t.email ?? t.sub : t.kind === 'rbac_group' ? t.group : null, auditId) } });
    } else if (failure) {
      notify({ tone: 'bad', title: t.kind === 'user' ? `Couldn't remove ${name}'s cap` : `Couldn't remove the ${name} cap`, detail: failure, action: { label: 'Retry', onClick: () => { void go(t, period); } } });
    }
  };
  return go;
}
