// The approval rules engine: a pure function from a request, the person and
// the rules to "approve automatically" or "queue for an admin", with the reasons either way. Stored on the request so
// the queue can say why something waited. Exempt is never automatic. The budget input arrives with phase 3; until
// then callers pass null and rule 6 doesn't apply.
import type { ApprovalRules, RuleOutcome } from './types.js';

export interface RuleInput {
  requestedCapCents: number;
  currentCapCents: number;             // the binding cap now (a request needs one; filing refuses "no cap")
  teams: string[];
  autoApprovalsThisPeriod: number;
  /** The budget the person falls under (team first, else organization), as measured, or null when none applies. */
  budget: { name: string; consumedPct: number; allocatedCents: number | null; amountCents: number; atFull: 'alert_only' | 'stop_approvals' } | null;
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function evaluate(input: RuleInput, rules: ApprovalRules): RuleOutcome {
  const reasons: string[] = [];
  const no = (why: string): RuleOutcome => ({ autoApprove: false, reasons: [...reasons, why], rulesVersion: rules.version });
  if (!rules.enabled) return no('automatic approval is off');
  const team = rules.excludedTeams.find((t) => input.teams.includes(t));
  if (team) return no(`team ${team} needs an admin's decision`);
  if (rules.maxCapCents !== null && input.requestedCapCents > rules.maxCapCents) return no(`above the ${money(rules.maxCapCents)} automatic limit`);
  const increase = input.requestedCapCents - input.currentCapCents;
  const byAmount = rules.maxIncreaseCents, byPct = rules.maxIncreasePct === null ? null : Math.floor(input.currentCapCents * rules.maxIncreasePct / 100);
  const allowed = [byAmount, byPct].filter((x): x is number => x !== null);
  if (allowed.length && increase > Math.min(...allowed)) return no(`an increase of ${money(increase)} is more than the ${money(Math.min(...allowed))} rules allow automatically`);
  if (input.autoApprovalsThisPeriod >= rules.maxAutoPerPersonPerPeriod) return no(`already approved automatically ${input.autoApprovalsThisPeriod} time${input.autoApprovalsThisPeriod === 1 ? '' : 's'} this period`);
  if (rules.requireBudgetHeadroom && input.budget) {
    const b = input.budget;
    if (b.consumedPct >= 100 && b.atFull === 'stop_approvals') return no(`budget ${b.name} is spent (${b.consumedPct}%)`);
    if (b.atFull === 'stop_approvals' && b.allocatedCents !== null && b.allocatedCents + increase > b.amountCents) return no(`budget ${b.name} would be over-allocated (${money(b.allocatedCents + increase)} of ${money(b.amountCents)} in caps)`);
    reasons.push(`budget ${b.name} at ${b.consumedPct}%`);
  }
  reasons.push(`within the rules: cap ${money(input.requestedCapCents)}, increase ${money(increase)}`);
  return { autoApprove: true, reasons, rulesVersion: rules.version };
}
