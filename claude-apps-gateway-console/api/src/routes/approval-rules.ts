// Settings for automatic approval (design F10): when a spend cap request is approved without
// an admin. Reads for admins and viewers. The change is admin only (the router refuses other writes) and, like every
// cap write, served only with people management on, because an automatic approval writes the cap. Versioned: a save
// names the version it read, and a save in between makes it a 409. Every save is a new version, so each automatic
// approval records which rules approved it (decided_by rule:<version>).
//
//   GET /settings/approval-rules   the rules in USD, version, who saved, canChange, limits
//   PUT /settings/approval-rules   { enabled, maxCapUsd, maxIncreaseUsd, maxIncreasePct, maxAutoPerPersonPerPeriod,
//                                    excludedTeams, maxRequestsPerPeriod, requireBudgetHeadroom?, version }
import { bad, ok, onboardingWrites, route, type Req, type Route } from '../core/http.js';
import { quotaEnabled, quotaRepo } from '../core/quota/store.js';
import { QuotaError, type ApprovalRules } from '../core/quota/types.js';
import { MAX_CAP_USD, toCents } from './caps.js';

export const RULE_LIMITS = { maxCapUsd: MAX_CAP_USD, maxIncreasePct: 1000, maxAutoPerPersonPerPeriod: 10, maxRequestsPerPeriod: 20, maxExcludedTeams: 50 } as const;
const GROUP_NAME = /^[\p{L}\p{M}\p{S}\p{N}\p{P}]{1,128}$/u;
const off = () => ({ status: 404, body: { error: 'not_found', message: 'Spend cap requests are not enabled on this Admin Center.' } });
const actor = (req: Req) => req.access?.email ?? String(req.claims.email ?? 'unknown');
const usd = (cents: number | null) => (cents === null ? null : cents / 100);
const view = (r: ApprovalRules) => ({
  enabled: r.enabled, maxCapUsd: usd(r.maxCapCents), maxIncreaseUsd: usd(r.maxIncreaseCents), maxIncreasePct: r.maxIncreasePct,
  maxAutoPerPersonPerPeriod: r.maxAutoPerPersonPerPeriod, excludedTeams: r.excludedTeams, requireBudgetHeadroom: r.requireBudgetHeadroom,
  maxRequestsPerPeriod: r.maxRequestsPerPeriod, version: r.version, updatedBy: r.updatedBy, updatedAt: r.updatedAt,
  canChange: onboardingWrites(), limits: RULE_LIMITS,
});
/** For logs: the rules without the bookkeeping. */
const plain = (r: ApprovalRules) => { const { tenantId: _t, version: _v, updatedBy: _b, updatedAt: _a, ...rest } = r; void _t; void _v; void _b; void _a; return rest; };

type Parsed = { ok: true; rules: Omit<ApprovalRules, 'version' | 'updatedBy' | 'updatedAt'>; version: number } | { ok: false; message: string };
const int = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi;
/** Checks a PUT body against the current rules (requireBudgetHeadroom may be left out: it keeps its value). */
export function parseRules(body: unknown, cur: ApprovalRules): Parsed {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof b.enabled !== 'boolean') return { ok: false, message: 'enabled must be true or false.' };
  const money = (k: 'maxCapUsd' | 'maxIncreaseUsd', label: string): { ok: true; cents: number | null } | { ok: false; message: string } => {
    if (!(k in b) || b[k] === null) return { ok: true, cents: null };
    const c = toCents(b[k]);
    if (!c.ok) return { ok: false, message: `${label}: ${c.message}` };
    if (c.cents === '0') return { ok: false, message: `${label} must be more than $0, or empty for no limit.` };
    return { ok: true, cents: Number(c.cents) };
  };
  const cap = money('maxCapUsd', 'The new cap limit'); if (!cap.ok) return cap;
  const inc = money('maxIncreaseUsd', 'The increase limit'); if (!inc.ok) return inc;
  const pct = b.maxIncreasePct ?? null;
  if (pct !== null && !int(pct, 1, RULE_LIMITS.maxIncreasePct)) return { ok: false, message: `The increase limit in percent is a whole number from 1 to ${RULE_LIMITS.maxIncreasePct}, or empty for no limit.` };
  if (b.enabled && cap.cents === null && inc.cents === null && pct === null) return { ok: false, message: 'Set at least one limit (the new cap, or the increase in dollars or percent), or every request would be approved automatically.' };
  if (!int(b.maxAutoPerPersonPerPeriod, 1, RULE_LIMITS.maxAutoPerPersonPerPeriod)) return { ok: false, message: `Automatic approvals per person a month is a whole number from 1 to ${RULE_LIMITS.maxAutoPerPersonPerPeriod}.` };
  if (!int(b.maxRequestsPerPeriod, 1, RULE_LIMITS.maxRequestsPerPeriod)) return { ok: false, message: `Requests per person a month is a whole number from 1 to ${RULE_LIMITS.maxRequestsPerPeriod}.` };
  if (!Array.isArray(b.excludedTeams) || b.excludedTeams.length > RULE_LIMITS.maxExcludedTeams || !b.excludedTeams.every((t) => typeof t === 'string' && GROUP_NAME.test(t))) {
    return { ok: false, message: `excludedTeams is a list of up to ${RULE_LIMITS.maxExcludedTeams} group names.` };
  }
  if ('requireBudgetHeadroom' in b && typeof b.requireBudgetHeadroom !== 'boolean') return { ok: false, message: 'requireBudgetHeadroom must be true or false.' };
  if (!int(b.version, 0, Number.MAX_SAFE_INTEGER)) return { ok: false, message: 'Send the version you read (GET /settings/approval-rules).' };
  return { ok: true, version: b.version as number, rules: {
    tenantId: cur.tenantId, enabled: b.enabled, maxCapCents: cap.cents, maxIncreaseCents: inc.cents, maxIncreasePct: pct as number | null,
    maxAutoPerPersonPerPeriod: b.maxAutoPerPersonPerPeriod as number, excludedTeams: [...new Set(b.excludedTeams as string[])],
    requireBudgetHeadroom: typeof b.requireBudgetHeadroom === 'boolean' ? b.requireBudgetHeadroom : cur.requireBudgetHeadroom,
    maxRequestsPerPeriod: b.maxRequestsPerPeriod as number,
  } };
}

export const approvalRulesReadRoutes: Route[] = [
  route('GET', '/settings/approval-rules', async () => {
    if (!quotaEnabled()) return off();
    return ok(view(await quotaRepo().rules.current()));
  }),
];
export const approvalRulesWriteRoutes: Route[] = [
  route('PUT', '/settings/approval-rules', async (req) => {
    if (!quotaEnabled()) return off();
    const repo = quotaRepo();
    const before = await repo.rules.current();
    const p = parseRules(req.body, before);
    if (!p.ok) return bad(p.message);
    try {
      const saved = await repo.rules.save(p.rules, p.version, actor(req));
      console.log(JSON.stringify({ evt: 'console.quota.rules.saved', at: saved.updatedAt, actor: actor(req), version: saved.version, from: plain(before), to: plain(saved) }));
      return ok(view(saved));
    } catch (e) {
      if (e instanceof QuotaError && e.code === 'changed') return { status: 409, body: { error: 'changed', message: e.message, current: view(await repo.rules.current()) } };
      throw e;
    }
  }),
];
