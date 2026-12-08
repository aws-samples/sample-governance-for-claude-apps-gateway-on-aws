// Per-person spend caps, set from the console (People list, a person's page, Add people). Admin only: the router
// refuses writes from viewers, and the stack only routes these when people management is on.
//
//   PUT /quotas/users       { users: [sub…], monthlyUsd: number | null }   set (or clear, null) each person's own
//                                                                         monthly cap; one gateway call per person
//   GET /settings/console   console settings (the cap new people get) + version
//   PUT /settings/console   { defaultMonthlyCapUsd: number | null, version }   409 + current when someone saved since
//
// Caps are the gateway's own (POST/DELETE /v1/organizations/spend_limits, scope user, period monthly); the gateway
// audits each change as admin-key:<write key id>, and the console logs console.cap with the admin's email.
import { getCtx } from '../core/ctx.js';
import { invalidate } from '../core/cache.js';
import { bad, ok, q1, route, type Req, type Res, type Route } from '../core/http.js';
import { adminGet, adminSend, AdminUnavailable, type AuditRow, type SpendLimit } from '../core/admin.js';
import { getConsoleSettings, saveConsoleSettings } from '../core/console-settings.js';
import { listRecords } from '../core/people-records.js';
import { loadConfig } from '../core/config.js';
import { accessIndex, allLimits, effectiveAll, freshLimits } from './quotas.js';
import { cantSignIn } from '../shared/access.js';
import { directory } from './users.js';
import { capResolver, inScope, PERIODS, withCap, type Cap, type CapScope, type Period } from '../shared/caps.js';

export const MAX_CAP_USERS = 200;
export const MAX_CAP_USD = 100_000;
const SUB = /^[A-Za-z0-9-]{6,64}$/;
const actor = (req: Req) => req.access?.email ?? String(req.claims.email ?? 'unknown');
/** The settings version a save must carry: when they were last saved, or "deploy" for the deploy's value. */
export const settingsVersion = (x: { updatedAt: string | null }) => x.updatedAt ?? 'deploy';
const audit = (req: Req, detail: Record<string, unknown>) => console.log(JSON.stringify({ evt: 'console.cap', actor: actor(req), at: new Date().toISOString(), ...detail }));

/** A string amount must be plain digits with an optional decimal point. Number() alone also
 *  takes "0x10" (16), "1e3" (1000), "0b11" and "+5", so a typo or a crafted value could set a different cap. */
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
/** Validates a USD amount from the client; null = no cap. Returns cents as the admin API wants them. */
export function toCents(usd: unknown): { ok: true; cents: string | null } | { ok: false; message: string } {
  if (usd === null) return { ok: true, cents: null };
  const n = typeof usd === 'number' ? usd : typeof usd === 'string' && DECIMAL.test(usd.trim()) ? Number(usd.trim()) : NaN;
  if (!Number.isFinite(n) || n < 0) return { ok: false, message: 'Enter an amount in US dollars, 0 or more.' };
  if (n > MAX_CAP_USD) return { ok: false, message: `Caps above $${MAX_CAP_USD.toLocaleString()} a month aren't accepted.` };
  return { ok: true, cents: String(Math.round(n * 100)) };
}

/** Every user-scoped cap for a period, fresh (not cached), keyed by user id. */
export async function userCaps(period: SpendLimit['period']): Promise<Map<string, SpendLimit>> {
  const { aws, s } = getCtx();
  const out = new Map<string, SpendLimit>(); let after: string | undefined;
  do {
    const r = await adminGet<{ data: SpendLimit[]; has_more?: boolean; last_id?: string }>(aws, s, '/v1/organizations/spend_limits', { limit: '100', scope_type: 'user', after_id: after });
    for (const l of r.data) if (l.scope.type === 'user' && l.scope.user_id && l.period === period) out.set(l.scope.user_id, l);
    after = r.has_more ? r.last_id ?? r.data.at(-1)?.id : undefined;
  } while (after);
  return out;
}

const LOCKED = 'Suspended: their $0 cap is what blocks their requests. Restore them first.';
/**
 * People whose caps the console won't change: suspended (sign-in off and their own cap is $0). Changing that cap would
 * let a session they already have send requests again. A suspension that didn't finish (cap not $0 yet) isn't locked,
 * so its cap can still be set; Suspend again finishes it.
 */
export async function lockedSubs(subs: string[]): Promise<Set<string>> {
  if (!subs.length) return new Set();
  // Only someone with sign-in off or a suspension on record can be locked; skip the caps read when nobody picked is.
  const [people, records] = await Promise.all([directory().catch(() => null), listRecords().catch(() => [])]);
  const susp = new Set(records.filter((r) => r.state === 'suspended').map((r) => r.sub));
  const off = new Set((people ?? []).filter((p) => !p.enabled).map((p) => p.sub));
  const cands = subs.filter((x) => susp.has(x) || off.has(x) || !people);
  if (!cands.length) return new Set();
  const of = await accessIndex();
  return new Set(cands.filter((x) => of(x) === 'suspended'));
}

export interface CapResult { sub: string; ok: boolean; capUsd: number | null; message: string }
/** Gateway writes at once: the console's mutual-TLS agent keeps 8 connections (admin.ts), so more would only queue.
 *  One at a time, 200 people took ~32 s, past the API's 29 s (scale test 2026-11-04); 8 at a time, ~4 s. */
export const WRITE_CONCURRENCY = 8;
/** `fn` over `items`, at most WRITE_CONCURRENCY at a time; results in the order of `items`. */
async function inParallel<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(WRITE_CONCURRENCY, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}
/** Set or clear the monthly cap for each person. Shared with invites. */
export async function setMonthlyCaps(subs: string[], cents: string | null): Promise<CapResult[]> {
  const { aws, s } = getCtx();
  const existing = cents === null ? await userCaps('monthly') : null;
  const results = await inParallel(subs, async (sub): Promise<CapResult> => {
    try {
      if (cents === null) {
        const cap = existing!.get(sub);
        if (cap) await adminSend(aws, s, 'DELETE', `/v1/organizations/spend_limits/${encodeURIComponent(cap.id)}`);
        return { sub, ok: true, capUsd: null, message: cap ? 'Cap removed.' : 'Had no cap of their own.' };
      }
      await adminSend(aws, s, 'POST', '/v1/organizations/spend_limits', { scope: { type: 'user', user_id: sub }, amount: cents, period: 'monthly' });
      return { sub, ok: true, capUsd: Number(cents) / 100, message: 'Cap set.' };
    } catch (e) {
      return { sub, ok: false, capUsd: null, message: e instanceof AdminUnavailable ? e.message : (e as Error).message };
    }
  });
  // Caps don't change the directory, so it isn't re-read (that re-read is ~15 s at 5,000 people).
  invalidate('admin:');
  return results;
}

/** Delete every cap of this person's own (any period), read fresh. Returns how many were deleted. Offboarding only. */
export async function removeOwnCaps(sub: string): Promise<number> {
  const { aws, s } = getCtx();
  const own = (await freshLimits()).filter((l) => l.scope.type === 'user' && l.scope.user_id === sub);
  for (const cap of own) await adminSend(aws, s, 'DELETE', `/v1/organizations/spend_limits/${encodeURIComponent(cap.id)}`);
  invalidate('admin:');
  return own.length;
}

export const capWriteRoutes: Route[] = [
  route('PUT', '/quotas/users', async (req) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { users?: unknown; monthlyUsd?: unknown };
    const subs = Array.isArray(b.users) ? [...new Set(b.users.map(String))] : [];
    if (!subs.length) return bad('Pick at least one person.');
    if (subs.length > MAX_CAP_USERS) return bad(`Set caps for at most ${MAX_CAP_USERS} people at a time.`);
    if (subs.some((x) => !SUB.test(x))) return bad('Unknown person id.');
    if (!('monthlyUsd' in b)) return bad('Send monthlyUsd: an amount, or null to remove the cap.');
    const c = toCents(b.monthlyUsd);
    if (!c.ok) return bad(c.message);
    const locked = await lockedSubs(subs);
    const done = new Map((await setMonthlyCaps(subs.filter((x) => !locked.has(x)), c.cents)).map((r) => [r.sub, r]));
    const results = subs.map((sub): CapResult => done.get(sub) ?? { sub, ok: false, capUsd: null, message: LOCKED });
    audit(req, { period: 'monthly', capUsd: c.cents === null ? null : Number(c.cents) / 100, users: subs, failed: results.filter((r) => !r.ok).map((r) => r.sub) });
    return ok({ period: 'monthly', capUsd: c.cents === null ? null : Number(c.cents) / 100, results });
  }),
  // Body: { defaultMonthlyCapUsd, version? } (or If-Match: <version>). The version is the one GET returned; if someone
  // saved since, nothing is written: 409 with the current settings, so the panel can show both values.
  route('PUT', '/settings/console', async (req): Promise<Res> => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { defaultMonthlyCapUsd?: unknown; version?: unknown };
    if (!('defaultMonthlyCapUsd' in b)) return bad('Send defaultMonthlyCapUsd: an amount, or null for no cap.');
    const c = toCents(b.defaultMonthlyCapUsd);
    if (!c.ok) return bad(c.message);
    const asked = typeof b.version === 'string' && b.version ? b.version : req.headers?.['if-match'] || undefined;
    if (asked !== undefined) {
      invalidate('console:settings');
      const cur = await getConsoleSettings();
      if (settingsVersion(cur) !== asked) return { status: 409, body: { error: 'changed', message: 'The settings changed since you opened them. Nothing was saved.', current: { ...cur, version: settingsVersion(cur) } } };
    }
    const saved = await saveConsoleSettings({ defaultMonthlyCapUsd: c.cents === null ? null : Number(c.cents) / 100 }, actor(req));
    console.log(JSON.stringify({ evt: 'console.settings', actor: actor(req), at: saved.updatedAt, defaultMonthlyCapUsd: saved.defaultMonthlyCapUsd }));
    return ok({ ...saved, version: settingsVersion(saved) });
  }),
];

/* ---------- caps for a person, a group or everyone, per period ---------- */

const GROUP_NAME = /^[\p{L}\p{M}\p{S}\p{N}\p{P}]{1,128}$/u;
/** Parse { scope, period } from a body or a query string. */
function parseScope(raw: { scope?: unknown; users?: unknown; group?: unknown; period?: unknown }): { ok: true; scopes: CapScope[]; period: Period; label: string } | { ok: false; message: string } {
  const period = String(raw.period ?? '') as Period;
  if (!PERIODS.includes(period)) return { ok: false, message: 'Period must be daily, weekly or monthly.' };
  const type = String(raw.scope ?? '');
  if (type === 'organization') return { ok: true, scopes: [{ type: 'organization' }], period, label: 'organization' };
  if (type === 'rbac_group') {
    const g = String(raw.group ?? '');
    if (!GROUP_NAME.test(g)) return { ok: false, message: 'Pick a group.' };
    return { ok: true, scopes: [{ type: 'rbac_group', rbac_group_id: g }], period, label: `group ${g}` };
  }
  if (type === 'user') {
    const subs = Array.isArray(raw.users) ? [...new Set(raw.users.map(String))] : typeof raw.users === 'string' ? raw.users.split(',').filter(Boolean) : [];
    if (!subs.length) return { ok: false, message: 'Pick at least one person.' };
    if (subs.length > MAX_CAP_USERS) return { ok: false, message: `Set caps for at most ${MAX_CAP_USERS} people at a time.` };
    if (subs.some((x) => !SUB.test(x))) return { ok: false, message: 'Unknown person id.' };
    return { ok: true, scopes: subs.map((user_id) => ({ type: 'user', user_id })), period, label: `${subs.length} ${subs.length === 1 ? 'person' : 'people'}` };
  }
  return { ok: false, message: 'Scope must be user, rbac_group or organization.' };
}
const scopeKey = (c: CapScope) => (c.type === 'user' ? c.user_id : c.type === 'rbac_group' ? `group:${c.rbac_group_id}` : 'organization');
const asCaps = (limits: SpendLimit[]): Cap[] => limits.map((l) => ({ id: l.id, scope: l.scope, period: l.period, amountUsd: l.amount === null ? null : Number(l.amount) / 100 }));

export interface ScopeResult { target: string; ok: boolean; message: string; /** The gateway's audit entry for this change, when it could be found (a notification's "View change"). */ auditId?: string }
const sameScope = (c: Cap, sc: CapScope) => c.scope.type === sc.type && (sc.type === 'user' ? c.scope.user_id === sc.user_id : sc.type === 'rbac_group' ? c.scope.rbac_group_id === sc.rbac_group_id : true);
/** Parse a target key back into a scope: "<sub>", "group:<name>" or "organization". */
const keyScope = (k: string): CapScope | null => (k === 'organization' ? { type: 'organization' } : k.startsWith('group:') ? (GROUP_NAME.test(k.slice(6)) ? { type: 'rbac_group', rbac_group_id: k.slice(6) } : null) : SUB.test(k) ? { type: 'user', user_id: k } : null);
/** One gateway call per target: POST upserts (scope, period); removing deletes the existing cap by id (read just now). */
async function setCaps(scopes: CapScope[], period: Period, centsVal: string | null, suspended: Set<string>, current?: Cap[]): Promise<ScopeResult[]> {
  const { aws, s } = getCtx();
  const existing = centsVal === null ? current ?? asCaps(await freshLimits()) : [];
  const out = await inParallel(scopes, async (sc): Promise<ScopeResult> => {
    const target = scopeKey(sc);
    if (sc.type === 'user' && suspended.has(sc.user_id)) return { target, ok: false, message: LOCKED };
    try {
      if (centsVal === null) {
        const cap = existing.find((c) => c.period === period && sameScope(c, sc));
        if (cap?.id) await adminSend(aws, s, 'DELETE', `/v1/organizations/spend_limits/${encodeURIComponent(cap.id)}`);
        return { target, ok: true, message: cap ? 'Cap removed.' : 'Had no cap at this level.' };
      }
      await adminSend(aws, s, 'POST', '/v1/organizations/spend_limits', { scope: sc, amount: centsVal, period });
      return { target, ok: true, message: 'Cap set.' };
    } catch (e) { return { target, ok: false, message: e instanceof AdminUnavailable ? e.message : (e as Error).message }; }
  });
  invalidate('admin:');
  return out;
}

/** The newest audit entry per changed target, read once after the writes. Best effort: no id, no highlight. */
async function attachAuditIds(results: ScopeResult[], scopes: CapScope[], period: Period): Promise<void> {
  const want = results.filter((r) => r.ok && r.message !== 'Had no cap at this level.');
  if (!want.length) return;
  try {
    const { aws, s } = getCtx();
    const r = await adminGet<{ data: AuditRow[] }>(aws, s, '/v1/organizations/spend_limits/audit', { limit: String(Math.min(100, want.length + 20)) });
    for (const res of want) {
      const sc = scopes.find((x) => scopeKey(x) === res.target);
      if (!sc) continue;
      const hit = r.data.find((a) => { const l = (a.after ?? a.before) as { scope?: Cap['scope']; period?: string } | null; return !!l?.scope && l.period === period && sameScope({ scope: l.scope, period, amountUsd: null }, sc); });
      if (hit) res.auditId = String(hit.id);
    }
  } catch { /* the change landed; only the link to its history entry is missing */ }
}

/** What the panel showed for one target: the cap's id and amount for the period, or none (id null). */
interface Expected { id: string | null; amountUsd: number | null }
function parseExpected(raw: unknown): { ok: true; map: Map<string, Expected> } | { ok: false; message: string } {
  const map = new Map<string, Expected>();
  if (raw === undefined || raw === null) return { ok: true, map };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'expected must map each target to { id, amountUsd }.' };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CAP_USERS + 2) return { ok: false, message: `Set caps for at most ${MAX_CAP_USERS} people at a time.` };
  for (const [k, v] of entries) {
    if (!keyScope(k) || !v || typeof v !== 'object') return { ok: false, message: `Unknown target in expected: ${k}` };
    const e = v as { id?: unknown; amountUsd?: unknown };
    const amount = e.amountUsd === null || e.amountUsd === undefined ? null : Number(e.amountUsd);
    if (amount !== null && !Number.isFinite(amount)) return { ok: false, message: `expected.${k}.amountUsd must be a number or null.` };
    map.set(k, { id: typeof e.id === 'string' && e.id ? e.id : null, amountUsd: amount });
  }
  return { ok: true, map };
}
export interface CapConflict { target: string; expected: Expected; current: { id: string | null; amountUsd: number | null; updatedAt: string | null; updatedBy?: string | null } }
/** Who made each conflicting change: the newest audit entry for that scope and period. Best effort (null = unknown). */
async function attachActors(conflicts: CapConflict[], period: Period): Promise<void> {
  try {
    const { aws, s } = getCtx();
    const r = await adminGet<{ data: AuditRow[] }>(aws, s, '/v1/organizations/spend_limits/audit', { limit: '100' });
    for (const c of conflicts) {
      const sc = keyScope(c.target);
      if (!sc) continue;
      const hit = r.data.find((a) => { const l = (a.after ?? a.before) as { scope?: Cap['scope']; period?: string } | null; return !!l?.scope && l.period === period && sameScope({ scope: l.scope, period, amountUsd: null }, sc); });
      c.current.updatedBy = hit?.actor ?? null;
    }
  } catch { for (const c of conflicts) c.current.updatedBy ??= null; }
}
/** Compare what the panel showed with the caps read just now. Every listed target is checked, not only this request's. */
function conflictsWith(expected: Map<string, Expected>, period: Period, limits: SpendLimit[]): CapConflict[] {
  const out: CapConflict[] = [];
  for (const [target, exp] of expected) {
    const sc = keyScope(target)!;
    const cur = limits.find((l) => l.period === period && sameScope({ scope: l.scope, period: l.period, amountUsd: null }, sc));
    const curAmount = cur ? (cur.amount === null ? null : Number(cur.amount) / 100) : null;
    const curId = cur?.id ?? null;
    const sameAmount = (exp.amountUsd === null ? null : Math.round(exp.amountUsd * 100)) === (curAmount === null ? null : Math.round(curAmount * 100));
    if (curId !== exp.id || !sameAmount) out.push({ target, expected: exp, current: { id: curId, amountUsd: curAmount, updatedAt: cur?.updated_at ?? cur?.created_at ?? null } });
  }
  return out;
}

/** Everyone the new cap would apply to, with this period's spend and whether they're already over it.
 *  `limit`: list at most that many (people who'd be stopped first, then people whose cap changes); `summary` counts all. */
async function capPreview(scopes: CapScope[], period: Period, amountUsd: number | null, remove: boolean, limit?: number) {
  const { aws, s } = getCtx();
  const [cfg, people, limits, accessOf] = await Promise.all([loadConfig(aws, s), directory(), allLimits(), accessIndex()]);
  const spend = await effectiveAll(period).then((w) => ({ available: true as const, rows: w.rows })).catch(() => ({ available: false as const, rows: [] }));
  const mode = cfg.admin.groupLimitMode === 'max' ? 'max' : 'min';
  const before = asCaps(limits);
  const after = scopes.reduce((caps, sc) => withCap(caps, sc, period, amountUsd, remove), before);
  const spent = new Map(spend.rows.map((r) => [r.userId, r.spendUsd]));
  const capBefore = capResolver(before, period, mode), capAfter = capResolver(after, period, mode);
  const all = people.filter((p) => scopes.some((sc) => inScope(p, sc))).map((p) => {
    const b = capBefore(p), a = capAfter(p);
    const spendUsd = spend.available ? spent.get(p.sub) ?? 0 : null;
    // The cap they'd fall back to without a cap of their own (group, then organization): "No group caps apply to them".
    const fallback = capBefore(p, { ignoreOwn: true });
    const access = accessOf(p.sub);
    return { sub: p.sub, email: p.email, username: p.username, access, suspended: cantSignIn(access), spendUsd, before: b, after: a, fallback,
      changes: JSON.stringify(b) !== JSON.stringify(a), over: spendUsd !== null && a.source !== null && a.amountUsd !== null && spendUsd >= a.amountUsd };
  });
  const changing = all.filter((r) => r.changes && !r.suspended);
  const summary = { people: all.length, changes: changing.length, over: changing.filter((r) => r.over).length, keep: all.length - changing.length, suspended: all.filter((r) => r.suspended).length };
  const rows = limit ? [...all].map((r, i) => [r, i] as const).sort((x, y) => Number(y[0].over && y[0].changes) - Number(x[0].over && x[0].changes) || Number(y[0].changes) - Number(x[0].changes) || x[1] - y[1]).slice(0, limit).map(([r]) => r) : all;
  return { period, rows, summary, spendAvailable: spend.available, groupLimitMode: mode };
}

export const capScopeWriteRoutes: Route[] = [
  // Body: { scope, users | group, period, amountUsd, expected?: { "<target>": { id, amountUsd } } }. With `expected`, the
  // caps are read again just before writing; if any listed target differs, nothing is sent: 409 with the current values.
  route('PUT', '/quotas/caps', async (req): Promise<Res> => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { scope?: unknown; users?: unknown; group?: unknown; period?: unknown; amountUsd?: unknown; expected?: unknown };
    const sc = parseScope(b);
    if (!sc.ok) return bad(sc.message);
    if (!('amountUsd' in b)) return bad('Send amountUsd: an amount, or null to remove the cap.');
    const c = toCents(b.amountUsd);
    if (!c.ok) return bad(c.message);
    const exp = parseExpected(b.expected);
    if (!exp.ok) return bad(exp.message);
    let current: Cap[] | undefined;
    if (exp.map.size) {
      let limits: SpendLimit[];
      try { limits = await freshLimits(); }
      catch (e) { return { status: 502, body: { error: 'unavailable', message: e instanceof AdminUnavailable ? e.message : (e as Error).message } }; }
      const conflicts = conflictsWith(exp.map, sc.period, limits);
      if (conflicts.length) {
        await attachActors(conflicts, sc.period);
        audit(req, { scope: String(b.scope), period: sc.period, refused: 'changed', targets: conflicts.map((x) => x.target) });
        return { status: 409, body: { error: 'changed', message: conflicts.length === 1 ? 'This cap changed since you opened it. Nothing was sent.' : `${conflicts.length} caps changed since you opened them. Nothing was sent.`, period: sc.period, conflicts } };
      }
      current = asCaps(limits);
    }
    const results = await setCaps(sc.scopes, sc.period, c.cents, await lockedSubs(sc.scopes.flatMap((x) => (x.type === 'user' ? [x.user_id] : []))), current);
    await attachAuditIds(results, sc.scopes, sc.period);
    const capUsd = c.cents === null ? null : Number(c.cents) / 100;
    audit(req, { scope: String(b.scope), group: b.scope === 'rbac_group' ? b.group : undefined, users: b.scope === 'user' ? sc.scopes.map(scopeKey) : undefined, period: sc.period, capUsd, failed: results.filter((r) => !r.ok).map((r) => r.target) });
    return ok({ scope: String(b.scope), period: sc.period, capUsd, results, lands: 'Live: the gateway applies it from the next request.' });
  }),
];

export const capReadRoutes: Route[] = [
  route('GET', '/settings/console', async () => { const cur = await getConsoleSettings(); return ok({ ...cur, version: settingsVersion(cur) }); }),
  // ?scope=user&users=a,b | scope=rbac_group&group=g | scope=organization, &period=, &amount= (empty = remove)
  route('GET', '/quotas/preview', async (req) => {
    const sc = parseScope({ scope: q1(req.query, 'scope'), users: q1(req.query, 'users'), group: q1(req.query, 'group'), period: q1(req.query, 'period') });
    if (!sc.ok) return bad(sc.message);
    const raw = q1(req.query, 'amount') ?? '';
    const c = raw.trim() === '' ? { ok: true as const, cents: null } : toCents(raw);
    if (!c.ok) return bad(c.message);
    const lim = Number(q1(req.query, 'limit') ?? 0);
    try { return ok(await capPreview(sc.scopes, sc.period, c.cents === null ? null : Number(c.cents) / 100, c.cents === null, Number.isInteger(lim) && lim > 0 ? Math.min(lim, 500) : undefined)); }
    catch (e) { return ok({ period: sc.period, rows: [], unavailable: true, message: e instanceof AdminUnavailable ? e.message : (e as Error).message }); }
  }),
];
