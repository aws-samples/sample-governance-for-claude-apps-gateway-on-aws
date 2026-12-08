// Quota management: the domain. Requests for a
// higher spend cap, the decisions on them, the reverts a "this period" approval schedules, approval rules, budgets and
// their measures, notifications and the "already sent" markers. Amounts are integer USD cents (the gateway's unit);
// times are ISO strings in UTC. Every record carries a tenant id (one tenant, `default`, today) so a second tenant or a
// second gateway is a key, not a rewrite. Shared with the web app's types through shared/quota.ts.
import type { Period } from '../../shared/caps.js';

export const DEFAULT_TENANT = 'default';

export type PrincipalStatus = 'active' | 'suspended' | 'removed';
/** Someone who can request or be budgeted: the directory's view of a person, kept by the refresher. */
export interface Principal {
  tenantId: string;
  sub: string;                 // OIDC sub = the gateway's user_id
  email: string | null;
  name: string | null;
  username: string | null;
  teams: string[];             // Cognito groups today
  status: PrincipalStatus;
  seenAt: string;
}

export type RequestStatus = 'pending' | 'approved' | 'auto_approved' | 'denied' | 'cancelled' | 'expired';
export type CapSourceType = 'user' | 'rbac_group' | 'organization' | 'none';

/** What the rules said when the request was filed, stored on it so the admin sees why it waited. */
export interface RuleOutcome { autoApprove: boolean; reasons: string[]; rulesVersion: number | null }

export interface QuotaRequest {
  id: string;
  tenantId: string;
  sub: string;
  period: Period;
  periodKey: string;
  currentCapCents: number | null;      // the binding cap when filed (null = none)
  currentSource: CapSourceType;
  currentSpendCents: number;
  requestedCapCents: number;
  wantsTemporary: boolean;
  justification: string;
  status: RequestStatus;
  ruleOutcome: RuleOutcome | null;
  idempotencyKey: string | null;
  createdAt: string;
  decidedAt: string | null;
}
export type NewRequest = Omit<QuotaRequest, 'id' | 'status' | 'createdAt' | 'decidedAt'>;

export type ApprovalType = 'this_period' | 'standing' | 'exempt';
export interface Decision {
  id: string;
  requestId: string;
  decidedBy: string;                   // an admin's email, or `rule:<version>`
  outcome: 'approved' | 'denied';
  approvalType: ApprovalType | null;
  capCents: number | null;             // what was written (null with approvalType exempt)
  note: string | null;
  overBudget: boolean;                 // approved although the budget had stopped approvals: a recorded override
  gatewayAuditId: string | null;
  createdAt: string;
}
/** The request id is the `decide` argument, not part of the decision body. */
export type NewDecision = Omit<Decision, 'id' | 'createdAt' | 'requestId'>;

export type RevertStatus = 'pending' | 'done' | 'skipped' | 'failed';
export interface ScheduledRevert {
  id: string;
  requestId: string;
  sub: string;
  period: Period;
  revertAt: string;                    // the next period start
  setCapCents: number | null;          // what the approval wrote (null = exempt)
  restoreCapCents: number | null;      // the person's own cap before, when restoreRemove is false
  restoreRemove: boolean;              // they had no cap of their own: remove it again
  status: RevertStatus;
  note: string | null;
  processedAt: string | null;
}
export type NewRevert = Omit<ScheduledRevert, 'id' | 'status' | 'note' | 'processedAt'>;

export interface ApprovalRules {
  tenantId: string;
  version: number;                     // 0 = the defaults, nothing saved yet
  enabled: boolean;
  maxCapCents: number | null;          // auto-approve only when the new cap is at most this
  maxIncreaseCents: number | null;     // and the increase at most this …
  maxIncreasePct: number | null;       // … and at most this share of the current cap (the lower wins)
  maxAutoPerPersonPerPeriod: number;
  excludedTeams: string[];
  requireBudgetHeadroom: boolean;
  maxRequestsPerPeriod: number;        // filing limit, automatic or not
  updatedBy: string | null;
  updatedAt: string | null;
}
export const DEFAULT_RULES: ApprovalRules = {
  tenantId: DEFAULT_TENANT, version: 0, enabled: false, maxCapCents: null, maxIncreaseCents: null, maxIncreasePct: null,
  maxAutoPerPersonPerPeriod: 1, excludedTeams: [], requireBudgetHeadroom: true, maxRequestsPerPeriod: 3, updatedBy: null, updatedAt: null,
};

/**
 * The warnings a person gets as their spend nears their own cap (design F13): shares of the cap in percent, ascending.
 * Set by the admin on Spend › Requests; versioned like the rules, so a save checks nobody saved in between.
 */
export interface WarningSettings { tenantId: string; version: number; userThresholds: number[]; updatedBy: string | null; updatedAt: string | null }
export const DEFAULT_USER_THRESHOLDS: readonly number[] = [90, 98];
export const DEFAULT_WARNINGS: WarningSettings = { tenantId: DEFAULT_TENANT, version: 0, userThresholds: [...DEFAULT_USER_THRESHOLDS], updatedBy: null, updatedAt: null };
/** At most this many thresholds, each a whole percent from 1 to 100. */
export const MAX_USER_THRESHOLDS = 5;
/** Checks and normalizes thresholds from a request body: whole percents 1..100, no repeats, at most five, ascending. */
export function parseThresholds(x: unknown): { ok: true; value: number[] } | { ok: false; message: string } {
  if (!Array.isArray(x)) return { ok: false, message: 'thresholds must be a list of percentages, for example [90, 98].' };
  if (x.length > MAX_USER_THRESHOLDS) return { ok: false, message: `At most ${MAX_USER_THRESHOLDS} thresholds.` };
  if (!x.every((t) => typeof t === 'number' && Number.isInteger(t) && t >= 1 && t <= 100)) return { ok: false, message: 'Each threshold is a whole percentage from 1 to 100.' };
  const value = [...new Set(x as number[])].sort((a, b) => a - b);
  if (value.length !== x.length) return { ok: false, message: 'Each threshold appears once.' };
  return { ok: true, value };
}
export type BudgetScopeType = 'organization' | 'team';
export type AtFull = 'alert_only' | 'stop_approvals';
export interface Budget {
  id: string;
  tenantId: string;
  name: string;
  scopeType: BudgetScopeType;
  scopeId: string | null;              // the team (group) name; null for the organization
  period: Period;
  amountCents: number;
  thresholds: number[];                // percentages that notify, e.g. [50, 80, 90, 98, 100]
  atFull: AtFull;
  createdBy: string; createdAt: string;
  updatedBy: string | null; updatedAt: string | null;
}
export type NewBudget = Omit<Budget, 'id' | 'createdAt' | 'updatedBy' | 'updatedAt'>;

/** The latest measure of a budget, recomputed by the refresher. */
export interface BudgetMeasure {
  budgetId: string;
  periodKey: string;
  consumedCents: number;
  allocatedCents: number | null;       // null when any member is uncapped
  members: number;
  uncapped: number;
  highestThresholdCrossed: number;     // 0 when none
  asOf: string;
}

export type NotificationKind = 'request.created' | 'request.decided' | 'request.auto_approved' | 'request.cancelled' | 'revert.done' | 'revert.skipped'
  | 'revert.failed' | 'threshold.user' | 'threshold.budget' | 'engine.failed' | 'db.settings';
export type Severity = 'info' | 'warn' | 'bad';
/** The admin seat's inbox is addressed as `role:admin`; a person's as their sub. */
export const ADMIN_INBOX = 'role:admin';
export interface Notification {
  id: string;
  tenantId: string;
  recipient: string;
  kind: NotificationKind;
  severity: Severity;
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
  readAt: string | null;
  expiresAt: string;
  /** How many events this notice stands for: 1, or more for a digest ("12 new spend cap
   *  requests") that gathers same-kind events while it is unread. */
  count: number;
}
export type NewNotification = Omit<Notification, 'id' | 'createdAt' | 'readAt' | 'count'>;
/** What a digest says for `count` events so far (the latest event's details are in the closure). */
export type DigestText = (count: number) => Pick<Notification, 'title' | 'body' | 'link'>;

export interface Page<T> { rows: T[]; total: number; page: number; limit: number }

/** Thrown by the repository on the business rules it enforces itself, so two instances can't disagree. */
export class QuotaError extends Error {
  constructor(public code: 'open_request' | 'too_many' | 'decided' | 'not_found' | 'not_owner' | 'changed', message: string) { super(message); }
}
