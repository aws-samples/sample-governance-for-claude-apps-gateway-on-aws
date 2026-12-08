// The repository the quota workflow talks to. Two implementations: PostgreSQL
// through a SqlExecutor (repo-pg.ts: the RDS Data API in the Lambda, a direct connection in tests and local dev) and
// memory (repo-memory.ts: tests, and the dev server without a database). Routes and the engine never import either
// directly; they ask for `quotaRepo()` (store.ts). Business rules both implementations enforce the same way: one open
// request per person, the per-period filing limit, a decision only on a pending request, a cancel only by its owner,
// a marker only once.
import type {
  ApprovalRules, Budget, BudgetMeasure, Decision, DigestText, NewBudget, NewDecision, NewNotification, NewRequest, NewRevert, Notification, Page,
  Principal, QuotaRequest, RequestStatus, ScheduledRevert, WarningSettings,
} from './types.js';

export interface QueueFilter { status?: RequestStatus[]; team?: string; sub?: string; q?: string; page: number; limit: number }

export interface Repository {
  principals: {
    upsertMany(p: Principal[]): Promise<void>;
    get(sub: string): Promise<Principal | null>;
    /** These people, in one read (the queue's page of 50 was 50 reads). Unknown subs are left out. */
    getMany(subs: string[]): Promise<Principal[]>;
    /** Everyone known, for budget measures (members of a team, or all). */
    list(): Promise<Principal[]>;
  };
  requests: {
    /** Throws QuotaError open_request / too_many (limit = maxRequestsPerPeriod counted over every status but cancelled). */
    create(r: NewRequest, maxPerPeriod: number): Promise<QuotaRequest>;
    get(id: string): Promise<QuotaRequest | null>;
    /** Pending first (oldest at the top), then the rest newest first. */
    listQueue(f: QueueFilter): Promise<Page<QuotaRequest>>;
    /** Everyone who has filed a request, once each. */
    requesters(): Promise<string[]>;
    /** The teams of everyone who has filed a request, sorted: the queue's team filter. */
    teams(): Promise<string[]>;
    listBySub(sub: string, limit: number): Promise<QuotaRequest[]>;
    /** How many requests this person made this period in the given statuses (automatic approvals: ['auto_approved']). */
    countThisPeriod(sub: string, periodKey: string, statuses: RequestStatus[]): Promise<number>;
    /** Stores the decision and moves the request out of pending in one transaction. Throws QuotaError decided. */
    decide(id: string, d: NewDecision, status: Extract<RequestStatus, 'approved' | 'auto_approved' | 'denied'>): Promise<{ request: QuotaRequest; decision: Decision }>;
    decisionsFor(ids: string[]): Promise<Decision[]>;
    /** Only the owner, only while pending. Throws QuotaError not_owner / decided. */
    cancel(id: string, sub: string): Promise<QuotaRequest>;
    /** Pending requests whose period has ended: marked expired. Returns how many. */
    expireBefore(now: string): Promise<number>;
  };
  reverts: {
    schedule(r: NewRevert): Promise<ScheduledRevert>;
    due(now: string): Promise<ScheduledRevert[]>;
    pendingFor(sub: string): Promise<ScheduledRevert | null>;
    finish(id: string, status: Extract<ScheduledRevert['status'], 'done' | 'skipped' | 'failed'>, note?: string): Promise<void>;
  };
  rules: {
    current(): Promise<ApprovalRules>;
    /** A new version; `version` is the one the caller read (409-style QuotaError changed when it moved). */
    save(r: Omit<ApprovalRules, 'version' | 'updatedBy' | 'updatedAt'>, expectedVersion: number, actor: string): Promise<ApprovalRules>;
  };
  warnings: {
    /** The newest saved version, or DEFAULT_WARNINGS (version 0) when nothing was saved. */
    current(): Promise<WarningSettings>;
    /** A new version; `expectedVersion` is the one the caller read (QuotaError changed when it moved). */
    save(userThresholds: number[], expectedVersion: number, actor: string): Promise<WarningSettings>;
  };
  budgets: {
    list(): Promise<Array<Budget & { measure: BudgetMeasure | null }>>;
    get(id: string): Promise<(Budget & { measure: BudgetMeasure | null }) | null>;
    create(b: NewBudget): Promise<Budget>;
    update(id: string, patch: Partial<Omit<NewBudget, 'tenantId' | 'createdBy'>>, actor: string): Promise<Budget>;
    remove(id: string): Promise<void>;
    writeMeasure(m: BudgetMeasure): Promise<void>;
  };
  notifications: {
    add(n: NewNotification[]): Promise<void>;
    /**
     * A digest: while the recipient has an unread notice with this key, the event is counted
     * into it (count + 1, the text from `text(count)`, moved to the top); otherwise a new notice with count 1. One
     * unread digest per recipient and key, even when two instances add at once.
     */
    coalesce(n: NewNotification, key: string, text: DigestText): Promise<void>;
    /** Newest first. `offset` skips that many (Show more); `total` counts every live notice. */
    inbox(recipient: string, opts: { unreadOnly: boolean; limit: number; offset?: number }): Promise<{ rows: Notification[]; unread: number; total: number }>;
    /** `seen` (id → the count the reader was shown): a digest that has gathered more since stays unread. */
    markRead(ids: string[], recipient: string, seen?: Record<string, number>): Promise<number>;
    /** Every unread notice of this recipient. Returns how many. */
    markAllRead(recipient: string): Promise<number>;
    /** Expired notifications are deleted. Returns how many. */
    purge(now: string): Promise<number>;
  };
  markers: {
    /** True the first time for (kind, subject, periodKey, threshold); false ever after. */
    tryMark(kind: string, subject: string, periodKey: string, threshold: number): Promise<boolean>;
  };
}
