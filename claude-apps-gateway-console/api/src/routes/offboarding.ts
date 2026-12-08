// Offboarding: two steps, both admin only (the router refuses viewers; the stack routes them only when people
// management is on).
//
//   GET  /people/offboarding                     records of everyone suspended or removed, plus what the UI needs to say
//   POST /people/:username/suspend               { reason?, note? }  reversible: sign-in off, $0 cap, console access off
//   POST /people/:username/restore               { note? }           undo a suspension (sign-in, prior cap, console access)
//   POST /people/:username/remove                { reason?, note? }  permanent: deletes the Cognito user; finished suspensions only
//   POST /people/:username/revoke-invite         { reason?, note? }  permanent: deletes an invite nobody accepted
//
// Why each step:
// - Cognito disable + global sign-out stop new sign-ins and refreshes. They can't touch the gateway's own session token
//   (valid up to session.ttl_hours), so the person's own monthly cap is set to $0 as well: caps apply on the next
//   request. Their previous own cap is saved in the record so Restore can put it back.
// - Console access is checked live against Cognito groups (60 s cache, cleared here), so leaving console-viewers ends
//   console access. App groups stay, so Restore is one click and the record shows what they had.
// - Removing deletes the Cognito user. Spend history (gateway Postgres), audit logs and metrics are keyed by sub and
//   are not touched; the record keeps the email ↔ sub mapping so they stay labelled. Their own caps (the suspension's
//   $0 and any daily/weekly ones) go once no session they had can still be open: a gateway session lasts
//   session.ttl_hours and can't be refreshed after the suspension (sign-in off, signed out everywhere). Removed later
//   than that, the caps go with the removal; sooner, the $0 stays until then and sweepRemovedCaps deletes it (run on
//   an admin's next People or Spend limits read, and after every removal). Before 2026-10-17 the $0 stayed
//   for good, so caps of removed people piled up; the sweep clears those too.
// - Suspend is safe to run again: it finishes a suspension that didn't complete, or one where sign-in was turned off
//   outside the console (access suspend_incomplete / signin_off, shared/access.ts). Only a finished one is refused.
//   Restore also works when sign-in was turned back on outside the console while the record says suspended (drift).
// The admin seat (CONSOLE_ADMIN_EMAIL) and the caller can't be offboarded. Every action logs console.offboard.
import {
  AdminAddUserToGroupCommand, AdminDeleteUserCommand, AdminDisableUserCommand, AdminEnableUserCommand, AdminListGroupsForUserCommand,
  AdminRemoveUserFromGroupCommand, AdminUserGlobalSignOutCommand, ListUsersCommand, type UserType,
} from '@aws-sdk/client-cognito-identity-provider';
import { getCtx } from '../core/ctx.js';
import { cached, invalidate } from '../core/cache.js';
import { HttpError, bad, ok, onboardingWrites, route, type Req, type Res, type Route } from '../core/http.js';
import { accessCachePrefix, roleFor } from '../core/access.js';
import { loadConfig } from '../core/config.js';
import { deriveAccess, getRecord, latest, listRecords, putRecord, REASONS, summary, type Action, type HistoryEntry, type PersonRecord, type Reason, type Step } from '../core/people-records.js';
import type { SpendLimit } from '../core/admin.js';
import { removeOwnCaps, setMonthlyCaps, userCaps } from './caps.js';
import { allLimits, monthlyRowFor } from './quotas.js';
import { directory } from './users.js';
import { refreshPeople } from '../core/directory.js';

export const MAX_NOTE = 500;
const actor = (req: Req) => req.access?.email ?? String(req.claims.email ?? 'unknown');
const conflict = (error: string, message: string): Res => ({ status: 409, body: { error, message } });
const attr = (u: UserType, n: string) => u.Attributes?.find((a) => a.Name === n)?.Value;

/** Audit-log retention the deploy set (CONSOLE_AUDIT_LOG_RETENTION_DAYS → Lambda env); null = kept forever. */
export function auditRetentionDays(): number | null {
  const raw = process.env.CONSOLE_AUDIT_LOG_RETENTION_DAYS?.trim();
  if (!raw) return 365; // the stack's default
  if (raw === 'never') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 365;
}

function parseBody(req: Req, withReason: boolean): { ok: true; reason: Reason | null; note: string | null } | { ok: false; res: Res } {
  const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { reason?: unknown; note?: unknown };
  let reason: Reason | null = null;
  if (withReason && b.reason !== undefined && b.reason !== null && b.reason !== '') {
    if (!REASONS.includes(b.reason as Reason)) return { ok: false, res: bad(`Reason must be one of ${REASONS.join(', ')}.`) };
    reason = b.reason as Reason;
  }
  let note: string | null = null;
  if (b.note !== undefined && b.note !== null) {
    if (typeof b.note !== 'string') return { ok: false, res: bad('The note must be text.') };
    note = b.note.trim() || null;
    if (note && note.length > MAX_NOTE) return { ok: false, res: bad(`Keep the note under ${MAX_NOTE} characters.`) };
  }
  return { ok: true, reason, note };
}

interface Person { u: UserType; username: string; sub: string; email: string | null; groups: string[]; enabled: boolean; status: string }
async function lookup(username: string): Promise<Person> {
  const { aws, s } = getCtx();
  const found = await aws.cognito.send(new ListUsersCommand({ UserPoolId: s.cognitoUserPoolId, Filter: `username = "${username.replace(/["\\]/g, '')}"`, Limit: 1 }));
  const u = found.Users?.[0];
  if (!u) throw new HttpError(404, 'user_not_found');
  const groups = ((await aws.cognito.send(new AdminListGroupsForUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: u.Username! }))).Groups ?? []).map((g) => g.GroupName!);
  return { u, username: u.Username!, sub: attr(u, 'sub') ?? u.Username!, email: attr(u, 'email')?.toLowerCase() ?? null, groups, enabled: u.Enabled !== false, status: u.UserStatus ?? 'UNKNOWN' };
}

/** Refuses the admin seat and the caller; returns a 409 to send, or null. */
function guard(req: Req, p: Person): Res | null {
  if (roleFor(p.groups, p.email).role === 'admin') return conflict('is_admin', "That's the admin. Admin is set when the Admin Center is deployed (CONSOLE_ADMIN_EMAIL).");
  if (req.access?.username === p.username || (p.email && req.access?.email?.toLowerCase() === p.email)) return conflict('self', "You can't offboard yourself.");
  return null;
}

/** Runs one step; a failure is recorded, never thrown, so the rest still run and the admin sees what's left. */
async function step(steps: Step[], name: string, fn: () => Promise<string>): Promise<boolean> {
  try { steps.push({ step: name, ok: true, message: await fn() }); return true; }
  catch (e) { steps.push({ step: name, ok: false, message: (e as Error).message || (e as Error).name }); return false; }
}

function entry(req: Req, action: Action, reason: Reason | null, note: string | null, steps: Step[]): HistoryEntry {
  return { action, at: new Date().toISOString(), by: actor(req), reason, note, steps };
}
function log(req: Req, action: Action, p: Person, extra: Record<string, unknown>) {
  console.log(JSON.stringify({ evt: 'console.offboard', action, actor: actor(req), at: new Date().toISOString(), username: p.username, sub: p.sub, email: p.email, ...extra }));
}
/** After a change to this person: the shared directory copy re-reads them, and their cached access and caps go. */
async function done(p: Person) { await refreshPeople([p.username]).catch(() => {}); invalidate(accessCachePrefix(p.username)); invalidate('admin:'); }

/** Clock skew allowed between the gateway (which mints sessions) and the console. */
const SKEW_MS = 5 * 60_000;
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
/**
 * When the last gateway session this person could hold expires. Sessions can't be refreshed once they're suspended
 * (sign-in off, signed out everywhere), so it's the latest suspension plus session.ttl_hours. Without a suspension on
 * record (sign-in turned off outside the console), it counts from `fallback` (the removal).
 */
export function sessionsEndAt(r: Pick<PersonRecord, 'history'>, ttlHours: number, fallback: number): number {
  const sus = latest(r as PersonRecord, 'suspended');
  const from = sus ? Date.parse(sus.at) : fallback;
  return (Number.isFinite(from) ? from : fallback) + ttlHours * 3600e3 + SKEW_MS;
}
const CAP_CLEARED = (at: number) => `Their own caps were removed at ${utc(at)} UTC, once no session they had could still be open.`;

/**
 * Delete the own caps of people the console removed, once no session they had can still be open. Never touches anyone
 * still in the directory. Returns what it did; a failure is logged and retried on the next sweep.
 */
export async function sweepRemovedCaps(now = Date.now()): Promise<{ removed: string[]; failed: string[] }> {
  const { aws, s } = getCtx();
  const out = { removed: [] as string[], failed: [] as string[] };
  const cfg = await loadConfig(aws, s);
  if (!cfg.admin.enabled) return out;
  const gone = (await listRecords()).filter((r) => r.state === 'removed' || r.state === 'invite_revoked');
  if (!gone.length) return out;
  const withCaps = new Set((await allLimits()).filter((l) => l.scope.type === 'user' && l.scope.user_id).map((l) => l.scope.user_id!));
  const ttl = cfg.session.ttl_hours ?? 1;
  const due = gone.filter((r) => withCaps.has(r.sub) && sessionsEndAt(r, ttl, Date.parse(r.updatedAt) || now) <= now);
  if (!due.length) return out;
  const live = new Set((await directory()).map((p) => p.sub));
  for (const r of due) {
    if (live.has(r.sub)) continue; // back in the directory under the same sub: not ours to clean up
    try {
      const n = await removeOwnCaps(r.sub);
      out.removed.push(r.sub);
      // Finish the removal's cap step in the record (it said the cap stays until now).
      const last = [...r.history].reverse().find((h) => h.action === 'removed' || h.action === 'invite_revoked');
      if (last && n) {
        const steps = [...last.steps.filter((x) => x.step !== 'cap'), { step: 'cap', ok: true, message: CAP_CLEARED(now) }];
        await putRecord({ ...r, updatedAt: new Date(now).toISOString(), history: r.history.map((h) => (h === last ? { ...h, steps } : h)) })
          .catch((e) => console.log(JSON.stringify({ evt: 'console.offboard', action: 'caps_cleared', sub: r.sub, recordError: (e as Error).message })));
      }
      console.log(JSON.stringify({ evt: 'console.offboard', action: 'caps_cleared', actor: 'console', at: new Date(now).toISOString(), sub: r.sub, email: r.email, caps: n }));
    } catch (e) {
      out.failed.push(r.sub);
      console.log(JSON.stringify({ evt: 'console.offboard', action: 'caps_cleared', actor: 'console', at: new Date(now).toISOString(), sub: r.sub, error: (e as Error).message }));
    }
  }
  return out;
}
/**
 * The sweep, at most once a minute per API instance, for admin requests where people writes are on (a viewer's read
 * never writes). Best effort: the page it rides on never fails because of it.
 */
export async function maybeSweepRemovedCaps(req: Req): Promise<void> {
  if (!onboardingWrites() || req.access?.role !== 'admin') return;
  await cached('offboard:sweep', TTL_SWEEP, () => sweepRemovedCaps().catch((e) => {
    console.log(JSON.stringify({ evt: 'console.offboard', action: 'caps_cleared', actor: 'console', error: (e as Error).message }));
    return { removed: [], failed: [] };
  }));
}
const TTL_SWEEP = 60_000;

export const offboardingReadRoutes: Route[] = [
  route('GET', '/people/offboarding', async () => {
    const { aws, s } = getCtx();
    const [records, cfg] = await Promise.all([listRecords().catch(() => []), loadConfig(aws, s).catch(() => null)]);
    return ok({
      records: records.map((r) => ({ sub: r.sub, username: r.username, email: r.email, groups: r.groups, consoleRole: r.consoleRole, invitedAt: r.invitedAt, spendAtOffboard: r.spendAtOffboard, history: r.history, ...summary(r) }))
        .sort((a, b) => String(b.removedAt ?? b.suspendedAt ?? '').localeCompare(String(a.removedAt ?? a.suspendedAt ?? ''))),
      reasons: REASONS,
      auditRetentionDays: auditRetentionDays(),
      sessionTtlHours: cfg?.session.ttl_hours ?? 1,
      capsEnforced: cfg?.admin.enabled ?? false,
    });
  }),
];

export const offboardingWriteRoutes: Route[] = [
  route('POST', '/people/:username/suspend', async (req, prm) => {
    const { aws, s } = getCtx();
    const body = parseBody(req, true); if (!body.ok) return body.res;
    const p = await lookup(prm.username);
    const g = guard(req, p); if (g) return g;
    if (p.enabled && p.status === 'FORCE_CHANGE_PASSWORD') return conflict('invite_pending', "They haven't accepted the invite yet. Revoke the invite instead.");

    const cfg = await loadConfig(aws, s);
    const existing = await getRecord(p.sub);
    let own: SpendLimit | null | undefined; // undefined = couldn't read
    if (cfg.admin.enabled) { try { own = (await userCaps('monthly')).get(p.sub) ?? null; } catch { own = undefined; } }
    // Suspend is also how an unfinished suspension, or a sign-in turned off outside the console, gets finished: only a
    // finished one (sign-in off and their own cap $0) is refused.
    const access = deriveAccess({ user: { enabled: p.enabled, status: p.status }, record: existing, capsEnforced: cfg.admin.enabled, ownMonthlyCents: own === undefined ? undefined : own?.amount ?? null });
    if (access === 'suspended') return conflict('already_suspended', 'Already suspended.');

    // Snapshot first, so Restore knows what to put back. A read failure is recorded, not fatal. Suspending again keeps
    // the cap saved the first time: by now their own cap may be the $0 this suspension set.
    let prior: PersonRecord['priorMonthlyCapCents'];
    if (existing?.state === 'suspended' && existing.priorMonthlyCapCents !== undefined) prior = existing.priorMonthlyCapCents;
    else if (!cfg.admin.enabled) prior = null;
    else prior = own === undefined ? 'unknown' : own ? own.amount : null;
    // Their month-to-date spend for the record: one by-id read (the page's access labels and the meter's 7-day Logs
    // check aren't needed here; together they added ~14 s to a suspend at 5,000 people in the scale test).
    const row = cfg.admin.enabled ? await monthlyRowFor(p.sub).catch(() => undefined) : undefined;
    const viewer = p.groups.includes(s.cognitoViewerGroup) || roleFor(p.groups, p.email).strayAdmin;
    // Suspending again after console access was already removed: keep the role saved the first time.
    const consoleRole = viewer ? 'viewer' : existing?.state === 'suspended' ? existing.consoleRole : null;

    // Sign-in off first: if that fails, nothing else has changed.
    const steps: Step[] = [];
    if (p.enabled) {
      await aws.cognito.send(new AdminDisableUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username }));
      steps.push({ step: 'sign_in', ok: true, message: 'Sign-in turned off.' });
    } else steps.push({ step: 'sign_in', ok: true, message: 'Sign-in was already off.' });

    const record: PersonRecord = {
      ...(existing ?? { history: [] }),
      sub: p.sub, username: p.username, email: p.email, state: 'suspended', groups: existing?.state === 'suspended' ? existing.groups : p.groups, consoleRole,
      priorMonthlyCapCents: prior, invitedAt: p.u.UserCreateDate?.toISOString() ?? existing?.invitedAt ?? null,
      spendAtOffboard: row ? { period: row.period, spendUsd: row.spendUsd, capUsd: row.capUsd, capSource: row.capSource?.type ?? null, at: new Date().toISOString() } : null,
      updatedAt: new Date().toISOString(),
    } as PersonRecord;
    // The record holds the prior cap; without it Restore can't put the cap back, so stop here (Restore still works).
    try { await putRecord({ ...record, history: [...record.history, entry(req, 'suspended', body.reason, body.note, steps)] }); }
    catch (e) {
      log(req, 'suspended', p, { partial: true, error: (e as Error).message });
      await done(p);
      return { status: 502, body: { error: 'record_failed', message: `Sign-in is off, but the offboarding record couldn't be saved (${(e as Error).message}), so nothing else was changed. Suspend again to finish, or restore access.`, steps } };
    }

    await step(steps, 'sessions', async () => { await aws.cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username })); return 'Signed out everywhere.'; });
    if (cfg.admin.enabled) {
      await step(steps, 'cap', async () => { const [r] = await setMonthlyCaps([p.sub], '0'); if (!r.ok) throw new Error(r.message); return 'Monthly cap set to $0 (Claude requests blocked now).'; });
    } else steps.push({ step: 'cap', ok: false, message: 'Spend caps are off on this gateway, so requests on an already-issued session work until it expires.' });
    if (viewer) {
      await step(steps, 'console', async () => {
        if (p.groups.includes(s.cognitoViewerGroup)) await aws.cognito.send(new AdminRemoveUserFromGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username, GroupName: s.cognitoViewerGroup }));
        if (p.groups.includes(s.cognitoAdminGroup)) await aws.cognito.send(new AdminRemoveUserFromGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username, GroupName: s.cognitoAdminGroup }));
        return 'Admin Center access removed.';
      });
    }
    // The first save already holds the prior cap; this one adds how the later steps went. If it fails, say so: the
    // record then shows those steps as not run.
    await putRecord({ ...record, history: [...record.history, entry(req, 'suspended', body.reason, body.note, steps)] })
      .catch((e) => steps.push({ step: 'record', ok: false, message: `Couldn't save how these steps went to the offboarding record (${(e as Error).message}). Suspend again to record them.` }));
    log(req, 'suspended', p, { reason: body.reason, priorMonthlyCapCents: prior, failed: steps.filter((x) => !x.ok).map((x) => x.step) });
    await done(p);
    return ok({ username: p.username, sub: p.sub, email: p.email, state: 'suspended', steps });
  }),

  route('POST', '/people/:username/restore', async (req, prm) => {
    const { aws, s } = getCtx();
    const body = parseBody(req, false); if (!body.ok) return body.res;
    const p = await lookup(prm.username);
    const g = guard(req, p); if (g) return g;
    const cfg = await loadConfig(aws, s);
    const rec = await getRecord(p.sub);
    // Sign-in on and no suspension on record: nothing to restore. Sign-in on but the record still says suspended (it
    // was turned back on outside the console): Restore finishes it (cap and console access back, record updated).
    if (p.enabled && rec?.state !== 'suspended') return conflict('not_suspended', "They aren't suspended.");

    const steps: Step[] = [];
    if (!p.enabled) {
      await aws.cognito.send(new AdminEnableUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username }));
      steps.push({ step: 'sign_in', ok: true, message: 'Sign-in turned back on.' });
    } else steps.push({ step: 'sign_in', ok: true, message: 'Sign-in was already on.' });
    if (cfg.admin.enabled) {
      await step(steps, 'cap', async () => {
        const prior = rec?.priorMonthlyCapCents;
        if (prior === undefined || prior === 'unknown') {
          // No record of the old cap: only lift the $0 the suspension set; leave any other cap alone.
          const cur = (await userCaps('monthly')).get(p.sub);
          if (cur?.amount !== '0') return 'Cap left as it is.';
          const [r] = await setMonthlyCaps([p.sub], null); if (!r.ok) throw new Error(r.message);
          return 'The $0 cap was removed. Their earlier cap is unknown, so set one if they need it.';
        }
        const [r] = await setMonthlyCaps([p.sub], prior); if (!r.ok) throw new Error(r.message);
        return prior === null ? 'The $0 cap was removed (they had no cap of their own).' : `Monthly cap back to $${(Number(prior) / 100).toFixed(2).replace(/\.00$/, '')}.`;
      });
    }
    if (rec?.consoleRole === 'viewer') {
      await step(steps, 'console', async () => { await aws.cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username, GroupName: s.cognitoViewerGroup })); return 'View-only Admin Center access back.'; });
    }
    // The $0 cap still in place means they can sign in but every request is refused: the record stays suspended, so
    // the People list shows the drift and Restore again finishes it.
    const capFailed = steps.some((x) => x.step === 'cap' && !x.ok);
    const state = capFailed ? 'suspended' : 'active';
    if (rec) await putRecord({ ...rec, state, updatedAt: new Date().toISOString(), history: [...rec.history, entry(req, 'restored', null, body.note, steps)] })
      .catch((e) => steps.push({ step: 'record', ok: false, message: `Couldn't update the offboarding record: ${(e as Error).message}` }));
    log(req, 'restored', p, { failed: steps.filter((x) => !x.ok).map((x) => x.step) });
    await done(p);
    return ok({ username: p.username, sub: p.sub, email: p.email, state, steps });
  }),

  route('POST', '/people/:username/remove', async (req, prm) => {
    const { aws, s } = getCtx();
    const body = parseBody(req, true); if (!body.ok) return body.res;
    const p = await lookup(prm.username);
    const g = guard(req, p); if (g) return g;
    if (p.enabled) return conflict('not_suspended', 'Suspend them first. Removing is only for people who are already suspended.');
    const cfg = await loadConfig(aws, s);
    const rec = await getRecord(p.sub);
    // Only a finished suspension: sign-in off and, with caps on, their own cap at $0, so a gateway session they still hold
    // is blocked until it expires. Sign-in turned off outside the console, or a suspension whose cap step failed, isn't:
    // Suspend finishes those. An unreadable cap counts as unfinished unless the record says the suspension finished.
    let own: SpendLimit | null | undefined;
    if (cfg.admin.enabled) { try { own = (await userCaps('monthly')).get(p.sub) ?? null; } catch { own = undefined; } }
    const access = deriveAccess({ user: { enabled: p.enabled, status: p.status }, record: rec, capsEnforced: cfg.admin.enabled, ownMonthlyCents: own === undefined ? undefined : own?.amount ?? null });
    if (access !== 'suspended') return conflict('suspend_unfinished', 'Finish the suspension first: Suspend signs them out everywhere and sets their own cap to $0. Removing is only for people whose suspension is finished.');
    const steps: Step[] = [{ step: 'delete', ok: true, message: 'Removed from the directory.' }];
    const base: PersonRecord = rec ?? {
      sub: p.sub, username: p.username, email: p.email, state: 'suspended', groups: p.groups, consoleRole: null, priorMonthlyCapCents: 'unknown',
      invitedAt: p.u.UserCreateDate?.toISOString() ?? null, spendAtOffboard: null, history: [], updatedAt: new Date().toISOString(),
    };
    // Their own caps go once no session they had can still be open; until then the $0 is what blocks one.
    const now = Date.now();
    const endsAt = sessionsEndAt(base, cfg.session.ttl_hours ?? 1, now);
    const capsNow = cfg.admin.enabled && endsAt <= now;
    if (cfg.admin.enabled && !capsNow) steps.push({ step: 'cap', ok: true, message: `Their $0 cap stays until ${utc(endsAt)} UTC, when the last session they could still have expires. The Admin Center removes it after that, the next time an admin opens People or Spend limits.` });
    // Record first: once the user is deleted, it's the only place their email ↔ sub mapping lives.
    const removed = { ...base, email: base.email ?? p.email, state: 'removed' as const, updatedAt: new Date().toISOString() };
    const e1 = entry(req, 'removed', body.reason, body.note, steps);
    await putRecord({ ...removed, history: [...base.history, e1] });
    try { await aws.cognito.send(new AdminDeleteUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username })); }
    catch (e) { await putRecord(base).catch(() => undefined); throw e; }
    if (capsNow) {
      await step(steps, 'cap', async () => { const n = await removeOwnCaps(p.sub); return n ? 'Their own caps were removed: no session they had can still be open.' : 'They had no cap of their own.'; });
      await putRecord({ ...removed, history: [...base.history, { ...e1, steps }] })
        .catch((e) => steps.push({ step: 'record', ok: false, message: `Couldn't save the cap step to the offboarding record: ${(e as Error).message}` }));
    }
    log(req, 'removed', p, { reason: body.reason, capsRemoved: capsNow, capsUntil: capsNow ? null : new Date(endsAt).toISOString() });
    await done(p);
    await maybeSweepRemovedCaps(req); // earlier removals whose sessions have run out since
    return ok({ username: p.username, sub: p.sub, email: p.email, state: 'removed', steps });
  }),

  route('POST', '/people/:username/revoke-invite', async (req, prm) => {
    const { aws, s } = getCtx();
    const body = parseBody(req, true); if (!body.ok) return body.res;
    const p = await lookup(prm.username);
    const g = guard(req, p); if (g) return g;
    if (p.status !== 'FORCE_CHANGE_PASSWORD') return conflict('invite_accepted', 'They already accepted the invite. Suspend them instead.');
    const cfg = await loadConfig(aws, s);
    const steps: Step[] = [{ step: 'delete', ok: true, message: 'Invite revoked and removed from the directory.' }];
    const rec: PersonRecord = {
      sub: p.sub, username: p.username, email: p.email, state: 'invite_revoked', groups: p.groups, consoleRole: p.groups.includes(s.cognitoViewerGroup) ? 'viewer' : null,
      priorMonthlyCapCents: null, invitedAt: p.u.UserCreateDate?.toISOString() ?? null, spendAtOffboard: null, history: [], updatedAt: new Date().toISOString(),
    };
    // Delete first: if it fails nothing has changed, and no record says the invite was revoked when it wasn't. The
    // invite never signed in, so there's no history to keep labelled; a record that can't be saved is reported.
    await aws.cognito.send(new AdminDeleteUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: p.username }));
    await putRecord({ ...rec, history: [entry(req, 'invite_revoked', body.reason, body.note, steps)] })
      .catch((e) => steps.push({ step: 'record', ok: false, message: `Invite revoked, but the offboarding record couldn't be saved (${(e as Error).message}).` }));
    // Nobody can sign in as this sub again and it never spent anything, so the cap set at invite goes too.
    if (cfg.admin.enabled) await step(steps, 'cap', async () => { const [r] = await setMonthlyCaps([p.sub], null); if (!r.ok) throw new Error(r.message); return r.message; });
    log(req, 'invite_revoked', p, { reason: body.reason });
    await done(p);
    return ok({ username: p.username, sub: p.sub, email: p.email, state: 'invite_revoked', steps });
  }),
];
