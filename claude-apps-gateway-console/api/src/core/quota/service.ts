// The quota workflow: what a member sees and may file, what an
// admin decides, what the refresher reverts and notifies. Routes (routes/me.ts, routes/requests.ts) validate input
// and call these; the engine (engine.ts) calls processReverts. Everything here goes through the Repository (store.ts)
// and the GatewayAdapter (adapter.ts); nothing imports admin.ts or the Data API. Every write logs a `console.quota.*`
// audit event with the actor and the ids, and the gateway's own audit records every cap it writes.
import { createHash } from 'node:crypto';
import { quotaRepo } from './store.js';
import { gateway, type GatewayStanding, type OwnCap } from './adapter.js';
import { evaluate } from './rules.js';
import type { Repository } from './repo.js';
import {
  ADMIN_INBOX, DEFAULT_TENANT, QuotaError, type ApprovalType, type Decision, type DigestText, type NewNotification, type Principal, type QuotaRequest, type RequestStatus, type RuleOutcome,
} from './types.js';
import { periodEnd, periodKey, periodStart, resetsIn } from '../../shared/periods.js';
import { onboardingWrites } from '../http.js';
import type { Period } from '../../shared/caps.js';
import { directory } from '../../routes/users.js';
import { deriveAccess, getRecord } from '../people-records.js';
import { loadConfig } from '../config.js';
import { getCtx } from '../ctx.js';
import type { Access } from '../../shared/access.js';
import { cantSignIn } from '../../shared/access.js';
import { MAX_CAP_USD } from '../../routes/caps.js';

/** v1 requests are for the monthly cap. */
export const REQUEST_PERIOD: Period = 'monthly';
export const JUSTIFICATION_MIN = 20, JUSTIFICATION_MAX = 500;
export const NOTE_MAX = 500;
/** Free text as PostgreSQL stores it: without NUL (text can't hold it; the insert fails),
 *  trimmed. Its length is counted in characters (code points), as the table's char_length() check counts them;
 *  String.length counts UTF-16 units, so 10 emoji passed as 20 and the insert failed with a 502. */
export const dbText = (s: string) => s.replace(/\u0000/g, '').trim();
export const textLength = (s: string) => [...s].length;
export const clipText = (s: string, max: number) => (textLength(s) > max ? [...s].slice(0, max).join('') : s);
/** Requests that count toward the monthly limit: all but withdrawn ones (as the repositories count them in create). */
const COUNTED: RequestStatus[] = ['pending', 'approved', 'auto_approved', 'denied', 'expired'];
const DAY_MS = 86_400_000;
const KEEP_DECISIONS_MS = 90 * DAY_MS;

export const usd = (cents: number | null) => (cents === null ? null : Math.round(cents) / 100);
// With thousands separators ($1,500.00), as the rest of the Admin Center writes amounts.
const money = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const now = () => new Date().toISOString();
const audit = (evt: string, detail: Record<string, unknown>) => console.log(JSON.stringify({ evt: `console.quota.${evt}`, at: now(), ...detail }));

/* ---------- people ---------- */

/**
 * One person's access, by the same rule as the People pages (deriveAccess), from their directory entry, their
 * offboarding record and their own monthly cap. The People pages build this for everyone from the whole spend walk;
 * a member's page needs it for one person, so it reads only theirs.
 */
export async function accessFor(sub: string, standing?: GatewayStanding | null): Promise<Access> {
  const { aws, s } = getCtx();
  const [people, record, cfg] = await Promise.all([directory().catch(() => null), getRecord(sub).catch(() => null), loadConfig(aws, s)]);
  const u = people?.find((x) => x.sub === sub) ?? null;
  const own = standing === undefined ? undefined : standing && standing.source === 'user' && standing.capCents !== null ? String(standing.capCents) : null;
  return deriveAccess({ user: u ? { enabled: u.enabled, status: u.status } : null, record, capsEnforced: cfg.admin.enabled, ownMonthlyCents: own });
}

/** The directory's view of a person as a Principal, kept in the repository so the queue can show names and teams. */
export async function principalOf(sub: string, standing?: GatewayStanding | null): Promise<Principal | null> {
  const p = (await directory()).find((x) => x.sub === sub);
  if (!p) return (await quotaRepo().principals.get(sub));
  const access = await accessFor(sub, standing);
  const principal: Principal = { tenantId: DEFAULT_TENANT, sub, email: p.email, name: p.name ?? null, username: p.username, teams: p.groups, status: cantSignIn(access) ? 'suspended' : 'active', seenAt: now() };
  await quotaRepo().principals.upsertMany([principal]);
  return principal;
}

/**
 * Everyone who has filed a request is kept as the directory has them now (name, email, groups),
 * so the queue's search and team filter find what People shows. Their rows were written when they filed and went
 * stale after a rename or a group change. Runs when the directory differs from the last sync into this repository
 * (a hash), so most queue reads only hash the directory. Status is left as filing or offboarding set it.
 */
const syncedWith = new WeakMap<Repository, string>();
export async function syncPrincipals(): Promise<number> {
  const repo = quotaRepo();
  const people = await directory();
  const sig = createHash('sha256').update(JSON.stringify(people.map((p) => [p.sub, p.email, p.name ?? null, p.username, p.groups]))).digest('hex');
  if (syncedWith.get(repo) === sig) return 0;
  const subs = await repo.requests.requesters();
  const have = new Map((await repo.principals.getMany(subs)).map((p) => [p.sub, p]));
  const dir = new Map(people.map((p) => [p.sub, p]));
  const changed: Principal[] = [];
  for (const sub of subs) {
    const d = dir.get(sub);
    if (!d) continue;
    const p = have.get(sub);
    const next = { email: d.email, name: d.name ?? null, username: d.username, teams: [...d.groups] };
    if (p && p.email === next.email && p.name === next.name && p.username === next.username && p.teams.join('\n') === next.teams.join('\n')) continue;
    changed.push({ tenantId: DEFAULT_TENANT, sub, ...next, status: p?.status ?? (d.enabled ? 'active' : 'suspended'), seenAt: now() });
  }
  if (changed.length) await repo.principals.upsertMany(changed);
  syncedWith.set(repo, sig);
  return changed.length;
}

/* ---------- the member's view ---------- */

export interface MySpend {
  period: Period; periodKey: string; resets: string; periodStartsAt: string; periodEndsAt: string;
  standing: { capUsd: number | null; source: GatewayStanding['source']; sourceGroup?: string; spendUsd: number; utilization: number | null; blocked: boolean } | null;
  warnings: number[];                                    // thresholds crossed now, e.g. [90]
  thresholds: number[];                                  // every warning threshold the admin set, e.g. [90, 98]
  requestsUsed: number;                                  // this period's requests that count toward limits.maxRequestsPerPeriod
  temporary: { until: string; restoresToUsd: number | null; restoreRemove: boolean } | null;   // a "this period" approval in force
  openRequest: QuotaRequest | null;
  history: Array<QuotaRequest & { decision: Decision | null }>;
  canRequest: { ok: true } | { ok: false; reason: string };
  limits: { maxCapUsd: number; maxRequestsPerPeriod: number; justification: { min: number; max: number } };
}

export async function mySpend(sub: string): Promise<MySpend> {
  const repo = quotaRepo();
  const key = periodKey(REQUEST_PERIOD);
  const [standing, rules, history, revert, used, warn] = await Promise.all([
    gateway().standingFor([sub], REQUEST_PERIOD).then((m) => m.get(sub) ?? null).catch(() => null),
    repo.rules.current(), repo.requests.listBySub(sub, 20), repo.reverts.pendingFor(sub), repo.requests.countThisPeriod(sub, key, COUNTED),
    repo.warnings.current(),
  ]);
  const thresholds = warn.userThresholds;
  const access = await accessFor(sub, standing).catch(() => null);
  const decisions = await repo.requests.decisionsFor(history.map((r) => r.id));
  const util = standing && standing.capCents ? standing.spendCents / standing.capCents : null;
  const open = history.find((r) => r.status === 'pending') ?? null;
  const canRequest = (): MySpend['canRequest'] => {
    if (cantSignIn(access)) return { ok: false, reason: 'Your access is suspended. Contact the admin.' };
    if (!standing) return { ok: false, reason: "The gateway hasn't metered any spend for you yet, so there's no cap to raise." };
    if (standing.capCents === null) return { ok: false, reason: 'No cap applies to you.' };
    if (open) return { ok: false, reason: 'You already have a request waiting for a decision.' };
    if (used >= rules.maxRequestsPerPeriod) return { ok: false, reason: `You've made ${used} requests this month, the most allowed. You can ask again when the month resets.` };
    return { ok: true };
  };
  return {
    period: REQUEST_PERIOD, periodKey: key, resets: resetsIn(key), periodStartsAt: periodStart(key).toISOString(), periodEndsAt: periodEnd(key).toISOString(),
    standing: standing ? { capUsd: usd(standing.capCents), source: standing.source, ...(standing.sourceGroup ? { sourceGroup: standing.sourceGroup } : {}), spendUsd: usd(standing.spendCents)!, utilization: util, blocked: standing.capCents === 0 || (util !== null && util >= 1) } : null,
    warnings: util === null ? [] : thresholds.filter((t) => util * 100 >= t),
    thresholds: [...thresholds], requestsUsed: used,
    temporary: revert ? { until: revert.revertAt, restoresToUsd: usd(revert.restoreCapCents), restoreRemove: revert.restoreRemove } : null,
    openRequest: open,
    history: history.map((r) => ({ ...r, decision: decisions.filter((d) => d.requestId === r.id).at(-1) ?? null })),
    canRequest: canRequest(),
    limits: { maxCapUsd: MAX_CAP_USD, maxRequestsPerPeriod: rules.maxRequestsPerPeriod, justification: { min: JUSTIFICATION_MIN, max: JUSTIFICATION_MAX } },
  };
}

/* ---------- filing ---------- */

export interface FileInput { requestedCapCents: number; justification: string; wantsTemporary: boolean; idempotencyKey: string | null }
export type FileResult = { ok: true; request: QuotaRequest; autoApproved: boolean } | { ok: false; status: 400 | 403 | 409 | 502; code: string; message: string };

export async function fileRequest(sub: string, actorEmail: string | null, input: FileInput): Promise<FileResult> {
  const repo = quotaRepo();
  let standing: GatewayStanding | null;
  try { standing = (await gateway().standingFor([sub], REQUEST_PERIOD)).get(sub) ?? null; }
  catch (e) { return { ok: false, status: 502, code: 'gateway_unavailable', message: (e as Error).message }; }
  const principal = await principalOf(sub, standing);
  if (!principal) return { ok: false, status: 403, code: 'unknown_person', message: "You're not in the gateway's directory." };
  if (principal.status !== 'active') return { ok: false, status: 403, code: 'suspended', message: 'Your access is suspended. Contact the admin.' };
  if (!standing) return { ok: false, status: 400, code: 'no_standing', message: "The gateway hasn't metered any spend for you yet, so there's no cap to raise." };
  if (standing.capCents === null) return { ok: false, status: 400, code: 'no_cap', message: 'No cap applies to you, so there is nothing to raise.' };
  if (input.requestedCapCents <= standing.capCents) return { ok: false, status: 400, code: 'not_an_increase', message: `Ask for more than your current cap of ${money(standing.capCents)}.` };
  const rules = await repo.rules.current();
  const key = periodKey(REQUEST_PERIOD);
  const autos = await repo.requests.countThisPeriod(sub, key, ['auto_approved']);
  const judged: RuleOutcome = evaluate({ requestedCapCents: input.requestedCapCents, currentCapCents: standing.capCents, teams: principal.teams, autoApprovalsThisPeriod: autos, budget: null }, rules);
  // An automatic approval writes the cap, so like every cap write it needs people management on. Rules saved while it
  // was on stay stored; they don't act while it's off.
  const outcome: RuleOutcome = judged.autoApprove && !onboardingWrites()
    ? { autoApprove: false, reasons: ['automatic approval needs people management, which is off on this Admin Center'], rulesVersion: judged.rulesVersion } : judged;
  let request: QuotaRequest;
  try {
    request = await repo.requests.create({
      tenantId: DEFAULT_TENANT, sub, period: REQUEST_PERIOD, periodKey: key, currentCapCents: standing.capCents, currentSource: standing.source, currentSpendCents: standing.spendCents,
      requestedCapCents: input.requestedCapCents, wantsTemporary: input.wantsTemporary, justification: input.justification, ruleOutcome: outcome, idempotencyKey: input.idempotencyKey,
    }, rules.maxRequestsPerPeriod);
  } catch (e) {
    if (e instanceof QuotaError) return { ok: false, status: 409, code: e.code, message: e.message };
    throw e;
  }
  if (request.createdAt !== request.decidedAt && request.status !== 'pending') return { ok: true, request, autoApproved: request.status === 'auto_approved' };   // an idempotent repeat of a decided one
  audit('request.created', { actor: actorEmail ?? sub, sub, requestId: request.id, requestedCapUsd: usd(request.requestedCapCents), currentCapUsd: usd(request.currentCapCents), wantsTemporary: request.wantsTemporary, autoApprove: outcome.autoApprove, reasons: outcome.reasons });
  if (outcome.autoApprove && request.status === 'pending') {
    const type: ApprovalType = request.wantsTemporary ? 'this_period' : 'standing';
    const r = await approve(request, { decidedBy: `rule:${rules.version}`, approvalType: type, capCents: request.requestedCapCents, note: `Approved automatically: ${outcome.reasons.join('; ') || 'within the rules'}.`, overBudget: false }, 'auto_approved');
    if (r.ok) {
      const how = type === 'this_period' ? 'for this month only' : 'from now on';
      const what = `${who(principal)} now has ${money(request.requestedCapCents)} a month (was ${money(standing.capCents)}), ${how}, under rules version ${rules.version}.`;
      await notifyDigest(adminNote('request.auto_approved', 'info', '', '', null), 'request.auto_approved', (n) => (n === 1
        ? { title: 'Approved automatically', body: what, link: `/spend/requests/${request.id}` }
        : { title: `${n} requests approved automatically`, body: `Latest: ${what}`, link: '/spend/requests?view=decided' }));
      return { ok: true, request: r.request, autoApproved: true };
    }
    // The cap write failed: the request stays pending for an admin, who sees why in the queue.
    await notify([adminNote('request.created', 'bad', 'Automatic approval failed', `${who(principal)} qualified for automatic approval but the gateway refused the cap write: ${r.message}. The request is waiting for you.`, `/spend/requests/${request.id}`)]);
    return { ok: true, request, autoApproved: false };
  }
  // One digest while unread ("12 new spend cap requests"), not one notice per request.
  const asks = `${who(principal)} asks for ${money(request.requestedCapCents)} a month (now ${money(standing.capCents)}, spent ${money(standing.spendCents)}).`;
  const waiting = await repo.requests.listQueue({ status: ['pending'], page: 1, limit: 1 }).then((p) => p.total).catch(() => null);
  await notifyDigest(adminNote('request.created', 'info', '', '', null), 'request.created', (n) => (n === 1
    ? { title: 'New spend cap request', body: asks, link: `/spend/requests/${request.id}` }
    : { title: `${n} new spend cap requests`, body: `Latest: ${asks}${waiting ? ` ${waiting} waiting in all.` : ''}`, link: '/spend/requests' }));
  return { ok: true, request, autoApproved: false };
}

export async function cancelRequest(sub: string, id: string): Promise<{ ok: true; request: QuotaRequest } | { ok: false; status: 404 | 409; code: string; message: string }> {
  try {
    const repo = quotaRepo();
    const request = await repo.requests.cancel(id, sub);
    audit('request.cancelled', { actor: sub, sub, requestId: id });
    const p = await repo.principals.get(sub).catch(() => null);
    const withdrew = `${p ? who(p) : sub} withdrew their request for ${money(request.requestedCapCents)}.`;
    await notifyDigest(adminNote('request.cancelled', 'info', '', '', null), 'request.cancelled', (n) => (n === 1
      ? { title: 'Request withdrawn', body: withdrew, link: '/spend/requests' }
      : { title: `${n} requests withdrawn`, body: `Latest: ${withdrew}`, link: '/spend/requests' }));
    return { ok: true, request };
  } catch (e) {
    if (e instanceof QuotaError) return { ok: false, status: e.code === 'not_found' || e.code === 'not_owner' ? 404 : 409, code: e.code === 'not_owner' ? 'not_found' : e.code, message: e.code === 'not_owner' ? 'No such request.' : e.message };
    throw e;
  }
}

/* ---------- deciding ---------- */

export interface DecideInput {
  outcome: 'approved' | 'denied';
  approvalType?: ApprovalType;
  capCents?: number;                         // for approvals other than exempt; defaults to the requested amount
  note: string | null;
  /** What the admin saw: the person's binding cap now. The write is refused (409) if it moved since. */
  expected?: { capCents: number | null; source: GatewayStanding['source'] };
}
export type DecideResult = { ok: true; request: QuotaRequest; decision: Decision } | { ok: false; status: 400 | 404 | 409 | 502; code: string; message: string; current?: unknown };

export async function decideRequest(adminEmail: string, id: string, input: DecideInput): Promise<DecideResult> {
  const repo = quotaRepo();
  const request = await repo.requests.get(id);
  if (!request) return { ok: false, status: 404, code: 'not_found', message: 'No such request.' };
  if (request.status !== 'pending') return { ok: false, status: 409, code: 'decided', message: `This request was already ${request.status.replace('_', '-')}.` };
  if (input.expected) {
    let live: GatewayStanding | null;
    try { live = (await gateway().standingFor([request.sub], request.period)).get(request.sub) ?? null; }
    catch (e) { return { ok: false, status: 502, code: 'gateway_unavailable', message: (e as Error).message }; }
    if (!live || live.capCents !== input.expected.capCents || live.source !== input.expected.source) {
      audit('decision.refused', { actor: adminEmail, requestId: id, refused: 'changed' });
      return { ok: false, status: 409, code: 'changed', message: "This person's cap changed since you opened the request. Nothing was sent.", current: live ? { capUsd: usd(live.capCents), source: live.source, spendUsd: usd(live.spendCents) } : null };
    }
  }
  if (input.outcome === 'denied') {
    const { request: r, decision } = await repo.requests.decide(id, { decidedBy: adminEmail, outcome: 'denied', approvalType: null, capCents: null, note: input.note, overBudget: false, gatewayAuditId: null }, 'denied');
    audit('decision.denied', { actor: adminEmail, sub: r.sub, requestId: id });
    await notify([userNote(r.sub, 'request.decided', 'info', 'Request denied', `Your request for ${money(r.requestedCapCents)} a month was denied.${input.note ? ` Note from the admin: ${input.note}` : ''}`)]);
    return { ok: true, request: r, decision };
  }
  const type = input.approvalType;
  if (!type) return { ok: false, status: 400, code: 'bad_request', message: 'Say how to approve: this_period, standing or exempt.' };
  const capCents = type === 'exempt' ? null : input.capCents ?? request.requestedCapCents;
  return approve(request, { decidedBy: adminEmail, approvalType: type, capCents, note: input.note, overBudget: false }, 'approved');
}

/** Writes the cap, schedules the revert for a "this period" approval, records the decision, tells the person.
 *  `known.before`: their own cap as already read (bulk decisions read everyone's once); otherwise read here. */
async function approve(request: QuotaRequest, d: { decidedBy: string; approvalType: ApprovalType; capCents: number | null; note: string | null; overBudget: boolean }, status: Extract<RequestStatus, 'approved' | 'auto_approved'>, known?: { before: OwnCap | null }): Promise<DecideResult> {
  const repo = quotaRepo(); const gw = gateway();
  // What the person had of their own before, so a "this period" approval knows what to restore.
  let before: OwnCap | null;
  if (known) before = known.before;
  else {
    try { before = await gw.ownCap(request.sub, request.period); }
    catch (e) { return { ok: false, status: 502, code: 'gateway_unavailable', message: (e as Error).message }; }
  }
  let auditId: string | null;
  try { ({ auditId } = await gw.setOwnCap(request.sub, request.period, d.capCents)); }
  catch (e) { audit('decision.write_failed', { actor: d.decidedBy, sub: request.sub, requestId: request.id, message: (e as Error).message }); return { ok: false, status: 502, code: 'gateway_write_failed', message: (e as Error).message }; }
  if (d.approvalType === 'this_period') {
    await repo.reverts.schedule({ requestId: request.id, sub: request.sub, period: request.period, revertAt: periodEnd(request.periodKey).toISOString(), setCapCents: d.capCents, restoreCapCents: before?.amountCents ?? null, restoreRemove: !before });
  }
  let out: { request: QuotaRequest; decision: Decision };
  try { out = await repo.requests.decide(request.id, { ...d, outcome: 'approved', gatewayAuditId: auditId }, status); }
  catch (e) {
    // Decided by someone else between our read and our write: the cap we wrote stands, and so does their decision.
    if (e instanceof QuotaError && e.code === 'decided') return { ok: false, status: 409, code: 'decided', message: 'Another admin decided this request a moment ago. The cap they chose stands.' };
    throw e;
  }
  audit(status === 'auto_approved' ? 'decision.auto_approved' : 'decision.approved', { actor: d.decidedBy, sub: request.sub, requestId: request.id, approvalType: d.approvalType, capUsd: usd(d.capCents), gatewayAuditId: auditId, overBudget: d.overBudget });
  const what = d.approvalType === 'exempt' ? 'You no longer have a spend cap.' : d.approvalType === 'this_period' ? `Your cap is ${money(d.capCents!)} until ${periodEnd(request.periodKey).toISOString().slice(0, 10)}, then it goes back to what it was.` : `Your cap is now ${money(d.capCents!)} a month.`;
  await notify([userNote(request.sub, status === 'auto_approved' ? 'request.auto_approved' : 'request.decided', 'info', 'Request approved', `${what}${d.note ? ` Note: ${d.note}` : ''}`)]);
  return { ok: true, ...out };
}

/* ---------- deciding many (admin) ---------- */

/** At most this many requests per bulk call; the page sends a larger selection in parts. */
export const BULK_DECIDE_MAX = 25;
/** Cap writes in flight at once during a bulk approval. */
const BULK_CONCURRENCY = 4;
/** No new decision starts after this long (from the start of the call), so the batch ends well inside the API's
 *  29 s limit even after the database woke up; the rest come back as not tried, still waiting, to select again. */
export const BULK_BUDGET_MS = 20_000;
/** How a bulk approval sets each cap: as each person asked (this month only when they asked for that, else a
 *  standing cap), or one type for everyone. Never "no cap": an exemption is decided one request at a time. */
export type BulkApproval = 'as_asked' | 'this_period' | 'standing';
export interface BulkDecideInput { outcome: 'approved' | 'denied'; approvalType?: BulkApproval; note: string | null }
export interface BulkResult { id: string; ok: boolean; sub?: string; code?: string; message?: string; request?: QuotaRequest; decision?: Decision }

async function each<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}
const capText = (s: GatewayStanding) => (s.capCents === null ? 'no cap' : money(s.capCents));

/**
 * Decide several waiting requests the same way, each for the amount its person asked.
 * Each one is checked and recorded as a single decision would be, and the results come back one per id, in order.
 * An approval goes ahead only while the person's cap is still the one they had when they asked (what the queue shows):
 * a cap someone changed since is left for the admin to open. Standing and own caps are read once for the batch.
 */
export async function decideMany(adminEmail: string, ids: string[], input: BulkDecideInput, budgetMs = BULK_BUDGET_MS): Promise<BulkResult[]> {
  const t0 = Date.now();
  const repo = quotaRepo(); const gw = gateway();
  const found = await Promise.all(ids.map((id) => repo.requests.get(id)));
  const out = new Map<string, BulkResult>();
  const todo: QuotaRequest[] = [];
  ids.forEach((id, i) => {
    const r = found[i];
    if (!r) out.set(id, { id, ok: false, code: 'not_found', message: 'No such request.' });
    else if (r.status !== 'pending') out.set(id, { id, sub: r.sub, ok: false, code: 'decided', message: `Already ${r.status.replace('_', '-')}.` });
    else todo.push(r);
  });
  const known = new Map<string, { before: OwnCap | null }>();
  if (input.outcome === 'approved' && todo.length) {
    for (const period of [...new Set(todo.map((r) => r.period))]) {
      const mine = todo.filter((r) => r.period === period);
      let live: Map<string, GatewayStanding>;
      try { live = await gw.standingFor(mine.map((r) => r.sub), period); }
      catch (e) { for (const r of mine) out.set(r.id, { id: r.id, sub: r.sub, ok: false, code: 'gateway_unavailable', message: (e as Error).message }); continue; }
      for (const r of mine) {
        const l = live.get(r.sub);
        if (!l || l.capCents !== r.currentCapCents || l.source !== r.currentSource) {
          out.set(r.id, { id: r.id, sub: r.sub, ok: false, code: 'changed', message: `Their cap changed since they asked (now ${l ? capText(l) : 'no meter row'}). Open the request to decide.` });
        // An own cap always binds when there is one (shared/caps.ts capResolver), so the standing says what to restore:
        // their own amount when it's the source, else nothing of their own. No walk of every cap.
        } else known.set(r.id, { before: l.source === 'user' ? { id: '', amountCents: l.capCents } : null });
      }
    }
  }
  const go = todo.filter((r) => !out.has(r.id));
  await each(go, BULK_CONCURRENCY, async (r) => {
    if (Date.now() - t0 > budgetMs) { out.set(r.id, { id: r.id, sub: r.sub, ok: false, code: 'not_tried', message: 'Not tried: this batch ran out of time. It is still waiting; select it again.' }); return; }
    try {
      const res = input.outcome === 'denied'
        ? await decideRequest(adminEmail, r.id, { outcome: 'denied', note: input.note })
        : await approve(r, {
          decidedBy: adminEmail, approvalType: input.approvalType === 'as_asked' || !input.approvalType ? (r.wantsTemporary ? 'this_period' : 'standing') : input.approvalType,
          capCents: r.requestedCapCents, note: input.note, overBudget: false,
        }, 'approved', known.get(r.id));
      out.set(r.id, res.ok ? { id: r.id, sub: r.sub, ok: true, request: res.request, decision: res.decision } : { id: r.id, sub: r.sub, ok: false, code: res.code, message: res.message });
    } catch (e) { out.set(r.id, { id: r.id, sub: r.sub, ok: false, code: 'error', message: (e as Error).message }); }
  });
  const results = ids.map((id) => out.get(id)!);
  audit('decision.bulk', { actor: adminEmail, outcome: input.outcome, approvalType: input.approvalType ?? null, asked: ids.length, done: results.filter((x) => x.ok).length, notDone: results.filter((x) => !x.ok).map((x) => ({ id: x.id, code: x.code })) });
  return results;
}

/* ---------- the queue (admin) ---------- */

export interface QueueRow extends QuotaRequest { person: Pick<Principal, 'email' | 'name' | 'username' | 'teams' | 'status'> | null; decision: Decision | null }

/** How many wait: the sidebar badge's read. One count query; no rows, no sync, no team list. */
export async function waitingCount(): Promise<number> {
  return (await quotaRepo().requests.listQueue({ status: ['pending'], page: 1, limit: 1 })).total;
}
/** The Admin Center's own access groups (admins, viewers) are Cognito groups, not teams: left out
 *  of the team filter and of people's teams on requests. */
function withoutConsoleGroups(groups: string[]): string[] {
  const { s } = getCtx();
  return groups.filter((g) => g !== s.cognitoAdminGroup && g !== s.cognitoViewerGroup);
}

export async function queue(f: { status?: RequestStatus[]; team?: string; q?: string; page: number; limit: number }) {
  const repo = quotaRepo();
  // Names and groups as the directory has them now, before the search reads them.
  await syncPrincipals().catch((e) => audit('principals.sync_failed', { message: (e as Error).message }));
  const [page, teams, dir] = await Promise.all([repo.requests.listQueue(f), repo.requests.teams(), directory().catch(() => [])]);
  const [decisions, stored] = await Promise.all([repo.requests.decisionsFor(page.rows.map((r) => r.id)), repo.principals.getMany(page.rows.map((r) => r.sub))]);
  const inDir = new Map(dir.map((p) => [p.sub, p])); const kept = new Map(stored.map((p) => [p.sub, p]));
  // The directory's view when they're still in it (current name, email, groups); else what was kept when they filed.
  const personOf = (sub: string): QueueRow['person'] => {
    const d = inDir.get(sub), p = kept.get(sub);
    if (d) return { email: d.email, name: d.name ?? null, username: d.username, teams: withoutConsoleGroups(d.groups), status: p?.status ?? (d.enabled ? 'active' : 'suspended') };
    return p ? { email: p.email, name: p.name, username: p.username, teams: withoutConsoleGroups(p.teams), status: p.status } : null;
  };
  const rows: QueueRow[] = page.rows.map((r) => ({ ...r, person: personOf(r.sub), decision: decisions.filter((d) => d.requestId === r.id).at(-1) ?? null }));
  const pending = f.status?.length && !f.status.includes('pending') ? null : (await repo.requests.listQueue({ status: ['pending'], page: 1, limit: 1 })).total;
  return { ...page, rows, pending, teams: withoutConsoleGroups(teams) };
}

export async function requestDetail(id: string) {
  const repo = quotaRepo();
  const request = await repo.requests.get(id);
  if (!request) return null;
  const [decisions, person, history, revert, live] = await Promise.all([
    repo.requests.decisionsFor([id]), principalOf(request.sub), repo.requests.listBySub(request.sub, 10), repo.reverts.pendingFor(request.sub),
    gateway().standingFor([request.sub], request.period).then((m) => m.get(request.sub) ?? null).catch(() => null),
  ]);
  const histDecisions = await repo.requests.decisionsFor(history.filter((h) => h.id !== id).map((h) => h.id));
  return {
    request, decision: decisions.at(-1) ?? null, person: person ? { ...person, teams: withoutConsoleGroups(person.teams) } : null,
    live: live ? { capUsd: usd(live.capCents), source: live.source, ...(live.sourceGroup ? { sourceGroup: live.sourceGroup } : {}), spendUsd: usd(live.spendCents), capCents: live.capCents } : null,
    temporary: revert ? { until: revert.revertAt, setUsd: usd(revert.setCapCents), restoresToUsd: usd(revert.restoreCapCents), restoreRemove: revert.restoreRemove } : null,
    history: history.filter((h) => h.id !== id).map((h) => ({ ...h, decision: histDecisions.filter((d) => d.requestId === h.id).at(-1) ?? null })),
  };
}

/* ---------- reverts (the refresher) ---------- */

export interface RevertRun { due: number; done: number; skipped: number; failed: number; deferred: number }

/** Due "this period" approvals are undone. A write failure is retried on later runs for a day. */
export async function processReverts(at = new Date()): Promise<RevertRun> {
  const repo = quotaRepo(); const gw = gateway();
  const due = await repo.reverts.due(at.toISOString());
  const run: RevertRun = { due: due.length, done: 0, skipped: 0, failed: 0, deferred: 0 };
  // Two refresher runs can overlap (the schedule and an on-demand ask): one claim per revert per 4-minute slot, so only
  // one of them acts. The write itself is an upsert and finish() is conditional on pending, so a slot-straddling pair
  // at worst sends one notice twice.
  const slot = String(Math.floor(at.getTime() / 240_000));
  for (const r of due) {
    if (!(await repo.markers.tryMark('revert.claim', r.id, slot, 0))) continue;
    try {
      const cur = await gw.ownCap(r.sub, r.period);
      const curCents = cur ? cur.amountCents : undefined;
      if (curCents !== r.setCapCents) {
        const note = `Not restored: the cap is ${cur ? (cur.amountCents === null ? 'no cap' : money(cur.amountCents)) : 'not set'}, not the ${r.setCapCents === null ? 'exemption' : money(r.setCapCents)} the approval set, so someone changed it since.`;
        await repo.reverts.finish(r.id, 'skipped', note); run.skipped++;
        audit('revert.skipped', { sub: r.sub, requestId: r.requestId, note });
        await notify([adminNote('revert.skipped', 'warn', 'Temporary cap not reverted', `${r.sub}: ${note}`, `/spend/requests/${r.requestId}`)]);
        continue;
      }
      if (r.restoreRemove) await gw.removeOwnCap(r.sub, r.period); else await gw.setOwnCap(r.sub, r.period, r.restoreCapCents);
      const restored = r.restoreRemove ? 'the group or organization cap' : r.restoreCapCents === null ? 'no cap' : money(r.restoreCapCents);
      await repo.reverts.finish(r.id, 'done', `Restored to ${restored}.`); run.done++;
      audit('revert.done', { sub: r.sub, requestId: r.requestId, restoreCapUsd: usd(r.restoreCapCents), restoreRemove: r.restoreRemove });
      await notify([userNote(r.sub, 'revert.done', 'info', 'Temporary cap ended', `The period ended, so your cap is back to ${restored}.`)]);
    } catch (e) {
      if (at.getTime() - Date.parse(r.revertAt) < DAY_MS) { run.deferred++; audit('revert.deferred', { sub: r.sub, requestId: r.requestId, message: (e as Error).message }); continue; }
      await repo.reverts.finish(r.id, 'failed', (e as Error).message); run.failed++;
      audit('revert.failed', { sub: r.sub, requestId: r.requestId, message: (e as Error).message });
      await notify([adminNote('revert.failed', 'bad', 'Temporary cap not reverted', `${r.sub}: the gateway refused the write for a day: ${(e as Error).message}. Set the cap by hand.`, `/spend/requests/${r.requestId}`)]);
    }
  }
  return run;
}

/* ---------- notifications ---------- */

export function adminNote(kind: NewNotification['kind'], severity: NewNotification['severity'], title: string, body: string, link: string | null): NewNotification {
  return { tenantId: DEFAULT_TENANT, recipient: ADMIN_INBOX, kind, severity, title, body, link, expiresAt: new Date(Date.now() + KEEP_DECISIONS_MS).toISOString() };
}
export function userNote(sub: string, kind: NewNotification['kind'], severity: NewNotification['severity'], title: string, body: string, expiresAt = new Date(Date.now() + KEEP_DECISIONS_MS).toISOString()): NewNotification {
  return { tenantId: DEFAULT_TENANT, recipient: sub, kind, severity, title, body, link: '/my/spend', expiresAt };
}
/** Stores notices; a storage failure is logged, never thrown, so the change that caused them still succeeds. */
export async function notify(notes: NewNotification[]): Promise<void> {
  try { await quotaRepo().notifications.add(notes); }
  catch (e) { console.error(JSON.stringify({ evt: 'console.quota.notify_failed', message: (e as Error).message, kinds: notes.map((n) => n.kind) })); }
}
/** Counts the event into the recipient's unread digest for `key`, or starts one (repo
 *  notifications.coalesce). `n` carries who, the kind, the severity and the expiry; `text` says it for a count. Never throws. */
export async function notifyDigest(n: NewNotification, key: string, text: DigestText): Promise<void> {
  try { await quotaRepo().notifications.coalesce(n, key, text); }
  catch (e) { console.error(JSON.stringify({ evt: 'console.quota.notify_failed', message: (e as Error).message, kinds: [n.kind], digest: key })); }
}
const who = (p: Principal) => p.email ?? p.username ?? p.sub;

/* ---------- Overview ---------- */

export async function overviewBlock() {
  const repo = quotaRepo();
  const since = new Date(Date.now() - 7 * DAY_MS).toISOString();
  const [pending, recent] = await Promise.all([repo.requests.listQueue({ status: ['pending'], page: 1, limit: 1 }), repo.requests.listQueue({ status: ['approved', 'auto_approved', 'denied'], page: 1, limit: 200 })]);
  const last7 = recent.rows.filter((r) => (r.decidedAt ?? '') >= since);
  return {
    pending: pending.total, oldestPendingAt: pending.rows[0]?.createdAt ?? null,
    decided7d: { approved: last7.filter((r) => r.status === 'approved').length, autoApproved: last7.filter((r) => r.status === 'auto_approved').length, denied: last7.filter((r) => r.status === 'denied').length },
    budgets: [] as Array<{ id: string; name: string; consumedPct: number | null; allocatedPct: number | null; status: string }>,
  };
}
