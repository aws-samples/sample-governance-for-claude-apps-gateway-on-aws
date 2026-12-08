// Spend cap requests, for admins and viewers. Reads for both; the decision
// is a write, so admin only (the router refuses viewers), and only with people management on, like every cap write.
//
//   GET  /requests                        ?status=pending,denied&team=&q=&page=&limit=   the queue, pending first
//   GET  /requests?count=1                { pending }: how many wait, nothing else (the sidebar badge)
//   GET  /requests/:id                    one request: decisions, the person, their history, the live cap, a temporary cap in force
//   POST /requests/:id/decide             { outcome: approved|denied, approvalType?, capUsd?, note?, expected?: { capUsd, source } }
//   POST /requests/decide                 { ids (1-25), outcome, approvalType?: as_asked|this_period|standing, note? }  each for the amount asked;
//                                         one result per id, in order (200 even when some weren't decided)
//   GET  /notifications                   the admin inbox  ?unread=1 &limit= &offset=
//   POST /notifications/read              { ids, counts? } | { all: true }   counts: id → the count shown (a digest that grew stays unread)
import { bad, ok, q1, route, type Req, type Route } from '../core/http.js';
import { BULK_DECIDE_MAX, clipText, dbText, decideMany, decideRequest, NOTE_MAX, queue, requestDetail, waitingCount, type BulkApproval } from '../core/quota/service.js';
import { quotaEnabled, quotaRepo } from '../core/quota/store.js';
import { ADMIN_INBOX, type ApprovalType, type RequestStatus } from '../core/quota/types.js';
import { toCents } from './caps.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: RequestStatus[] = ['pending', 'approved', 'auto_approved', 'denied', 'cancelled', 'expired'];
const TYPES: ApprovalType[] = ['this_period', 'standing', 'exempt'];
const SOURCES = ['user', 'rbac_group', 'organization', 'none'] as const;
const BULK_TYPES: BulkApproval[] = ['as_asked', 'this_period', 'standing'];
const off = () => ({ status: 404, body: { error: 'not_found', message: 'Spend cap requests are not enabled on this Admin Center.' } });
const actor = (req: Req) => req.access?.email ?? String(req.claims.email ?? 'unknown');
/** A note from a body: trimmed text up to NOTE_MAX characters, null when absent or empty, undefined when it isn't text.
 *  Without NUL (PostgreSQL refuses it) and cut by characters, never inside an emoji. */
const noteOf = (v: unknown): string | null | undefined => (v === undefined || v === null ? null : typeof v === 'string' ? clipText(dbText(v), NOTE_MAX) || null : undefined);
/** `counts` (id → the count shown) for mark-read: whole numbers from 1, unknown ids ignored. */
export const seenCounts = (ids: string[], raw: unknown): Record<string, number> | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const id of ids) { const v = (raw as Record<string, unknown>)[id]; out[id] = typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : 1; }
  return out;
};
/** ?limit= and ?offset= for an inbox: 1-200 (default 50) and 0 or more. */
export const inboxPage = (query: Req['query']) => ({
  limit: Math.min(Math.max(1, Number(q1(query, 'limit') ?? 50) || 50), 200),
  offset: Math.max(0, Math.floor(Number(q1(query, 'offset') ?? 0)) || 0),
});

export const requestReadRoutes: Route[] = [
  route('GET', '/requests', async (req) => {
    if (!quotaEnabled()) return off();
    // The badge on every page read a full page of 50 (37 KB, ~1 s) for one number.
    if (q1(req.query, 'count') === '1') return ok({ pending: await waitingCount() });
    const st = q1(req.query, 'status')?.split(',').filter(Boolean) ?? [];
    if (st.some((x) => !STATUSES.includes(x as RequestStatus))) return bad('Unknown status.');
    const page = Math.max(1, Number(q1(req.query, 'page') ?? 1) || 1), limit = Math.min(Math.max(1, Number(q1(req.query, 'limit') ?? 50) || 50), 200);
    const team = q1(req.query, 'team')?.trim() || undefined, q = q1(req.query, 'q')?.trim().slice(0, 100) || undefined;
    return ok(await queue({ status: st.length ? (st as RequestStatus[]) : undefined, team, q, page, limit }));
  }),
  route('GET', '/requests/:id', async (_req, p) => {
    if (!quotaEnabled()) return off();
    if (!UUID.test(p.id)) return { status: 404, body: { error: 'not_found', message: 'No such request.' } };
    const d = await requestDetail(p.id);
    return d ? ok(d) : { status: 404, body: { error: 'not_found', message: 'No such request.' } };
  }),
  route('GET', '/notifications', async (req) => {
    if (!quotaEnabled()) return off();
    return ok(await quotaRepo().notifications.inbox(ADMIN_INBOX, { unreadOnly: q1(req.query, 'unread') === '1', ...inboxPage(req.query) }));
  }),
];

export const requestWriteRoutes: Route[] = [
  route('POST', '/requests/:id/decide', async (req, p) => {
    if (!quotaEnabled()) return off();
    if (!UUID.test(p.id)) return { status: 404, body: { error: 'not_found', message: 'No such request.' } };
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { outcome?: unknown; approvalType?: unknown; capUsd?: unknown; note?: unknown; expected?: unknown };
    if (b.outcome !== 'approved' && b.outcome !== 'denied') return bad('outcome must be approved or denied.');
    if (b.outcome === 'approved' && !TYPES.includes(b.approvalType as ApprovalType)) return bad('approvalType must be this_period, standing or exempt.');
    let capCents: number | undefined;
    if (b.capUsd !== undefined && b.approvalType !== 'exempt') {
      const c = toCents(b.capUsd);
      if (!c.ok) return bad(c.message);
      if (c.cents === null || Number(c.cents) <= 0) return bad('capUsd must be an amount above zero, or leave it out to approve the requested amount.');
      capCents = Number(c.cents);
    }
    const note = noteOf(b.note);
    if (note === undefined) return bad('note must be text.');
    let expected: { capCents: number | null; source: (typeof SOURCES)[number] } | undefined;
    if (b.expected !== undefined) {
      const e = b.expected as { capUsd?: unknown; source?: unknown } | null;
      if (!e || typeof e !== 'object' || !SOURCES.includes(e.source as never)) return bad('expected must carry capUsd and source.');
      const c = e.capUsd === null ? { ok: true as const, cents: null } : toCents(e.capUsd);
      if (!c.ok) return bad(c.message);
      expected = { capCents: c.cents === null ? null : Number(c.cents), source: e.source as (typeof SOURCES)[number] };
    }
    const r = await decideRequest(actor(req), p.id, { outcome: b.outcome, approvalType: b.approvalType as ApprovalType | undefined, capCents, note, expected });
    if (!r.ok) return { status: r.status, body: { error: r.code, message: r.message, ...(r.current !== undefined ? { current: r.current } : {}) } };
    return ok({ request: r.request, decision: r.decision, lands: r.decision.outcome === 'approved' ? 'Live: the gateway applies it from the next request.' : undefined });
  }),
  // Several at once (the queue's selection). Admin only, like a single decision.
  route('POST', '/requests/decide', async (req) => {
    if (!quotaEnabled()) return off();
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { ids?: unknown; outcome?: unknown; approvalType?: unknown; note?: unknown; capUsd?: unknown };
    if (!Array.isArray(b.ids) || !b.ids.length) return bad('Send ids: the requests to decide.');
    if (b.ids.length > BULK_DECIDE_MAX) return bad(`Decide at most ${BULK_DECIDE_MAX} requests at a time.`);
    if (!b.ids.every((x) => typeof x === 'string' && UUID.test(x))) return bad('Unknown request id.');
    const ids = [...new Set(b.ids as string[])];
    if (b.outcome !== 'approved' && b.outcome !== 'denied') return bad('outcome must be approved or denied.');
    if (b.capUsd !== undefined) return bad('A bulk approval is for the amounts people asked; change an amount on the request itself.');
    if (b.outcome === 'approved' && b.approvalType !== undefined && !BULK_TYPES.includes(b.approvalType as BulkApproval)) {
      return bad(b.approvalType === 'exempt' ? '"No cap" is decided one request at a time.' : 'approvalType must be as_asked, this_period or standing.');
    }
    const note = noteOf(b.note);
    if (note === undefined) return bad('note must be text.');
    const results = await decideMany(actor(req), ids, { outcome: b.outcome, approvalType: b.outcome === 'approved' ? (b.approvalType as BulkApproval | undefined) ?? 'as_asked' : undefined, note });
    return ok({ results, decided: results.filter((x) => x.ok).length, notDecided: results.filter((x) => !x.ok).length });
  }),
  route('POST', '/notifications/read', async (req) => {
    if (!quotaEnabled()) return off();
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { ids?: unknown; all?: unknown; counts?: unknown };
    // { all: true }: every unread notice (the inbox's "Mark all read").
    if (b.all === true) return ok({ read: await quotaRepo().notifications.markAllRead(ADMIN_INBOX) });
    const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string' && UUID.test(x)).slice(0, 200) : [];
    if (!ids.length) return bad('Send ids: the notifications to mark read.');
    return ok({ read: await quotaRepo().notifications.markRead(ids, ADMIN_INBOX, seenCounts(ids, b.counts)) });
  }),
];
