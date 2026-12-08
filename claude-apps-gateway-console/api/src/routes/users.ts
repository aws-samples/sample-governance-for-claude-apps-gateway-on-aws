import { getCtx } from '../core/ctx.js';
import { adminOnly, bad, isAdmin, ok, notFound, parseRange, q1, route, type Route } from '../core/http.js';
import { TTL } from '../core/cache.js';
import { insights, insightsOrNull, AUDIT_FIELDS, qstr, SUB_RE, toEvent } from '../core/logs.js';
import { loadConfig } from '../core/config.js';
import { emptyUsage, FAM, usageByUser, usageForPerson } from './usage.js';
import { accessIndex, effectiveAll, effectiveFor, effectiveSpend, monthlySpend } from './quotas.js';
import { EMAIL, SUB } from '../core/promql.js';
import { rangeTotals } from '../core/telemetry.js';
import { roleFor } from '../core/access.js';
import { getRecord, listRecords, summary } from '../core/people-records.js';
import { directorySnapshot } from '../core/directory.js';
import { PAGE_DEFAULT, PAGE_MAX, personRequests } from '../core/requests.js';
import { activitySummary, isMissingGroup, personSessions, SESSIONS_PAGE } from '../core/clientEvents.js';

/** Insights timestamps are 'YYYY-MM-DD HH:MM:SS.mmm' in UTC. */
const iso = (v?: string) => (v ? (v.includes('T') ? v : v.replace(' ', 'T') + 'Z') : null);

/** Everyone in the user pool with their groups, from the shared directory snapshot (core/directory.ts). */
export async function directory() {
  const snap = await directorySnapshot();
  return snap.people.map((p) => ({
    ...p,
    // Always present (null without one), also for snapshots stored before names were read.
    name: p.name ?? null,
    /** Console role this person has (admin / viewer / none), same rule as the request check. */
    console: roleFor(p.groups, p.email).role,
  }));
}
/** When the directory was read, and which groups' members couldn't be (shown on People and Groups). */
export async function directoryState() {
  const snap = await directorySnapshot();
  return { builtAt: snap.builtAt, people: snap.people.length, groups: snap.groups.length, failedGroups: snap.failedGroups };
}

type Cfg = Awaited<ReturnType<typeof loadConfig>>;

const MINT_QUERY = `${AUDIT_FIELDS} | filter evt = "session.mint" | stats count() as n by sub`;
const MINT_DEADLINE_MS = 8_000;
/** Everyone the gateway's spend meter has a row for: they have signed in and used it at least once. null: unreadable. */
async function seenByGateway(): Promise<Set<string> | null> {
  const w = await effectiveAll('monthly').catch(() => null);
  return w ? new Set(w.rows.map((r) => r.userId)) : null;
}
/**
 * false: something shows they have signed in (activity in the range, a row on the gateway's meter, a session in the
 * last 30 days). true: none of that, and either they're still an invite (Cognito FORCE_CHANGE_PASSWORD: no password
 * set, so no sign-in is possible) or the 30-day sign-in check ran. null: nothing shows it but that check didn't run
 * (timed out), so we can't tell; shown as unknown, never counted as "never signed in".
 */
export function neverSignedIn(sub: string, active: boolean, seen: Set<string> | null, minted: Set<string> | null, status?: string): boolean | null {
  if (active || seen?.has(sub) || minted?.has(sub)) return false;
  if (status === 'FORCE_CHANGE_PASSWORD') return true;
  return minted ? true : null;
}

/**
 * How the console can know a user's token groups (the gateway reads them from the id_token claim
 * named by oidc.groups_claim, default `groups`; the console only sees Cognito directory membership):
 * - `directory`: Cognito + `cognito:groups` → directory groups are what the token carries
 * - `none`: Cognito + any other claim → Cognito tokens don't carry it, so no group policy matches
 * - `unknown`: another IdP or claim → the console can't see the claim; group-policy counts are unknown
 */
export type GroupMatch = 'directory' | 'none' | 'unknown';
export function groupMatchMode(cfg: Cfg): GroupMatch {
  const claim = cfg.oidc.groups_claim ?? 'groups';
  if (!String(cfg.oidc.issuer ?? '').includes('cognito-idp')) return 'unknown';
  return claim === 'cognito:groups' ? 'directory' : 'none';
}

/**
 * Which policy index a user resolves to, mirroring the gateway: first match wins; groups (any of,
 * case-sensitive) AND email_domain (exact domain, case-insensitive) must both hold when both are set;
 * match: {} matches everyone. null = no policy matched (gateway defaults, Desktop 404).
 */
export function resolvePolicy(policies: Cfg['policies'], tokenGroups: string[], email: string | null): number | null {
  const domain = email?.split('@').pop()?.trim().toLowerCase() ?? null;
  for (const p of policies) {
    const { groups, email_domain } = p.match;
    const gOk = !groups?.length || groups.some((g) => tokenGroups.includes(g));
    const dOk = !email_domain || domain === email_domain.replace(/^@/, '').trim().toLowerCase();
    if (gOk && dOk) return p.index;
  }
  return null;
}

/** Token groups to resolve with, per groupMatchMode (unknown claims resolve as if no groups). */
export const tokenGroupsFor = (mode: GroupMatch, directoryGroups: string[]) => (mode === 'directory' ? directoryGroups : []);

export const userRoutes: Route[] = [
  route('GET', '/users', async (req) => {
    // Removed people's leftover caps, once their sessions have run out (admins only; offboarding.ts). Alongside the
    // reads, not before them: it walks every cap (37 pages, ~5.5 s at 3,629 caps in the scale test), and nothing this
    // page shows depends on it (it only touches people who are no longer in the directory).
    const sweep = (await import('./offboarding.js')).maybeSweepRemovedCaps(req).catch(() => undefined);
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    // Today's telemetry USD (UTC day).
    const now = new Date(); const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    // 30-day sign-in presence; bounds rounded to the hour so the Insights cache key is stable.
    const sTo = new Date(Math.ceil(now.getTime() / 3600e3) * 3600e3), sFrom = new Date(Math.floor((now.getTime() - 30 * 86400e3) / 3600e3) * 3600e3);
    const [users, cfg, act, groupList, usage, spend, today, mint, records] = await Promise.all([
      directory(), loadConfig(aws, s),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ispresent(sub) | stats sum(evt="inference" and path="/v1/messages") as requests, sum(evt="inference" and path="/v1/messages" and status>=400) as errors, sum(evt="session.mint") as sessions, sum(evt="desktop_bootstrap.serve") as bootstraps, sum(evt="managed.serve") as managed, max(@timestamp) as lastSeen, latest(email) as email by sub`, from, to),
      // every group, not one page of 60 (the snapshot reads them all)
      directorySnapshot().then((d) => d.groups),
      usageByUser(from, to).catch(() => emptyUsage()),
      // everyone's month to date (the full walk, as Spend limits), not one page of 200
      monthlySpend().catch(() => null),
      // today's USD (UTC day): the same piece every range ending now reads, so usually no extra query
      rangeTotals(FAM.cost, new Date(midnight), now, { what: "today's telemetry" }).then((r) => r.rows).catch(() => null),
      // 30-day sign-ins: an extra for "Never signed in", given 8 s. At thousands of people a 30-day query can take
      // longer than the request may (scale test 2026-11-04); the gateway's meter answers for anyone it has seen.
      insightsOrNull(aws, s.logGroup, MINT_QUERY, sFrom, sTo, { ttl: TTL.long, deadlineMs: MINT_DEADLINE_MS }),
      listRecords().catch(() => []),
      sweep,
    ]);
    const seen = await seenByGateway();
    const accessOf = await accessIndex();
    const recordBy = new Map(records.map((r) => [r.sub, r]));
    const bySub = Object.fromEntries(act.map((r) => [r.sub, r]));
    const usageBy = new Map(usage.users.map((x) => [x.sub ?? x.email ?? '', x]));
    const spendBy = new Map((spend?.rows ?? []).map((x) => [x.userId, x]));
    // monthlySpend already covers the directory (spendRoster). This catches anyone the directory read just now has that
    // the roster's read didn't (they're cached separately): ask the gateway by id, which returns the cap that applies
    // (their own, a group's or the organization's) with $0 spent, so nobody shows a cap the gateway doesn't have.
    if (spend?.available) {
      const missing = users.map((u) => u.sub).filter((x) => !spendBy.has(x));
      for (const [k, v] of await effectiveFor(missing).catch(() => new Map())) spendBy.set(k, v);
    }
    const todayBy = new Map<string, number>();
    for (const r of today ?? []) for (const k of [r.metric[SUB], r.metric[EMAIL]]) if (k) todayBy.set(k, (todayBy.get(k) ?? 0) + r.v);
    const mode = groupMatchMode(cfg);
    const minted = mint ? new Set(mint.filter((r) => +r.n > 0).map((r) => r.sub)) : null;
    const rows = users.map((u) => {
      const a = bySub[u.sub]; const us = usageBy.get(u.sub) ?? (u.email ? usageBy.get(u.email) : undefined); const sp = spendBy.get(u.sub);
      const todayUsd = today ? todayBy.get(u.sub) ?? (u.email ? todayBy.get(u.email) : undefined) ?? 0 : null;
      const activity = a ? { requests: +a.requests, errors: +a.errors, sessions: +a.sessions, bootstraps: +a.bootstraps, managed: +a.managed || 0, lastSeen: iso(a.lastSeen) } : null;
      return {
        ...u, access: accessOf(u.sub), activity, policyIndex: resolvePolicy(cfg.policies, tokenGroupsFor(mode, u.groups), u.email),
        usage: us ? { cost: us.cost, tokens: us.tokens.total, sessions: us.sessions, todayUsd }
          : todayUsd ? { cost: 0, tokens: 0, sessions: 0, todayUsd } : null,
        spend: sp ? { monthToDate: sp.spendUsd, cap: sp.capUsd, utilization: sp.utilization, source: sp.capSource?.type ?? null, blocked: sp.blocked } : null,
        neverSignedIn: neverSignedIn(u.sub, activity !== null, seen, minted, u.status),
        // Suspension details (who, when, why) while the person is still in the directory; null = never offboarded.
        offboarding: recordBy.has(u.sub) ? summary(recordBy.get(u.sub)!) : null,
      };
    });
    // principals seen in logs but absent from Cognito (deleted users, or sign-ins before a directory sync);
    // `former` = the console removed them and kept a record
    const inDirectory = new Set(users.map((u) => u.sub));
    const orphans = act.filter((r) => !inDirectory.has(r.sub)).map((r) => {
      const rec = recordBy.get(r.sub);
      return { sub: r.sub, email: r.email || rec?.email || null, requests: +r.requests, lastSeen: iso(r.lastSeen), former: rec ? { state: rec.state, removedAt: summary(rec).removedAt } : null };
    });
    const dir = await directorySnapshot();
    return ok({ directory: { readAt: dir.builtAt, failedGroups: dir.failedGroups }, users: rows, orphans, groups: groupList.map((g) => ({ name: g.name, description: g.description, usersInPolicy: cfg.policies.filter((p) => p.match.groups?.includes(g.name)).map((p) => p.index) })), groupsClaimConfigured: !!cfg.oidc.groups_claim, groupsClaim: cfg.oidc.groups_claim ?? null, groupMatch: mode, usageAvailable: usage.users.length > 0, spendAvailable: !!spend?.available });
  }),
  route('GET', '/users/:sub', async (req, p) => {
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const [users, cfg] = await Promise.all([directory(), loadConfig(aws, s)]);
    const u = users.find((x) => x.sub === p.sub || x.email === p.sub);
    // Someone no longer in the directory is looked up by their Cognito sub, or by the offboarding record the Admin
    // Center kept for them. Anything else that matches nobody is not a person, and never reaches a query.
    if (!u && !SUB_RE.test(p.sub) && !(await getRecord(p.sub).catch(() => null))) return notFound('user');
    const sub = u?.sub ?? p.sub;
    const bySub = `sub = ${qstr(sub)}`;
    const now = new Date();
    const sTo = new Date(Math.ceil(now.getTime() / 3600e3) * 3600e3), sFrom = new Date(Math.floor((now.getTime() - 30 * 86400e3) / 3600e3) * 3600e3);
    // Their activity (requests by model, events, telemetry usage) is for the admin only: for a
    // viewer it isn't read at all, and comes back empty with `activityHidden`.
    const admin = isAdmin(req);
    const none = async () => [] as Awaited<ReturnType<typeof insights>>;
    const [byModel, timeline, denied, usage, spend, mint, rec] = await Promise.all([
      admin ? insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${bySub} and evt = "inference" and path = "/v1/messages" | stats count() as requests, sum(status>=400) as errors, pct(ms,50) as p50, pct(ms,95) as p95 by model`, from, to) : none(),
      // For a viewer only when the person is gone from the directory: the events then show they existed (not returned).
      admin || !u ? insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${bySub} | sort @timestamp desc | limit 200`, from, to) : none(),
      admin ? insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter ${bySub} and ((evt = "inference" and path = "/v1/messages" and status >= 400) or evt = "spend.blocked" or evt = "desktop_bootstrap.denied") | sort @timestamp desc | limit 50`, from, to) : none(),
      // this person's own queries, never everyone's list filtered down (which stopped at 500 people)
      admin ? usageForPerson({ sub, email: u?.email ?? null }, from, to).catch(() => null) : Promise.resolve(null),
      effectiveSpend(undefined, sub).catch(() => null),
      // same sign-in check as the list (shared cache key and meter), so the page agrees with the table
      insightsOrNull(aws, s.logGroup, MINT_QUERY, sFrom, sTo, { ttl: TTL.long, deadlineMs: MINT_DEADLINE_MS }),
      getRecord(sub).catch(() => null),
    ]);
    if (!u && timeline.length === 0 && !rec) return notFound('user');
    const access = (await accessIndex())(sub);
    const seen = await seenByGateway();
    const minted = mint ? new Set(mint.filter((r) => +r.n > 0).map((r) => r.sub)) : null;
    return ok({
      user: {
        ...(u ?? { sub, email: rec?.email ?? timeline.find((r) => r.email)?.email ?? null, status: 'NOT_IN_DIRECTORY', groups: rec?.groups ?? [] }), access,
        neverSignedIn: neverSignedIn(sub, timeline.length > 0, seen, minted, u?.status),
        offboarding: rec ? { ...summary(rec), history: rec.history, spendAtOffboard: rec.spendAtOffboard, priorMonthlyCapCents: rec.priorMonthlyCapCents, consoleRole: rec.consoleRole } : null,
      },
      policyIndex: u ? resolvePolicy(cfg.policies, tokenGroupsFor(groupMatchMode(cfg), u.groups), u.email) : null,
      groupMatch: groupMatchMode(cfg),
      byModel: byModel.map((r) => ({ model: r.model || '(rejected)', requests: +r.requests, errors: +r.errors, p50: +r.p50, p95: +r.p95 })),
      timeline: admin ? timeline.map(toEvent) : [], denied: denied.map(toEvent),
      usage, // telemetry tokens + USD for the selected range (null when the user has not reported telemetry)
      activityHidden: !admin,
      spend: spend?.available ? { rows: spend.rows, meter: spend.meter } : { rows: [], unavailable: spend ? { reason: spend.reason, message: spend.message } : { reason: 'disabled', message: 'Spend caps not enforced (admin: block disabled)' } },
    });
  }),
  // One person's model requests, newest first, with the tokens of each (core/requests.ts).
  // Admin only, like the rest of a person's activity. ?before=<ms> is the `next` of the previous page.
  route('GET', '/users/:sub/requests', async (req, p) => {
    if (!isAdmin(req)) return adminOnly();
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const u = (await directory()).find((x) => x.sub === p.sub || x.email === p.sub);
    // Someone gone from the directory is still found by their sub; anything else never reaches a query.
    if (!u && !SUB_RE.test(p.sub)) return notFound('user');
    const rawBefore = q1(req.query, 'before'), rawLimit = q1(req.query, 'limit');
    if (rawBefore != null && !/^\d{1,15}$/.test(rawBefore)) return bad('before must be the next value of the previous page.');
    if (rawLimit != null && !/^\d{1,3}$/.test(rawLimit)) return bad(`limit must be a whole number from 1 to ${PAGE_MAX}.`);
    const limit = Math.min(PAGE_MAX, Math.max(1, rawLimit ? Number(rawLimit) : PAGE_DEFAULT));
    const cfg = await loadConfig(aws, s);
    return ok(await personRequests({ aws, logGroup: s.logGroup, invocationLogGroup: s.invocationLogGroup, clientEventsLogGroup: s.clientEventsLogGroup, region: s.region, cfg,
      sub: u?.sub ?? p.sub, from, to, before: rawBefore ? Number(rawBefore) : null, limit }));
  }),
  // One person's Claude Code sessions, newest first (client events; Platform › Insights).
  route('GET', '/users/:sub/sessions', async (req, p) => {
    if (!isAdmin(req)) return adminOnly();
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const u = (await directory()).find((x) => x.sub === p.sub || x.email === p.sub);
    if (!u && !SUB_RE.test(p.sub)) return notFound('user');
    const rawBefore = q1(req.query, 'before');
    if (rawBefore != null && !/^\d{1,15}$/.test(rawBefore)) return bad('before must be the next value of the previous page.');
    try { return ok({ available: true, pageSize: SESSIONS_PAGE, ...(await personSessions(aws, s.clientEventsLogGroup, { email: u?.email ?? null, sub: u?.sub ?? p.sub }, from, to, rawBefore ? Number(rawBefore) : null)) }); }
    catch (e) { if (isMissingGroup(e)) return ok({ available: false, sessions: [], next: null }); throw e; }
  }),
  // What one person did: tools (uses, failures, speed, rejections), clients and versions with their speed, errors.
  route('GET', '/users/:sub/activity', async (req, p) => {
    if (!isAdmin(req)) return adminOnly();
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const u = (await directory()).find((x) => x.sub === p.sub || x.email === p.sub);
    if (!u && !SUB_RE.test(p.sub)) return notFound('user');
    try { return ok({ available: true, ...(await activitySummary(aws, s.clientEventsLogGroup, from, to, { email: u?.email ?? null, sub: u?.sub ?? p.sub })) }); }
    catch (e) { if (isMissingGroup(e)) return ok({ available: false, tools: [], clients: [], errors: [], requests: 0, withClient: 0 }); throw e; }
  }),
];
