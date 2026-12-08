// The member's own routes: the only ones a `member` may reach, and admins and
// viewers may use them for themselves too. The person is always `req.claims.sub`; nothing here reads a sub, username
// or email from the query or the body. Served only with quota requests on (store.ts quotaEnabled).
//
//   GET  /me/spend                      binding cap and source, spend, warnings, period end, open request, history
//   GET  /me/requests                   own requests with decisions
//   POST /me/requests                   { requestedCapUsd, justification, wantsTemporary?, idempotencyKey? }
//   POST /me/requests/:id/cancel        owner only, pending only
//   GET  /me/notifications              ?unread=1 &limit= &offset=
//   POST /me/notifications/read         { ids } | { all: true }
// Viewers write here too (router.ts): their own requests and notices, nothing else.
import { bad, failure, ok, q1, route, type Req, type Res, type Route } from '../core/http.js';
import { cancelRequest, dbText, fileRequest, JUSTIFICATION_MAX, JUSTIFICATION_MIN, mySpend, textLength } from '../core/quota/service.js';
import { quotaEnabled, quotaRepo } from '../core/quota/store.js';
import { toCents } from './caps.js';
import { inboxPage, seenCounts } from './requests.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,64}$/;
const off = (): Res => ({ status: 404, body: { error: 'not_found', message: 'Spend cap requests are not enabled on this Admin Center.' } });
const sub = (req: Req): string | null => (typeof req.claims.sub === 'string' && req.claims.sub ? req.claims.sub : null);
const noSub = (): Res => ({ status: 403, body: { error: 'forbidden', message: 'Your sign-in carries no subject.' } });

/** Per-sub POST limit inside one process: 10 a minute. API Gateway's stage throttle is the outer limit. */
const recent = new Map<string, number[]>();
export const POSTS_PER_MINUTE = 10;
function tooMany(s: string): boolean {
  const t = Date.now(), win = (recent.get(s) ?? []).filter((x) => t - x < 60_000);
  win.push(t); recent.set(s, win);
  return win.length > POSTS_PER_MINUTE;
}
export function __resetRateLimitForTests(): void { recent.clear(); }

export const meReadRoutes: Route[] = [
  route('GET', '/me/spend', async (req) => { if (!quotaEnabled()) return off(); const s = sub(req); if (!s) return noSub(); return ok(await mySpend(s)); }),
  route('GET', '/me/requests', async (req) => {
    if (!quotaEnabled()) return off(); const s = sub(req); if (!s) return noSub();
    const repo = quotaRepo();
    const rows = await repo.requests.listBySub(s, 50);
    const decisions = await repo.requests.decisionsFor(rows.map((r) => r.id));
    return ok({ rows: rows.map((r) => ({ ...r, decision: decisions.filter((d) => d.requestId === r.id).at(-1) ?? null })) });
  }),
  route('GET', '/me/notifications', async (req) => {
    if (!quotaEnabled()) return off(); const s = sub(req); if (!s) return noSub();
    return ok(await quotaRepo().notifications.inbox(s, { unreadOnly: q1(req.query, 'unread') === '1', ...inboxPage(req.query) }));
  }),
];

export const meWriteRoutes: Route[] = [
  route('POST', '/me/requests', async (req) => {
    if (!quotaEnabled()) return off(); const s = sub(req); if (!s) return noSub();
    if (tooMany(s)) return { status: 429, body: { error: 'too_many_requests', message: 'Slow down: at most 10 requests a minute.' }, headers: { 'retry-after': '60' } };
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { requestedCapUsd?: unknown; justification?: unknown; wantsTemporary?: unknown; idempotencyKey?: unknown };
    const c = toCents(b.requestedCapUsd);
    if (!c.ok) return bad(c.message);
    if (c.cents === null || Number(c.cents) <= 0) return bad('Enter the monthly cap you want, in US dollars.');
    // Characters, not UTF-16 units, and no NUL: the same count the table's check uses.
    const j = typeof b.justification === 'string' ? dbText(b.justification) : '';
    if (textLength(j) < JUSTIFICATION_MIN || textLength(j) > JUSTIFICATION_MAX) return bad(`Say why, in ${JUSTIFICATION_MIN} to ${JUSTIFICATION_MAX} characters.`);
    if (b.wantsTemporary !== undefined && typeof b.wantsTemporary !== 'boolean') return bad('wantsTemporary must be true or false.');
    if (b.idempotencyKey !== undefined && (typeof b.idempotencyKey !== 'string' || !IDEMPOTENCY.test(b.idempotencyKey))) return bad('idempotencyKey must be 8 to 64 letters, digits, - or _.');
    const r = await fileRequest(s, typeof req.claims.email === 'string' ? req.claims.email : null, { requestedCapCents: Number(c.cents), justification: j, wantsTemporary: b.wantsTemporary === true, idempotencyKey: typeof b.idempotencyKey === 'string' ? b.idempotencyKey : null });
    // The gateway not answering: logged under a reference, not shown to a member.
    if (!r.ok && r.status >= 500) return failure(req, r.status, r.code, r.message);
    if (!r.ok) return { status: r.status, body: { error: r.code, message: r.message } };
    return { status: 201, body: { request: r.request, autoApproved: r.autoApproved } };
  }),
  route('POST', '/me/requests/:id/cancel', async (req, p) => {
    if (!quotaEnabled()) return off(); const s = sub(req); if (!s) return noSub();
    if (!UUID.test(p.id)) return bad('Unknown request.');
    const r = await cancelRequest(s, p.id);
    if (!r.ok) return { status: r.status, body: { error: r.code, message: r.message } };
    return ok({ request: r.request });
  }),
  route('POST', '/me/notifications/read', async (req) => {
    if (!quotaEnabled()) return off(); const s = sub(req); if (!s) return noSub();
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { ids?: unknown; all?: unknown; counts?: unknown };
    if (b.all === true) return ok({ read: await quotaRepo().notifications.markAllRead(s) });
    const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string' && UUID.test(x)).slice(0, 200) : [];
    if (!ids.length) return bad('Send ids: the notifications to mark read.');
    return ok({ read: await quotaRepo().notifications.markRead(ids, s, seenCounts(ids, b.counts)) });
  }),
];
