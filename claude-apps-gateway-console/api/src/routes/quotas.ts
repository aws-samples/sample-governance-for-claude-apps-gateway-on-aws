// Spend limits reads. The gateway's admin API pages its lists with a cursor and has
// no totals or filters, so the console API walks each list once, caches the walk for a minute, and serves totals,
// filter counts, search, sorting and pages from it:
//
//   GET /quotas              caps (every spend limit, `truncated` past the 1,000-cap read limit) + configured facts
//   GET /quotas/effective    ?period=&page=&limit=&sort=&q=&filter=   spend against caps, one page + totals + counts
//                            (?user=<sub> keeps the old single-call shape for one person)
//   GET /quotas/export       ?period=&sort=&q=&filter=                every matching row as CSV (JSON-wrapped)
//   GET /quotas/audit        ?page=&limit=&who=&action=&period=&entry= cap history, filtered + paged, with a total
import { getCtx } from '../core/ctx.js';
import { loadConfig } from '../core/config.js';
import { ok, onboardingWrites, route, q1, type Res, type Route } from '../core/http.js';
import { getConsoleSettings } from '../core/console-settings.js';
import { cached, invalidate, peek, TTL } from '../core/cache.js';
import { adminGet, AdminUnavailable, cents, type SpendLimit, type EffectiveRow, type AuditRow } from '../core/admin.js';
import { insights } from '../core/logs.js';
import { deriveAccess, listRecords, type PersonRecord } from '../core/people-records.js';
import { PERIODS, type Period } from '../shared/caps.js';
import { ACCESS_LABEL, cantSignIn, capMeasurable, type Access } from '../shared/access.js';
import { csvCell } from '../shared/csv.js';

type List<T> = { data: T[]; has_more?: boolean; next_page?: string | null; first_id?: string; last_id?: string };

/** The console reads at most this many caps (100 pages of 100, ~15 s). 1,000 was too few once people have their own
 *  caps: 5,000 people invited from the console have 3,500+ (scale test 2026-11-04). Past it, `truncated` says so. */
export const CAP_READ_LIMIT = 10_000;
/** Pages of 200 people walked for totals (10,000 people). Past it, `truncated` says so. */
export const EFFECTIVE_WALK_PAGES = 50;
/** Pages of 100 audit entries walked for the history (20,000 changes). */
export const AUDIT_WALK_PAGES = 200;

/**
 * The id of the gateway's newest cap change (its audit list is newest first). Every cached read of caps keys on it, so
 * a change made anywhere (another Lambda instance, another tab, the gateway's own API) shows on the next read instead of
 * after the cache expires. The deployed API runs several Lambda instances, each with its own memory cache, so a write
 * only clears the cache of the instance that made it. One small request, shared for 2 s.
 */
export async function capsVersion(): Promise<string> {
  const { aws, s } = getCtx();
  // A failure (no key, gateway unreachable) throws like any admin read, so the page shows the gateway's own reason.
  return cached('admin:audithead', 2000, async () => String((await adminGet<List<AuditRow>>(aws, s, '/v1/organizations/spend_limits/audit', { limit: '1' })).data[0]?.id ?? 'none'));
}

export async function allLimitsMeta(): Promise<{ limits: SpendLimit[]; truncated: boolean }> {
  const { aws, s } = getCtx();
  // Keyed on the newest cap change, so any change anywhere is a new key: the walk can be kept a while.
  return cached(`admin:limits:${await capsVersion()}`, TTL.long, async () => {
    const out: SpendLimit[] = []; let after: string | undefined;
    do {
      const r = await adminGet<List<SpendLimit>>(aws, s, '/v1/organizations/spend_limits', { limit: '100', after_id: after });
      out.push(...r.data);
      after = r.has_more && r.data.length ? r.last_id ?? out[out.length - 1]?.id : undefined;
    } while (after && out.length < CAP_READ_LIMIT);
    return { limits: out, truncated: !!after };
  });
}
export async function allLimits(): Promise<SpendLimit[]> { return (await allLimitsMeta()).limits; }
/** Caps read just now (not from the cache): what a write compares against. */
export async function freshLimits(): Promise<SpendLimit[]> { invalidate('admin:limits'); return allLimits(); }

/**
 * Which models the gateway's spend meter prices at exact rates. The gateway logs
 * "spend meter has no exact rates for <model> (<upstream>)" at startup for models it meters at the
 * unknown-model default tier ($5 / $25 per Mtok in 2.1.274), so caps for those models aren't measured at the real rate.
 */
async function meterNotes() {
  const { aws, s } = getCtx();
  return cached('admin:meter-notes', TTL.medium, async () => {
    const to = new Date(); to.setSeconds(0, 0); to.setMinutes(to.getMinutes() + 1);
    const from = new Date(to.getTime() - 7 * 86400e3);
    // Newest first, with the config loads mixed in: only warnings logged since the latest boot count, so a pricing
    // fix stops being flagged as soon as the new config is running (older tasks' warnings are history).
    const defaultTier = { inputPerMtok: 5, outputPerMtok: 25, cacheWritePerMtok: 6.25, cacheReadPerMtok: 0.5 };
    let rows: Array<Record<string, string>>;
    // A failed check is not an all-clear: say it couldn't be checked (the page shows that instead of "exact rates").
    try { rows = await insights(aws, s.logGroup, 'fields @message | filter @message like /spend meter has no exact rates/ or evt = "config.load" | sort @timestamp desc | limit 200', from, to, { ttl: TTL.medium, limit: 200 }); }
    catch (e) { return { unknownRateModels: [] as string[], checked: false, defaultTier, note: `Couldn't check which models the meter prices at exact rates: ${(e as Error).message}` }; }
    const unknown = new Set<string>();
    const lastBoot = rows.findIndex((r) => (r['@message'] ?? '').includes('"evt":"config.load"'));
    for (const r of lastBoot === -1 ? rows : rows.slice(0, lastBoot)) {
      const msg = r['@message'] ?? '';
      // startup form: "no exact rates for claude-opus-5-5 (us.anthropic.claude-opus-5-5)"; per-request form: "no exact rates for model 'us.anthropic.claude-opus-5-5'"
      const m = /no exact rates for (?:model '([^']+)'|(\S+) \(([^)]+)\))/.exec(msg);
      if (m) unknown.add(m[1] ?? m[3]); // keep the upstream id in both forms
    }
    return { unknownRateModels: [...unknown], checked: true, defaultTier, note: unknown.size ? 'Models listed here are metered at the unknown-model default tier, not their real rate, so spend and caps for them are off (too high or too low). Add pricing.overrides for these upstream ids in gateway.yaml for exact metering.' : 'All configured models are metered at exact rates.' };
  });
}

export function unavailable(e: unknown, cfgEnabled: boolean) {
  const err = e as AdminUnavailable;
  const hint = err.reason === 'network' ? 'The Admin Center calls the admin API on the gateway\'s mutual-TLS listener (port 8443). Check that listener, its security group ingress, and that the client certificate is signed by the CA in its trust store.'
    : err.reason === 'no_cert' ? 'Seed <gatewayName>-admin-mtls-client in Secrets Manager (JSON {cert, key}, PEM) and grant the Admin Center GetSecretValue on it; see the gateway README "Admin API over mutual TLS".'
    : err.reason === 'no_key' ? 'Create <gatewayName>-admin-read-key in Secrets Manager and grant the Admin Center GetSecretValue on it.'
    : err.reason === 'disabled' ? 'Enable the admin: block in gateway.yaml and redeploy the gateway.'
    : err.reason === 'denied' ? (err.status === 403 && /port 8443|client certificate/i.test(err.message) ? 'The gateway serves the admin API only over mutual TLS now: set GATEWAY_ADMIN_URL (<publicUrl>:8443) and GATEWAY_ADMIN_MTLS_SECRET on the Admin Center and redeploy it.' : 'The gateway refused the call. Check that its access_control.allow_cidrs admits the Admin Center\'s egress IP (the gateway logs access.denied with reason ip_not_allowlisted), and that the read key is listed under admin.read_keys.')
    : 'Retry. If it persists, see Logs for admin API errors.';
  return { enabled: cfgEnabled, available: false, reason: err.reason ?? 'error', message: err.message, hint };
}

export interface EffectiveSpendRow { userId: string; email: string | null; name: string | null; groups: string[]; period: string; spendUsd: number; capUsd: number | null; capSource: EffectiveRow['source']; spendLimitId: string | null; utilization: number | null;
  /** The cap that applies is $0: every request is refused (a share of $0 means nothing, so utilization is null). */
  blocked: boolean;
  /** Can they use Claude right now (shared/access.ts): the one definition every page labels and counts by. */
  access: Access;
  /** Can't sign in (access is suspended, suspend_incomplete or signin_off): the "Suspended" filter and count. */
  suspended: boolean }
export type EffectiveSpend =
  | { available: true; rows: EffectiveSpendRow[]; hasMore: boolean; meter: Awaited<ReturnType<typeof meterNotes>> }
  | { available: false; rows: EffectiveSpendRow[]; reason: string; message?: string; hint?: string; enabled?: boolean };

/** A gateway row; access is filled in after the cache by withAccess (who's suspended changes without a cap change). */
const toRow = (x: EffectiveRow): EffectiveSpendRow => ({
  userId: x.scope.user_id, email: x.actor.email_address, name: x.actor.name, groups: x.groups, period: x.period,
  spendUsd: cents(x.period_to_date_spend) ?? 0, capUsd: cents(x.amount), capSource: x.source, spendLimitId: x.spend_limit_id,
  utilization: x.amount && Number(x.amount) > 0 ? Number(x.period_to_date_spend) / Number(x.amount) : null,
  blocked: x.amount !== null && Number(x.amount) === 0, access: 'unknown', suspended: false,
});

export type AccessOf = (sub: string) => Access;
/**
 * Everyone's access, from the directory, the offboarding records and the gateway's own monthly caps. Each source is
 * cached on its own; one that can't be read degrades the answer (see deriveAccess), it never fails the page.
 */
export async function accessIndex(): Promise<AccessOf> {
  const { aws, s } = getCtx();
  const { directory } = await import('./users.js');
  const [cfg, people, records] = await Promise.all([loadConfig(aws, s), directory().catch(() => null), listRecords().catch(() => [] as PersonRecord[])]);
  // Each person's own monthly cap, from the monthly spend walk (one row per person the meter has seen, with the cap
  // that applies and where it comes from). It used to come from the caps list, which stopped at 1,000 caps, so at
  // scale most suspended people's $0 caps weren't seen and they read "Suspended · not finished" (scale test
  // 2026-11-04). Someone the meter hasn't seen is unknown here (undefined): deriveAccess then trusts the record.
  let own: Map<string, string | null> | null = null;
  if (cfg.admin.enabled) {
    const ownOf = (r: EffectiveSpendRow) => (r.capSource?.type === 'user' && r.capUsd != null ? String(Math.round(r.capUsd * 100)) : null);
    try {
      own = new Map(); for (const r of (await rawWalk('monthly')).rows) own.set(r.userId, ownOf(r));
      // People whose access turns on their own cap (sign-in off, or a console record) but whom the meter hasn't seen
      // (suspended before they ever signed in): asked for by id. Usually a handful.
      const recorded = new Set(records.map((r) => r.sub));
      const need = (people ?? []).filter((p) => !own!.has(p.sub) && (!p.enabled || recorded.has(p.sub))).map((p) => p.sub);
      for (const r of await rawFor(need)) own.set(r.userId, ownOf(r));
    } catch { own = null; }
  }
  const bySub = new Map((people ?? []).map((p) => [p.sub, p]));
  const recs = new Map(records.map((r) => [r.sub, r]));
  return (sub) => {
    const u = bySub.get(sub);
    return deriveAccess({ user: u ? { enabled: u.enabled, status: u.status } : null, record: recs.get(sub) ?? null, capsEnforced: cfg.admin.enabled, ownMonthlyCents: own && own.has(sub) ? own.get(sub)! : undefined });
  };
}
export const withAccess = (rows: EffectiveSpendRow[], of: AccessOf) => rows.map((r) => { const access = of(r.userId); return { ...r, access, suspended: cantSignIn(access) }; });

/** Access (who can sign in), applied after any cache: it changes without a cap change. Groups and group caps are
 *  shown as the gateway reports them: from 2.1.295 it resolves them from the latest sign-in (2.1.274 kept a group
 *  after someone left it, which the console corrected until the upgrade to 2.1.309; verified live 2026-10-30). */
async function finisher(): Promise<(rows: EffectiveSpendRow[]) => EffectiveSpendRow[]> {
  const of = await accessIndex();
  return (rows) => withAccess(rows, of);
}

/** One page (200) of per-user spend-to-date and the cap that applies. Used for one person and by the older pages.
 *  Never sends sort=spend_desc: the gateway then leaves out everyone with no spend this period (verified on 2.1.309,
 *  2026-11-04), so a person who hasn't spent yet would get no row at all. */
export async function effectiveSpend(period?: string, user?: string, q?: string): Promise<EffectiveSpend> {
  const { aws, s } = getCtx(); const cfg = await loadConfig(aws, s);
  if (!cfg.admin.enabled) return { available: false, reason: 'disabled', message: 'Spend caps not enforced (admin: block disabled).', rows: [] };
  try {
    // The meter check runs alongside, not after: one after the other was ~15 s for a Person page cold (scale test).
    const [r, finish, meter] = await Promise.all([
      cached(`admin:eff:${await capsVersion()}:${period ?? ''}:${user ?? ''}:${q ?? ''}`, TTL.short, () => adminGet<List<EffectiveRow>>(aws, s, '/v1/organizations/spend_limits/effective', { 'period[]': period ? [period] : undefined, 'user_ids[]': user ? [user] : undefined, q: q || undefined, limit: '200' })),
      finisher(), meterNotes(),
    ]);
    return { available: true, rows: finish(r.data.map(toRow)), hasMore: !!r.next_page, meter };
  } catch (e) { return { ...unavailable(e, true), available: false, rows: [] }; }
}

/* ---------- the full walk behind totals, counts, search, sort and pages ---------- */

export interface EffectiveWalk { rows: EffectiveSpendRow[]; truncated: boolean; walkedAt: string }
/**
 * Every row the gateway's meter has for a period: follows its opaque `next_page` cursor (passed back as `page`) until it
 * runs out or EFFECTIVE_WALK_PAGES. Cached for a minute; a failed walk isn't cached.
 *
 * The list is everyone the meter has ever seen, with $0 for people who haven't spent this period, including people
 * who have since left. It's unsorted on purpose: with sort=spend_desc the gateway (2.1.309) returns only people with
 * spend this period and no cursor to the rest, which hid everyone else at the start of each month. The console sorts.
 * Who a page lists is spendRoster's job.
 */
export async function effectiveAll(period: Period): Promise<EffectiveWalk> {
  const walk = await rawWalk(period);
  return { ...walk, rows: (await finisher())(walk.rows) };
}
/** These people's monthly rows by id, before access is filled in (batches of 100). */
async function rawFor(subs: string[]): Promise<EffectiveSpendRow[]> {
  if (!subs.length) return [];
  const { aws, s } = getCtx();
  const v = await capsVersion();
  const out: EffectiveSpendRow[] = [];
  for (let i = 0; i < subs.length; i += 100) {
    const ids = subs.slice(i, i + 100);
    const r = await cached(`admin:efffor:${v}:monthly:${ids.join(',')}`, TTL.short, () => adminGet<List<EffectiveRow>>(aws, s, '/v1/organizations/spend_limits/effective', { 'period[]': ['monthly'], 'user_ids[]': ids, limit: '200' }));
    out.push(...r.data.map(toRow));
  }
  return out;
}
/** One person's monthly row as the gateway reports it (spend, the cap that applies and where it comes from), without
 *  the access label: what a write's snapshot needs. undefined = the gateway returned no row for them. */
export async function monthlyRowFor(sub: string): Promise<EffectiveSpendRow | undefined> {
  return (await rawFor([sub])).find((r) => r.userId === sub);
}
/** The walk before access is filled in (accessIndex reads own caps from it, so it can't need access itself). */
async function rawWalk(period: Period): Promise<EffectiveWalk> {
  const { aws, s } = getCtx();
  return cached(`admin:effall:${await capsVersion()}:${period}`, TTL.medium, async () => {
    const out: EffectiveRow[] = []; const seen = new Set<string>();
    let page: string | undefined; let n = 0;
    do {
      const r = await adminGet<List<EffectiveRow>>(aws, s, '/v1/organizations/spend_limits/effective', { 'period[]': [period], limit: '200', page });
      for (const x of r.data) if (!seen.has(x.scope.user_id)) { seen.add(x.scope.user_id); out.push(x); }
      const next = r.next_page ?? undefined;
      page = next && next !== page && r.data.length ? next : undefined;
      n++;
    } while (page && n < EFFECTIVE_WALK_PAGES);
    return { rows: out.map(toRow), truncated: !!page, walkedAt: new Date().toISOString() };
  });
}

/**
 * Who Spend limits lists for a period, and what Overview, People and Cost count from: everyone in the directory, plus
 * anyone else with spend this period (removed people, sign-ins the directory doesn't have). Directory people the meter
 * hasn't seen (invited, never signed in) are asked for by id, so each shows the cap the gateway would apply, at $0.
 * People who have left and spent nothing this period aren't listed; any cap they still have is on All caps.
 * If the directory can't be read, every row the gateway returned is listed rather than hiding anyone.
 */
export async function spendRoster(period: Period): Promise<EffectiveWalk> {
  const { directory } = await import('./users.js');
  const [walk, people] = await Promise.all([effectiveAll(period), directory().catch(() => null)]);
  if (!people) return walk;
  const bySub = new Map(people.map((p) => [p.sub, p]));
  const walked = new Set(walk.rows.map((r) => r.userId));
  const missing = people.map((p) => p.sub).filter((x) => !walked.has(x));
  const asked = missing.length ? await effectiveFor(missing, period) : new Map<string, EffectiveSpendRow>();
  const rows = [...walk.rows.filter((r) => bySub.has(r.userId) || r.spendUsd > 0), ...missing.flatMap((x) => asked.get(x) ?? [])]
    // The gateway has no email for someone it hasn't seen sign in; the directory does.
    .map((r) => (r.email ? r : { ...r, email: bySub.get(r.userId)?.email ?? null }));
  return { ...walk, rows };
}

/**
 * Month-to-date spend for everyone Spend limits lists (spendRoster, not one page of 200): what Overview, People and
 * Cost show, so their totals and near/over-cap/suspended counts agree. Same shape as effectiveSpend, plus `truncated`.
 */
export async function monthlySpend(): Promise<EffectiveSpend & { truncated?: boolean }> {
  const { aws, s } = getCtx(); const cfg = await loadConfig(aws, s);
  if (!cfg.admin.enabled) return { available: false, reason: 'disabled', message: 'Spend caps not enforced (admin: block disabled).', rows: [] };
  try {
    const [walk, meter] = await Promise.all([spendRoster('monthly'), meterNotes()]);
    return { available: true, rows: walk.rows, hasMore: walk.truncated, truncated: walk.truncated, meter };
  } catch (e) { return { ...unavailable(e, true), available: false, rows: [] }; }
}
/**
 * The cap that applies to each of these people (own, group or organization) and their spend, straight from the
 * gateway, for people the full walk doesn't list. Batches of 100 ids.
 */
export async function effectiveFor(subs: string[], period: Period = 'monthly'): Promise<Map<string, EffectiveSpendRow>> {
  const { aws, s } = getCtx();
  const out = new Map<string, EffectiveSpendRow>();
  if (!subs.length) return out;
  const finish = await finisher();
  const v = await capsVersion();
  for (let i = 0; i < subs.length; i += 100) {
    const ids = subs.slice(i, i + 100);
    const r = await cached(`admin:efffor:${v}:${period}:${ids.join(',')}`, TTL.short, () => adminGet<List<EffectiveRow>>(aws, s, '/v1/organizations/spend_limits/effective', { 'period[]': [period], 'user_ids[]': ids, limit: '200' }));
    for (const x of finish(r.data.map(toRow))) out.set(x.userId, x);
  }
  return out;
}

/** Over a cap (≥ 100%) and near one (75–99%), counted the same way as Spend limits' "At 75%+" (= over + near). */
export function capCounts(rows: EffectiveSpendRow[]) {
  const m = rows.filter(measurable);
  return { overCap: m.filter((r) => (r.utilization ?? 0) >= 1).length, nearCap: m.filter((r) => (r.utilization ?? 0) >= NEAR && (r.utilization ?? 0) < 1).length, suspended: rows.filter((r) => r.suspended).length };
}

export const NEAR = 0.75;
export type SpendFilter = 'all' | 'capped' | 'near' | 'none' | 'suspended';
export const SPEND_FILTERS: SpendFilter[] = ['all', 'capped', 'near', 'none', 'suspended'];
/** A cap share that means something: they can sign in (shared/access.ts), and it isn't a $0 block. */
export const measurable = (r: EffectiveSpendRow) => capMeasurable(r.access) && !r.blocked && r.capUsd != null && r.utilization != null;
export const FILTER_FNS: Record<SpendFilter, (r: EffectiveSpendRow) => boolean> = {
  all: () => true,
  capped: (r) => r.capUsd != null,
  near: (r) => measurable(r) && (r.utilization ?? 0) >= NEAR,
  none: (r) => r.capUsd == null,
  suspended: (r) => r.suspended,
};
export const SPEND_SORTS = ['spend_desc', 'spend_asc', 'used_desc', 'used_asc', 'cap_desc', 'cap_asc', 'name_asc', 'name_desc'] as const;
export type SpendSort = typeof SPEND_SORTS[number];
const nameOf = (r: EffectiveSpendRow) => (r.email ?? r.name ?? r.userId).toLowerCase();
const usedOf = (r: EffectiveSpendRow) => (measurable(r) ? r.utilization! : -1);
const SORT_FNS: Record<SpendSort, (a: EffectiveSpendRow, b: EffectiveSpendRow) => number> = {
  spend_desc: (a, b) => b.spendUsd - a.spendUsd, spend_asc: (a, b) => a.spendUsd - b.spendUsd,
  used_desc: (a, b) => usedOf(b) - usedOf(a), used_asc: (a, b) => usedOf(a) - usedOf(b),
  cap_desc: (a, b) => (b.capUsd ?? -1) - (a.capUsd ?? -1), cap_asc: (a, b) => (a.capUsd ?? Infinity) - (b.capUsd ?? Infinity),
  name_asc: (a, b) => nameOf(a).localeCompare(nameOf(b)), name_desc: (a, b) => nameOf(b).localeCompare(nameOf(a)),
};
export function searchRows(rows: EffectiveSpendRow[], q: string | undefined): EffectiveSpendRow[] {
  const t = (q ?? '').trim().toLowerCase();
  if (!t) return rows;
  return rows.filter((r) => (r.email ?? '').toLowerCase().includes(t) || (r.name ?? '').toLowerCase().includes(t) || r.userId.toLowerCase().includes(t) || r.groups.some((g) => g.toLowerCase().includes(t)));
}
export interface SpendQuery { filter: SpendFilter; q?: string; sort: SpendSort }
export function parseSpendQuery(query: Record<string, string | string[] | undefined>): SpendQuery & { period: Period; page: number; limit: number } {
  const p = q1(query, 'period');
  const f = q1(query, 'filter');
  const so = q1(query, 'sort');
  const page = Math.max(1, Math.floor(Number(q1(query, 'page') ?? 1)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(q1(query, 'limit') ?? 25)) || 25));
  return {
    period: (PERIODS as string[]).includes(p ?? '') ? (p as Period) : 'monthly',
    filter: (SPEND_FILTERS as string[]).includes(f ?? '') ? (f as SpendFilter) : 'all',
    sort: (SPEND_SORTS as readonly string[]).includes(so ?? '') ? (so as SpendSort) : 'spend_desc',
    q: q1(query, 'q')?.trim() || undefined, page, limit,
  };
}
/** Rows matching the filter and search, sorted. Ties (most people at $0 early in a period) go by name, so every
 *  refresh of the walk pages the same way. */
export function matchingRows(rows: EffectiveSpendRow[], o: SpendQuery): EffectiveSpendRow[] {
  return searchRows(rows, o.q).filter(FILTER_FNS[o.filter]).map((r, i) => [r, i] as const).sort((a, b) => SORT_FNS[o.sort](a[0], b[0]) || nameOf(a[0]).localeCompare(nameOf(b[0])) || a[1] - b[1]).map(([r]) => r);
}
/** Totals over everyone for the period (never the visible page): the page's KPIs. */
export function spendTotals(rows: EffectiveSpendRow[]) {
  const near = rows.filter(FILTER_FNS.near).length;
  const highest = rows.filter(measurable).sort((a, b) => (b.utilization ?? 0) - (a.utilization ?? 0))[0] ?? null;
  return {
    people: rows.length, spentUsd: Math.round(rows.reduce((a, r) => a + r.spendUsd, 0) * 1e5) / 1e5, near,
    highest: highest && { userId: highest.userId, email: highest.email, name: highest.name, utilization: highest.utilization },
    counts: Object.fromEntries(SPEND_FILTERS.map((f) => [f, rows.filter(FILTER_FNS[f]).length])) as Record<SpendFilter, number>,
  };
}
export function spendPage(walk: EffectiveWalk, o: SpendQuery & { page: number; limit: number }) {
  const all = matchingRows(walk.rows, o);
  const pageCount = Math.max(1, Math.ceil(all.length / o.limit));
  const page = Math.min(o.page, pageCount);
  const rows = all.slice((page - 1) * o.limit, page * o.limit);
  const { counts, ...totals } = spendTotals(walk.rows);
  return { rows, hasMore: page < pageCount, page, limit: o.limit, pageCount, total: all.length, sort: o.sort, filter: o.filter, q: o.q ?? null, counts, totals, truncated: walk.truncated, walkedAt: walk.walkedAt };
}

/* ---------- CSV export ---------- */

// One cell rule for every export (shared/csv.ts); re-exported for the tests that import it from here.
export { csvCell };
const capFrom = (r: EffectiveSpendRow) => (!r.capSource ? '' : r.capSource.type === 'rbac_group' ? `group ${r.capSource.rbac_group_id ?? ''}`.trim() : r.capSource.type === 'organization' ? 'organization' : 'person');
export function spendCsv(rows: EffectiveSpendRow[], period: Period): string {
  const head = ['email', 'name', 'user_id', 'groups', 'period', 'spend_usd', 'cap_usd', 'cap_from', 'used_pct', 'state'];
  const lines = [head.join(',')];
  for (const r of rows) {
    const state = r.suspended || r.access === 'removed' || r.access === 'drift' ? ACCESS_LABEL[r.access].label.toLowerCase() : r.blocked ? 'blocked ($0 cap)' : r.capUsd == null ? 'no cap' : '';
    lines.push([r.email, r.name, r.userId, r.groups.join(' '), period, Math.round(r.spendUsd * 100) / 100, r.capUsd, capFrom(r), measurable(r) ? Math.round(r.utilization! * 1000) / 10 : null, state].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
/** gateway-spend-monthly-near-2026-10-10T14-02-00Z.csv: no colons, so every OS keeps the name. */
export const exportFilename = (period: Period, filter: SpendFilter, at = new Date()) => `gateway-spend-${period}-${filter}-${at.toISOString().slice(0, 19).replace(/:/g, '-')}Z.csv`;

/* ---------- cap history (audit) ---------- */

export type AuditKind = 'set' | 'changed' | 'removed';
interface RawLimit { scope?: { type?: string; rbac_group_id?: string; user_id?: string }; amount?: string | number | null; period?: string }
export const auditKind = (r: AuditRow): AuditKind => (/delete/.test(r.action) ? 'removed' : r.before ? 'changed' : 'set');
const auditLimit = (r: AuditRow) => ((r.after ?? r.before ?? null) as RawLimit | null);
export interface AuditWalk { rows: AuditRow[]; truncated: boolean; walkedAt: string }
/** Every audit entry, newest first. The cursor is the last id as the gateway sent it (a string in 2.1.274). */
export async function auditAll(): Promise<AuditWalk> {
  const { aws, s } = getCtx();
  return cached(`admin:audit:all:${await capsVersion()}`, TTL.medium, async () => {
    const out: AuditRow[] = []; let after: string | undefined; let n = 0;
    do {
      const r = await adminGet<List<AuditRow>>(aws, s, '/v1/organizations/spend_limits/audit', { limit: '100', after_id: after });
      out.push(...r.data);
      const last = r.last_id ?? r.data.at(-1)?.id;
      after = r.has_more && r.data.length && last != null && String(last) !== after ? String(last) : undefined;
      n++;
    } while (after && n < AUDIT_WALK_PAGES);
    return { rows: out, truncated: !!after, walkedAt: new Date().toISOString() };
  });
}
export type WhoFilter = { type: 'user'; id: string; label: string } | { type: 'group'; id: string; label: string; members: string[] } | { type: 'text'; id: string; label: string };
/** "Person or group": a group name (its own cap and its members' own caps), a person (sub, email or the part before @), else text. */
export async function resolveWho(who: string, audit: AuditRow[]): Promise<WhoFilter | null> {
  const t = who.trim(); if (!t) return null;
  const eff = await effectiveAll('monthly').catch(() => null);
  const { directory } = await import('./users.js');
  const people = await directory().catch(() => []);
  const groupOf = (x: string) => x.toLowerCase() === t.toLowerCase();
  const isGroup = audit.some((r) => { const s = auditLimit(r)?.scope; return s?.type === 'rbac_group' && !!s.rbac_group_id && groupOf(s.rbac_group_id); })
    || !!eff?.rows.some((r) => r.groups.some(groupOf)) || people.some((p) => p.groups.some(groupOf));
  if (isGroup) {
    const name = [...(eff?.rows.flatMap((r) => r.groups) ?? []), ...people.flatMap((p) => p.groups)].find(groupOf) ?? t;
    const members = new Set([...(eff?.rows.filter((r) => r.groups.some(groupOf)).map((r) => r.userId) ?? []), ...people.filter((p) => p.groups.some(groupOf)).map((p) => p.sub)]);
    return { type: 'group', id: name, label: name, members: [...members] };
  }
  const lower = t.toLowerCase();
  const cands = [...(eff?.rows.map((r) => ({ sub: r.userId, email: r.email })) ?? []), ...people.map((p) => ({ sub: p.sub, email: p.email }))];
  const m = cands.find((c) => c.sub === t) ?? cands.find((c) => (c.email ?? '').toLowerCase() === lower) ?? cands.find((c) => (c.email ?? '').toLowerCase().split('@')[0] === lower);
  if (m) return { type: 'user', id: m.sub, label: m.email ?? m.sub };
  const userAudit = audit.find((r) => auditLimit(r)?.scope?.user_id === t);
  if (userAudit) return { type: 'user', id: t, label: t };
  return { type: 'text', id: t, label: t };
}
export function matchesWho(r: AuditRow, w: WhoFilter | null, emailOf: (sub: string) => string | null): boolean {
  if (!w) return true;
  const s = auditLimit(r)?.scope;
  if (w.type === 'user') return s?.type === 'user' && s.user_id === w.id;
  if (w.type === 'group') return (s?.type === 'rbac_group' && (s.rbac_group_id ?? '').toLowerCase() === w.id.toLowerCase()) || (s?.type === 'user' && !!s.user_id && w.members.includes(s.user_id));
  const t = w.id.toLowerCase();
  return [s?.rbac_group_id, s?.user_id, s?.user_id ? emailOf(s.user_id) : null, r.target_id, r.target, s?.type === 'organization' ? 'organization everyone' : null].some((x) => !!x && x.toLowerCase().includes(t));
}
export const AUDIT_ACTIONS = ['all', 'set', 'changed', 'removed'] as const;

/**
 * One change to many people (a bulk cap) is one entry per person in the gateway's audit; Recent
 * changes shows it as one line. Consecutive entries form a batch when they are people's own caps with the same actor,
 * period and new amount (a removal, or a set to that amount whether or not they had a cap before), each within
 * BATCH_GAP_MS of the one before. The batch is its newest entry plus `batch`; `changed` says some had a cap before.
 */
export const BATCH_GAP_MS = 60_000;
export interface AuditBatch { count: number; subs: string[]; oldestAt: string | null; changed: number }
type Batched = AuditRow & { batch?: AuditBatch };
const batchKey = (r: AuditRow): string | null => {
  const l = auditLimit(r);
  if (l?.scope?.type !== 'user' || !l.scope.user_id) return null;
  const after = (r.after ?? null) as RawLimit | null;
  return JSON.stringify([r.actor, auditKind(r) === 'removed', l.period ?? null, after?.amount ?? null]);
};
export function groupAudit(rows: AuditRow[], gapMs = BATCH_GAP_MS): Batched[] {
  const out: Array<{ row: Batched; key: string | null; at: number }> = [];
  for (const r of rows) {
    const key = batchKey(r), at = Date.parse(r.created_at ?? r.at ?? ''), last = out.at(-1);
    const sub = auditLimit(r)?.scope?.user_id ?? '';
    if (key && last && last.key === key && Number.isFinite(at) && Math.abs(last.at - at) <= gapMs) {
      const b = (last.row.batch ??= { count: 1, subs: [auditLimit(last.row)?.scope?.user_id ?? ''], oldestAt: last.row.created_at ?? last.row.at ?? null, changed: auditKind(last.row) === 'changed' ? 1 : 0 });
      b.count++; b.subs.push(sub); b.oldestAt = r.created_at ?? r.at ?? b.oldestAt; last.at = at; if (auditKind(r) === 'changed') b.changed++;
      continue;
    }
    out.push({ row: { ...r }, key, at });
  }
  return out.map((x) => x.row);
}
/** Pages read for a grouped head, at most: 300 entries, more than one bulk change of 200 people. */
const HEAD_GROUP_PAGES = 3;

export const quotaRoutes: Route[] = [
  route('GET', '/quotas', async (req) => {
    // The sweep may delete caps, so the list is read after it; the meter check (a 7-day Logs query, ~9 s cold in the
    // scale test) doesn't depend on either and runs alongside instead of after.
    const sweep = (await import('./offboarding.js')).maybeSweepRemovedCaps(req).catch(() => undefined);
    const { aws, s } = getCtx(); const cfg = await loadConfig(aws, s);
    const settings = await getConsoleSettings();
    const base = { writable: onboardingWrites() && req.access?.role === 'admin', defaultMonthlyCapUsd: settings.defaultMonthlyCapUsd, settingsUpdatedAt: settings.updatedAt, settingsUpdatedBy: settings.updatedBy, settingsVersion: settings.updatedAt ?? 'deploy', enabled: cfg.admin.enabled, groupLimitMode: cfg.admin.groupLimitMode, blockedMessage: cfg.admin.blockedMessage ?? null, failClosed: cfg.enforcement.fail_closed_on_error, retention: cfg.admin.retention, keyIds: { read: cfg.admin.readKeyIds, write: cfg.admin.writeKeyIds }, adminGroups: cfg.admin.adminGroups, pricing: cfg.pricing };
    if (!cfg.admin.enabled) return ok({ ...base, available: false, reason: 'disabled', message: 'Spend caps require the gateway admin: block.', hint: 'Enable the admin: block in gateway.yaml and redeploy the gateway.' });
    try {
      const [{ limits, truncated }, meter] = await Promise.all([sweep.then(() => allLimitsMeta()), meterNotes()]);
      return ok({ ...base, available: true, meter, truncated, limits: limits.map((l) => ({ ...l, amountUsd: cents(l.amount) })), summary: { organization: limits.filter((l) => l.scope.type === 'organization').length, groups: limits.filter((l) => l.scope.type === 'rbac_group').length, users: limits.filter((l) => l.scope.type === 'user').length } });
    } catch (e) { return ok({ ...base, ...unavailable(e, cfg.admin.enabled) }); }
  }),
  route('GET', '/quotas/effective', async (req) => {
    const user = q1(req.query, 'user');
    if (user) return ok(await effectiveSpend(q1(req.query, 'period'), user, q1(req.query, 'q')));
    const { aws, s } = getCtx(); const cfg = await loadConfig(aws, s);
    const o = parseSpendQuery(req.query);
    if (!cfg.admin.enabled) return ok({ available: false, reason: 'disabled', message: 'Spend caps not enforced (admin: block disabled).', hint: 'Enable the admin: block in gateway.yaml and redeploy the gateway.', rows: [] });
    try {
      const [walk, meter] = await Promise.all([spendRoster(o.period), meterNotes()]);
      return ok({ available: true, period: o.period, ...spendPage(walk, o), meter });
    } catch (e) { return ok({ ...unavailable(e, true), rows: [] }); }
  }),
  route('GET', '/quotas/export', async (req): Promise<Res> => {
    const { aws, s } = getCtx(); const cfg = await loadConfig(aws, s);
    const o = parseSpendQuery(req.query);
    if (!cfg.admin.enabled) return { status: 409, body: { error: 'disabled', message: 'Spend caps not enforced (admin: block disabled).' } };
    try {
      const walk = await spendRoster(o.period);
      const rows = matchingRows(walk.rows, o);
      return ok({ filename: exportFilename(o.period, o.filter), rows: rows.length, truncated: walk.truncated, period: o.period, filter: o.filter, q: o.q ?? null, csv: spendCsv(rows, o.period) });
    } catch (e) { const u = unavailable(e, true); return { status: 502, body: { error: u.reason, message: u.message, hint: u.hint } }; }
  }),
  route('GET', '/quotas/audit', async (req) => {
    const { aws, s } = getCtx(); const cfg = await loadConfig(aws, s);
    if (!cfg.admin.enabled) return ok({ available: false, reason: 'disabled', message: 'Spend caps require the gateway admin: block.', rows: [] });
    try {
      // ?head=1: just the newest few (Spend limits' Recent changes). One request, not a walk of the whole history
      // (49 pages, ~10 s cold at 4,869 changes in the scale test); the total is only known from the walk, so null
      // unless it's already cached.
      if (q1(req.query, 'head') === '1') {
        const limit = Math.min(25, Math.max(1, Math.floor(Number(q1(req.query, 'limit') ?? 6)) || 6));
        const v = await capsVersion();
        // ?group=1: `limit` lines, a bulk change being one (groupAudit). Reads pages until
        // the last line shown is complete (one line more than asked) or HEAD_GROUP_PAGES, so a 200-person change counts whole.
        if (q1(req.query, 'group') === '1') {
          const grouped = await cached(`admin:audit:headgroup:${v}:${limit}`, TTL.medium, async () => {
            const got: AuditRow[] = []; let after: string | undefined; let more = false;
            for (let n = 0; n < HEAD_GROUP_PAGES; n++) {
              const r = await adminGet<List<AuditRow>>(aws, s, '/v1/organizations/spend_limits/audit', { limit: '100', after_id: after });
              got.push(...r.data);
              const last = r.last_id ?? r.data.at(-1)?.id;
              more = !!r.has_more && !!r.data.length && last != null;
              if (!more || groupAudit(got).length > limit) break;
              after = String(last);
            }
            return { rows: groupAudit(got), more };
          });
          const walk = await peek<AuditWalk>(`admin:audit:all:${v}`)?.catch(() => undefined);
          const entries = grouped.rows.reduce((n, r) => n + (r.batch?.count ?? 1), 0);
          const total = walk && !walk.truncated ? walk.rows.length : grouped.more ? null : entries;
          return ok({ available: true, rows: grouped.rows.slice(0, limit).map((x) => ({ ...x, kind: auditKind(x) })), hasMore: grouped.more || grouped.rows.length > limit, limit, total, all: total });
        }
        const r = await cached(`admin:audit:head:${v}:${limit}`, TTL.medium, () => adminGet<List<AuditRow>>(aws, s, '/v1/organizations/spend_limits/audit', { limit: String(limit) }));
        const walk = await peek<AuditWalk>(`admin:audit:all:${v}`)?.catch(() => undefined);
        const total = walk && !walk.truncated ? walk.rows.length : r.has_more ? null : r.data.length;
        return ok({ available: true, rows: r.data.map((x) => ({ ...x, kind: auditKind(x) })), hasMore: !!r.has_more, limit, total, all: total });
      }
      const walk = await auditAll();
      const limit = Math.min(100, Math.max(1, Math.floor(Number(q1(req.query, 'limit') ?? 25)) || 25));
      const action = (AUDIT_ACTIONS as readonly string[]).includes(q1(req.query, 'action') ?? '') ? q1(req.query, 'action')! : 'all';
      const period = (PERIODS as string[]).includes(q1(req.query, 'period') ?? '') ? q1(req.query, 'period')! : null;
      const who = await resolveWho(q1(req.query, 'who') ?? '', walk.rows);
      const emails = new Map<string, string | null>();
      if (who?.type === 'text') { const eff = await effectiveAll('monthly').catch(() => null); for (const r of eff?.rows ?? []) emails.set(r.userId, r.email); }
      const base = walk.rows.filter((r) => (!period || auditLimit(r)?.period === period) && matchesWho(r, who, (sub) => emails.get(sub) ?? null));
      const counts = { all: base.length, set: 0, changed: 0, removed: 0 };
      for (const r of base) counts[auditKind(r)]++;
      const matching = action === 'all' ? base : base.filter((r) => auditKind(r) === action);
      const pageCount = Math.max(1, Math.ceil(matching.length / limit));
      // ?entry=<id> without ?page: the page that holds that entry (a notification's "View change").
      const entry = q1(req.query, 'entry');
      const at = entry ? matching.findIndex((r) => String(r.id) === entry) : -1;
      // ?after=<id> (older clients): the page that starts after that entry.
      const after = q1(req.query, 'after');
      const afterAt = after ? walk.rows.findIndex((r) => String(r.id) === after) : -1;
      const asked = q1(req.query, 'page');
      const page = Math.min(pageCount, asked ? Math.max(1, Math.floor(Number(asked)) || 1) : at >= 0 ? Math.floor(at / limit) + 1 : 1);
      const rows = (afterAt >= 0 && !asked ? matching.slice(matching.indexOf(walk.rows[afterAt]) + 1, matching.indexOf(walk.rows[afterAt]) + 1 + limit) : matching.slice((page - 1) * limit, page * limit)).map((r) => ({ ...r, kind: auditKind(r) }));
      return ok({ available: true, rows, hasMore: page < pageCount, page, limit, pageCount, total: matching.length, all: walk.rows.length, counts, action, period, who, entryPage: at >= 0 ? Math.floor(at / limit) + 1 : null, truncated: walk.truncated, walkedAt: walk.walkedAt });
    } catch (e) { return ok({ ...unavailable(e, true), rows: [] }); }
  }),
];
