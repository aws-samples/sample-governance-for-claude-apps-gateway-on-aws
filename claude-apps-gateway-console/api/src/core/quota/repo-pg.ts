// PostgreSQL Repository (repo.ts) over a SqlExecutor (sql.ts): the RDS Data API in the Lambda,
// a direct connection in tests. Every statement is parameterized; no SQL is built from values. The business rules live
// in the schema where they can (one open request per person is a partial unique index; a decision is conditional on
// `status = 'pending'`) and in explicit checks where they can't (the per-period filing limit), inside a transaction.
import { randomUUID } from 'node:crypto';
import type { QueueFilter, Repository } from './repo.js';
import { bool, json, jsonb, num, numOrNull, str, T, type SqlExecutor, type SqlValue } from './sql.js';
import {
  DEFAULT_RULES, DEFAULT_TENANT, DEFAULT_WARNINGS, QuotaError, type WarningSettings, type ApprovalRules, type Budget, type BudgetMeasure, type Decision, type Notification, type Page, type Principal,
  type QuotaRequest, type RequestStatus, type ScheduledRevert,
} from './types.js';
import { periodEnd } from '../../shared/periods.js';

type Row = Record<string, unknown>;

/* ---------- row mappers ---------- */
const REQUEST_COLS = `id, tenant_id, sub, period, period_key, current_cap_cents, current_source, current_spend_cents, requested_cap_cents, wants_temporary,
  justification, status, rule_outcome, idempotency_key, ${T('created_at')}, ${T('decided_at')}`;
const toRequest = (r: Row): QuotaRequest => ({
  id: String(r.id), tenantId: String(r.tenant_id), sub: String(r.sub), period: r.period as QuotaRequest['period'], periodKey: String(r.period_key),
  currentCapCents: numOrNull(r.current_cap_cents), currentSource: r.current_source as QuotaRequest['currentSource'], currentSpendCents: num(r.current_spend_cents),
  requestedCapCents: num(r.requested_cap_cents), wantsTemporary: bool(r.wants_temporary), justification: String(r.justification),
  status: r.status as RequestStatus, ruleOutcome: r.rule_outcome == null ? null : jsonb(r.rule_outcome), idempotencyKey: str(r.idempotency_key),
  createdAt: String(r.created_at), decidedAt: str(r.decided_at),
});
const DECISION_COLS = `id, request_id, decided_by, outcome, approval_type, cap_cents, note, over_budget, gateway_audit_id, ${T('created_at')}`;
const toDecision = (r: Row): Decision => ({
  id: String(r.id), requestId: String(r.request_id), decidedBy: String(r.decided_by), outcome: r.outcome as Decision['outcome'],
  approvalType: (str(r.approval_type) as Decision['approvalType']) ?? null, capCents: numOrNull(r.cap_cents), note: str(r.note), overBudget: bool(r.over_budget),
  gatewayAuditId: str(r.gateway_audit_id), createdAt: String(r.created_at),
});
const REVERT_COLS = `id, request_id, sub, period, ${T('revert_at')}, set_cap_cents, restore_cap_cents, restore_remove, status, note, ${T('processed_at')}`;
const toRevert = (r: Row): ScheduledRevert => ({
  id: String(r.id), requestId: String(r.request_id), sub: String(r.sub), period: r.period as ScheduledRevert['period'], revertAt: String(r.revert_at),
  setCapCents: numOrNull(r.set_cap_cents), restoreCapCents: numOrNull(r.restore_cap_cents), restoreRemove: bool(r.restore_remove),
  status: r.status as ScheduledRevert['status'], note: str(r.note), processedAt: str(r.processed_at),
});
const PRINCIPAL_COLS = `tenant_id, sub, email, name, username, teams, status, ${T('seen_at')}`;
const toPrincipal = (r: Row): Principal => ({
  tenantId: String(r.tenant_id), sub: String(r.sub), email: str(r.email), name: str(r.name), username: str(r.username), teams: jsonb<string[]>(r.teams) ?? [],
  status: r.status as Principal['status'], seenAt: String(r.seen_at),
});
const RULE_COLS = `tenant_id, version, enabled, max_cap_cents, max_increase_cents, max_increase_pct, max_auto_per_person_per_period, excluded_teams,
  require_budget_headroom, max_requests_per_period, updated_by, ${T('updated_at')}`;
const toRules = (r: Row): ApprovalRules => ({
  tenantId: String(r.tenant_id), version: num(r.version), enabled: bool(r.enabled), maxCapCents: numOrNull(r.max_cap_cents), maxIncreaseCents: numOrNull(r.max_increase_cents),
  maxIncreasePct: numOrNull(r.max_increase_pct), maxAutoPerPersonPerPeriod: num(r.max_auto_per_person_per_period), excludedTeams: jsonb<string[]>(r.excluded_teams) ?? [],
  requireBudgetHeadroom: bool(r.require_budget_headroom), maxRequestsPerPeriod: num(r.max_requests_per_period), updatedBy: str(r.updated_by), updatedAt: str(r.updated_at),
});
const WARNING_COLS = `tenant_id, version, user_thresholds, updated_by, ${T('updated_at')}`;
const toWarnings = (r: Row): WarningSettings => ({
  tenantId: String(r.tenant_id), version: num(r.version), userThresholds: jsonb<number[]>(r.user_thresholds) ?? [], updatedBy: str(r.updated_by), updatedAt: str(r.updated_at),
});
const BUDGET_COLS = `b.id, b.tenant_id, b.name, b.scope_type, b.scope_id, b.period, b.amount_cents, b.thresholds, b.at_full, b.created_by, ${T('b.created_at')}, b.updated_by, ${T('b.updated_at')}`;
const MEASURE_COLS = `m.period_key as m_period_key, m.consumed_cents as m_consumed, m.allocated_cents as m_allocated, m.members as m_members, m.uncapped as m_uncapped,
  m.highest_threshold_crossed as m_highest, ${T('m.as_of', 'm_as_of')}`;
const toBudget = (r: Row): Budget & { measure: BudgetMeasure | null } => ({
  id: String(r.id), tenantId: String(r.tenant_id), name: String(r.name), scopeType: r.scope_type as Budget['scopeType'], scopeId: str(r.scope_id),
  period: r.period as Budget['period'], amountCents: num(r.amount_cents), thresholds: jsonb<number[]>(r.thresholds) ?? [], atFull: r.at_full as Budget['atFull'],
  createdBy: String(r.created_by), createdAt: String(r.created_at), updatedBy: str(r.updated_by), updatedAt: str(r.updated_at),
  measure: r.m_period_key == null ? null : {
    budgetId: String(r.id), periodKey: String(r.m_period_key), consumedCents: num(r.m_consumed), allocatedCents: numOrNull(r.m_allocated), members: num(r.m_members),
    uncapped: num(r.m_uncapped), highestThresholdCrossed: num(r.m_highest), asOf: String(r.m_as_of),
  },
});
const NOTE_COLS = `id, tenant_id, recipient, kind, severity, title, body, link, ${T('created_at')}, ${T('read_at')}, ${T('expires_at')}, count`;
const toNote = (r: Row): Notification => ({
  id: String(r.id), tenantId: String(r.tenant_id), recipient: String(r.recipient), kind: r.kind as Notification['kind'], severity: r.severity as Notification['severity'],
  title: String(r.title), body: String(r.body), link: str(r.link), createdAt: String(r.created_at), readAt: str(r.read_at), expiresAt: String(r.expires_at),
  count: r.count == null ? 1 : num(r.count),
});
/** Rows per batched statement: keeps each Data API call well under its request size limit. */
const BATCH = 100;
const chunks = <X>(xs: X[], n = BATCH): X[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

/** The repository, bound to one executor; `transaction` hands it a transactional one. */
export class PgRepository implements Repository {
  constructor(private db: SqlExecutor) {}
  private tx<R>(fn: (repo: PgRepository) => Promise<R>): Promise<R> { return this.db.transaction((tx) => fn(new PgRepository(tx))); }

  principals: Repository['principals'] = {
    // One statement per 100 people (was one per person).
    upsertMany: async (people) => {
      for (const part of chunks(people)) {
        await this.db.query(
          `insert into principals (tenant_id, sub, email, name, username, teams, status, seen_at)
           select x.tenant_id, x.sub, x.email, x.name, x.username, coalesce(x.teams, '[]'::jsonb), x.status, x.seen_at::timestamptz
           from jsonb_to_recordset(:rows::jsonb) as x(tenant_id text, sub text, email text, name text, username text, teams jsonb, status text, seen_at text)
           on conflict (sub) do update set email = excluded.email, name = excluded.name, username = excluded.username, teams = excluded.teams, status = excluded.status, seen_at = excluded.seen_at`,
          { rows: json(part.map((p) => ({ tenant_id: p.tenantId, sub: p.sub, email: p.email, name: p.name, username: p.username, teams: p.teams, status: p.status, seen_at: p.seenAt }))) });
      }
    },
    get: async (sub) => (await this.db.query<Row>(`select ${PRINCIPAL_COLS} from principals where sub = :sub`, { sub })).map(toPrincipal)[0] ?? null,
    getMany: async (subs) => {
      const out: Principal[] = [];
      for (const part of chunks([...new Set(subs)])) {
        out.push(...(await this.db.query<Row>(`select ${PRINCIPAL_COLS} from principals where sub = any(select jsonb_array_elements_text(:subs::jsonb))`, { subs: json(part) })).map(toPrincipal));
      }
      return out;
    },
    list: async () => (await this.db.query<Row>(`select ${PRINCIPAL_COLS} from principals order by sub`)).map(toPrincipal),
  };

  requests: Repository['requests'] = {
    create: (r, maxPerPeriod) => this.tx(async (repo) => {
      const db = repo.db;
      if (r.idempotencyKey) {
        const same = await db.query<Row>(`select ${REQUEST_COLS} from requests where sub = :sub and idempotency_key = :key`, { sub: r.sub, key: r.idempotencyKey });
        if (same[0]) return toRequest(same[0]);
      }
      const open = await db.query<Row>(`select 1 as x from requests where sub = :sub and status = 'pending' for update`, { sub: r.sub });
      if (open.length) throw new QuotaError('open_request', 'You already have a request waiting for a decision.');
      const n = num((await db.query<Row>(`select count(*) as n from requests where sub = :sub and period_key = :pk and status <> 'cancelled'`, { sub: r.sub, pk: r.periodKey }))[0]?.n);
      if (n >= maxPerPeriod) throw new QuotaError('too_many', `You've made ${n} requests this period, the most allowed.`);
      const id = randomUUID();
      const rows = await db.query<Row>(
        `insert into requests (id, tenant_id, sub, period, period_key, current_cap_cents, current_source, current_spend_cents, requested_cap_cents, wants_temporary, justification, status, rule_outcome, idempotency_key)
         values (:id::uuid, :tenant_id, :sub, :period, :period_key, :current_cap_cents, :current_source, :current_spend_cents, :requested_cap_cents, :wants_temporary, :justification, 'pending', :rule_outcome::jsonb, :idempotency_key)
         returning ${REQUEST_COLS}`,
        { id, tenant_id: r.tenantId, sub: r.sub, period: r.period, period_key: r.periodKey, current_cap_cents: r.currentCapCents, current_source: r.currentSource,
          current_spend_cents: r.currentSpendCents, requested_cap_cents: r.requestedCapCents, wants_temporary: r.wantsTemporary, justification: r.justification,
          rule_outcome: r.ruleOutcome === null ? null : json(r.ruleOutcome), idempotency_key: r.idempotencyKey });
      return toRequest(rows[0]);
    }),
    get: async (id) => (await this.db.query<Row>(`select ${REQUEST_COLS} from requests where id = :id::uuid`, { id })).map(toRequest)[0] ?? null,
    listQueue: async (f) => {
      const { where, params } = queueWhere(f);
      const total = num((await this.db.query<Row>(`select count(*) as n from requests r ${where}`, params))[0]?.n);
      // Only `requests r` is in the FROM clause (principals appear in EXISTS subqueries), so the columns need no prefix.
      const rows = await this.db.query<Row>(
        `select ${REQUEST_COLS}
         from requests r ${where}
         order by case when r.status = 'pending' then 0 else 1 end, case when r.status = 'pending' then r.created_at end asc, r.created_at desc
         limit :limit offset :offset`,
        { ...params, limit: f.limit, offset: (f.page - 1) * f.limit });
      return { rows: rows.map(toRequest), total, page: f.page, limit: f.limit } satisfies Page<QuotaRequest>;
    },
    requesters: async () => (await this.db.query<Row>(`select distinct sub from requests order by sub`)).map((r) => String(r.sub)),
    teams: async () => (await this.db.query<Row>(
      `select distinct t from principals p, jsonb_array_elements_text(p.teams) as t where exists (select 1 from requests r where r.sub = p.sub) order by t`)).map((r) => String(r.t)),
    listBySub: async (sub, limit) => (await this.db.query<Row>(`select ${REQUEST_COLS} from requests where sub = :sub order by created_at desc limit :limit`, { sub, limit })).map(toRequest),
    countThisPeriod: async (sub, periodKey, statuses) =>
      num((await this.db.query<Row>(`select count(*) as n from requests where sub = :sub and period_key = :pk and status = any(select jsonb_array_elements_text(:statuses::jsonb))`,
        { sub, pk: periodKey, statuses: json(statuses) }))[0]?.n),
    decide: (id, d, status) => this.tx(async (repo) => {
      const db = repo.db;
      const upd = await db.query<Row>(
        `update requests set status = :status, decided_at = now() where id = :id::uuid and status = 'pending' returning ${REQUEST_COLS}`, { id, status });
      if (!upd[0]) {
        const cur = await db.query<Row>(`select status from requests where id = :id::uuid`, { id });
        if (!cur[0]) throw new QuotaError('not_found', 'No such request.');
        throw new QuotaError('decided', `This request was already ${String(cur[0].status).replace('_', '-')}.`);
      }
      const did = randomUUID();
      const dec = await db.query<Row>(
        `insert into decisions (id, request_id, decided_by, outcome, approval_type, cap_cents, note, over_budget, gateway_audit_id)
         values (:id::uuid, :request_id::uuid, :decided_by, :outcome, :approval_type, :cap_cents, :note, :over_budget, :gateway_audit_id) returning ${DECISION_COLS}`,
        { id: did, request_id: id, decided_by: d.decidedBy, outcome: d.outcome, approval_type: d.approvalType, cap_cents: d.capCents, note: d.note, over_budget: d.overBudget, gateway_audit_id: d.gatewayAuditId });
      return { request: toRequest(upd[0]), decision: toDecision(dec[0]) };
    }),
    decisionsFor: async (ids) => (ids.length ? (await this.db.query<Row>(
      `select ${DECISION_COLS} from decisions where request_id = any(select (jsonb_array_elements_text(:ids::jsonb))::uuid) order by created_at`, { ids: json(ids) })).map(toDecision) : []),
    cancel: (id, sub) => this.tx(async (repo) => {
      const db = repo.db;
      const cur = await db.query<Row>(`select sub, status from requests where id = :id::uuid for update`, { id });
      if (!cur[0]) throw new QuotaError('not_found', 'No such request.');
      if (String(cur[0].sub) !== sub) throw new QuotaError('not_owner', 'Not your request.');
      if (cur[0].status !== 'pending') throw new QuotaError('decided', `This request was already ${String(cur[0].status).replace('_', '-')}.`);
      const rows = await db.query<Row>(`update requests set status = 'cancelled', decided_at = now() where id = :id::uuid returning ${REQUEST_COLS}`, { id });
      return toRequest(rows[0]);
    }),
    expireBefore: async (at) => {
      // Period ends aren't stored; the keys are. Compute the candidates' ends here and expire by id.
      const pend = await this.db.query<Row>(`select id, period_key from requests where status = 'pending'`);
      const ids = pend.filter((r) => periodEnd(String(r.period_key)).toISOString() <= at).map((r) => String(r.id));
      if (!ids.length) return 0;
      const rows = await this.db.query<Row>(
        `update requests set status = 'expired', decided_at = :at::timestamptz where status = 'pending' and id = any(select (jsonb_array_elements_text(:ids::jsonb))::uuid) returning id`, { at, ids: json(ids) });
      return rows.length;
    },
  };

  reverts: Repository['reverts'] = {
    schedule: async (r) => {
      const id = randomUUID();
      const rows = await this.db.query<Row>(
        `insert into scheduled_reverts (id, request_id, sub, period, revert_at, set_cap_cents, restore_cap_cents, restore_remove)
         values (:id::uuid, :request_id::uuid, :sub, :period, :revert_at::timestamptz, :set_cap_cents, :restore_cap_cents, :restore_remove) returning ${REVERT_COLS}`,
        { id, request_id: r.requestId, sub: r.sub, period: r.period, revert_at: r.revertAt, set_cap_cents: r.setCapCents, restore_cap_cents: r.restoreCapCents, restore_remove: r.restoreRemove });
      return toRevert(rows[0]);
    },
    due: async (at) => (await this.db.query<Row>(`select ${REVERT_COLS} from scheduled_reverts where status = 'pending' and revert_at <= :at::timestamptz order by revert_at`, { at })).map(toRevert),
    pendingFor: async (sub) => (await this.db.query<Row>(`select ${REVERT_COLS} from scheduled_reverts where sub = :sub and status = 'pending' order by revert_at limit 1`, { sub })).map(toRevert)[0] ?? null,
    finish: async (id, status, note) => {
      await this.db.query(`update scheduled_reverts set status = :status, note = :note, processed_at = now() where id = :id::uuid and status = 'pending'`, { id, status, note: note ?? null });
    },
  };

  rules: Repository['rules'] = {
    current: async () => (await this.db.query<Row>(`select ${RULE_COLS} from approval_rules where tenant_id = :t order by version desc limit 1`, { t: DEFAULT_TENANT })).map(toRules)[0] ?? DEFAULT_RULES,
    save: (r, expectedVersion, actor) => this.tx(async (repo) => {
      const changed = () => new QuotaError('changed', 'The rules changed since you opened them. Nothing was saved.');
      const cur = await repo.rules.current();
      if (cur.version !== expectedVersion) throw changed();
      let rows: Row[];
      try {
        rows = await repo.db.query<Row>(
        `insert into approval_rules (tenant_id, version, enabled, max_cap_cents, max_increase_cents, max_increase_pct, max_auto_per_person_per_period, excluded_teams, require_budget_headroom, max_requests_per_period, updated_by)
         values (:tenant_id, :version, :enabled, :max_cap_cents, :max_increase_cents, :max_increase_pct, :max_auto, :excluded_teams::jsonb, :require_budget_headroom, :max_requests_per_period, :updated_by) returning ${RULE_COLS}`,
        { tenant_id: r.tenantId, version: cur.version + 1, enabled: r.enabled, max_cap_cents: r.maxCapCents, max_increase_cents: r.maxIncreaseCents, max_increase_pct: r.maxIncreasePct,
          max_auto: r.maxAutoPerPersonPerPeriod, excluded_teams: json(r.excludedTeams), require_budget_headroom: r.requireBudgetHeadroom, max_requests_per_period: r.maxRequestsPerPeriod, updated_by: actor });
      } catch (e) {
        // two saves from the same version: the second one's insert hits the primary key
        if (/approval_rules_pkey|duplicate key/i.test((e as Error).message)) throw changed();
        throw e;
      }
      return toRules(rows[0]);
    }),
  };

  warnings: Repository['warnings'] = {
    current: async () => (await this.db.query<Row>(`select ${WARNING_COLS} from warning_settings where tenant_id = :t order by version desc limit 1`, { t: DEFAULT_TENANT })).map(toWarnings)[0] ?? DEFAULT_WARNINGS,
    save: (userThresholds, expectedVersion, actor) => this.tx(async (repo) => {
      const changed = () => new QuotaError('changed', 'The warning thresholds changed since you opened them. Nothing was saved.');
      const cur = await repo.warnings.current();
      if (cur.version !== expectedVersion) throw changed();
      try {
        const rows = await repo.db.query<Row>(
          `insert into warning_settings (tenant_id, version, user_thresholds, updated_by) values (:t, :version, :thresholds::jsonb, :actor) returning ${WARNING_COLS}`,
          { t: DEFAULT_TENANT, version: cur.version + 1, thresholds: json(userThresholds), actor });
        return toWarnings(rows[0]);
      } catch (e) {
        // two saves from the same version: the second one's insert hits the primary key
        if (/warning_settings_pkey|duplicate key/i.test((e as Error).message)) throw changed();
        throw e;
      }
    }),
  };

  budgets: Repository['budgets'] = {
    list: async () => (await this.db.query<Row>(`select ${BUDGET_COLS}, ${MEASURE_COLS} from budgets b left join budget_measures m on m.budget_id = b.id order by b.name`)).map(toBudget),
    get: async (id) => (await this.db.query<Row>(`select ${BUDGET_COLS}, ${MEASURE_COLS} from budgets b left join budget_measures m on m.budget_id = b.id where b.id = :id::uuid`, { id })).map(toBudget)[0] ?? null,
    create: async (b) => {
      const id = randomUUID();
      let rows: Row[];
      try {
        rows = await this.db.query<Row>(
          `insert into budgets (id, tenant_id, name, scope_type, scope_id, period, amount_cents, thresholds, at_full, created_by)
           values (:id::uuid, :tenant_id, :name, :scope_type, :scope_id, :period, :amount_cents, :thresholds::jsonb, :at_full, :created_by) returning ${BUDGET_COLS.replace(/\bb\./g, '')}`,
          { id, tenant_id: b.tenantId, name: b.name, scope_type: b.scopeType, scope_id: b.scopeId, period: b.period, amount_cents: b.amountCents, thresholds: json(b.thresholds), at_full: b.atFull, created_by: b.createdBy });
      } catch (e) {
        if (/budgets_one_per_scope|duplicate key/i.test((e as Error).message)) throw new QuotaError('changed', 'A budget for that scope and period already exists.');
        throw e;
      }
      const { measure: _m, ...budget } = toBudget(rows[0]); void _m;
      return budget;
    },
    update: async (id, patch, actor) => {
      const sets: string[] = []; const params: Record<string, SqlValue> = { id, actor };
      const col: Record<string, string> = { name: 'name', scopeType: 'scope_type', scopeId: 'scope_id', period: 'period', amountCents: 'amount_cents', atFull: 'at_full' };
      for (const [k, c] of Object.entries(col)) if (k in patch) { sets.push(`${c} = :${c}`); params[c] = (patch as Record<string, SqlValue>)[k] ?? null; }
      if ('thresholds' in patch) { sets.push('thresholds = :thresholds::jsonb'); params.thresholds = json(patch.thresholds); }
      sets.push('updated_by = :actor', 'updated_at = now()');
      const rows = await this.db.query<Row>(`update budgets set ${sets.join(', ')} where id = :id::uuid returning ${BUDGET_COLS.replace(/\bb\./g, '')}`, params);
      if (!rows[0]) throw new QuotaError('not_found', 'No such budget.');
      const { measure: _m, ...budget } = toBudget(rows[0]); void _m;
      return budget;
    },
    remove: async (id) => { await this.db.query(`delete from budgets where id = :id::uuid`, { id }); },
    writeMeasure: async (m) => {
      await this.db.query(
        `insert into budget_measures (budget_id, period_key, consumed_cents, allocated_cents, members, uncapped, highest_threshold_crossed, as_of)
         select :budget_id::uuid, :period_key, :consumed, :allocated, :members, :uncapped, :highest, :as_of::timestamptz where exists (select 1 from budgets where id = :budget_id::uuid)
         on conflict (budget_id) do update set period_key = excluded.period_key, consumed_cents = excluded.consumed_cents, allocated_cents = excluded.allocated_cents,
           members = excluded.members, uncapped = excluded.uncapped, highest_threshold_crossed = excluded.highest_threshold_crossed, as_of = excluded.as_of`,
        { budget_id: m.budgetId, period_key: m.periodKey, consumed: m.consumedCents, allocated: m.allocatedCents, members: m.members, uncapped: m.uncapped, highest: m.highestThresholdCrossed, as_of: m.asOf });
    },
  };

  notifications: Repository['notifications'] = {
    add: async (notes) => {
      for (const n of notes) {
        await this.db.query(
          `insert into notifications (id, tenant_id, recipient, kind, severity, title, body, link, expires_at)
           values (:id::uuid, :tenant_id, :recipient, :kind, :severity, :title, :body, :link, :expires_at::timestamptz)`,
          { id: randomUUID(), tenant_id: n.tenantId, recipient: n.recipient, kind: n.kind, severity: n.severity, title: n.title, body: n.body, link: n.link, expires_at: n.expiresAt });
      }
    },
    coalesce: async (n, key, text) => {
      // One statement, no transaction to hold a lock across Data API calls: insert the digest, or count into the
      // unread one (the partial unique index of migration 3 is the conflict target). An expired one that the purge
      // hasn't removed yet starts again at 1. Then the text for the count this event got; guarded by that count, so
      // when two land at once the later count's text is the one that stays.
      const one = text(1);
      const rows = await this.db.query<Row>(
        `insert into notifications (id, tenant_id, recipient, kind, severity, title, body, link, expires_at, coalesce_key, count)
         values (:id::uuid, :tenant_id, :recipient, :kind, :severity, :title, :body, :link, :expires_at::timestamptz, :k, 1)
         on conflict (recipient, coalesce_key) where read_at is null and coalesce_key is not null
         do update set count = case when notifications.expires_at <= now() then 1 else notifications.count + 1 end,
           severity = excluded.severity, created_at = now(), expires_at = excluded.expires_at
         returning id, count, (xmax = 0) as inserted`,
        { id: randomUUID(), tenant_id: n.tenantId, recipient: n.recipient, kind: n.kind, severity: n.severity, title: one.title, body: one.body, link: one.link, expires_at: n.expiresAt, k: key });
      const row = rows[0];
      if (!row || bool(row.inserted)) return;                                   // a new digest already has the text for 1
      const count = num(row.count), t = text(count);
      await this.db.query(`update notifications set title = :title, body = :body, link = :link where id = :id::uuid and count = :count`,
        { id: String(row.id), count, title: t.title, body: t.body, link: t.link });
    },
    inbox: async (recipient, o) => {
      const counts = (await this.db.query<Row>(
        `select count(*) filter (where read_at is null) as unread, count(*) as total from notifications where recipient = :r and expires_at > now()`, { r: recipient }))[0];
      const rows = await this.db.query<Row>(
        `select ${NOTE_COLS} from notifications where recipient = :r and expires_at > now() ${o.unreadOnly ? 'and read_at is null' : ''} order by created_at desc, id limit :limit offset :offset`,
        { r: recipient, limit: o.limit, offset: o.offset ?? 0 });
      return { rows: rows.map(toNote), unread: num(counts?.unread), total: num(counts?.total) };
    },
    markRead: async (ids, recipient, seen) => {
      if (!ids.length) return 0;
      // With `seen` (id → the count shown), a digest that gathered more events since the
      // page read it stays unread, so those events aren't marked read unseen.
      if (seen) {
        return (await this.db.query<Row>(
          `update notifications n set read_at = now() from jsonb_to_recordset(:seen::jsonb) as s(id uuid, count int)
           where n.id = s.id and n.recipient = :r and n.read_at is null and n.count <= s.count returning n.id`,
          { r: recipient, seen: json(ids.map((id) => ({ id, count: seen[id] ?? 1 }))) })).length;
      }
      return (await this.db.query<Row>(
        `update notifications set read_at = now() where recipient = :r and read_at is null and id = any(select (jsonb_array_elements_text(:ids::jsonb))::uuid) returning id`, { r: recipient, ids: json(ids) })).length;
    },
    markAllRead: async (recipient) => (await this.db.query<Row>(`update notifications set read_at = now() where recipient = :r and read_at is null returning id`, { r: recipient })).length,
    purge: async (at) => (await this.db.query<Row>(`delete from notifications where expires_at <= :at::timestamptz returning id`, { at })).length,
  };

  markers: Repository['markers'] = {
    tryMark: async (kind, subject, periodKey, threshold) => (await this.db.query<Row>(
      `insert into notice_markers (kind, subject, period_key, threshold) values (:kind, :subject, :pk, :threshold) on conflict do nothing returning kind`,
      { kind, subject, pk: periodKey, threshold })).length === 1,
  };
}

/** WHERE clause and parameters for the queue filter; `r` is the requests alias, `p` principals when needed. */
function queueWhere(f: QueueFilter): { where: string; params: Record<string, SqlValue> } {
  const cond: string[] = []; const params: Record<string, SqlValue> = {};
  if (f.status?.length) { cond.push(`r.status = any(select jsonb_array_elements_text(:statuses::jsonb))`); params.statuses = json(f.status); }
  if (f.sub) { cond.push('r.sub = :sub'); params.sub = f.sub; }
  if (f.team) { cond.push(`exists (select 1 from principals p where p.sub = r.sub and p.teams ? :team)`); params.team = f.team; }
  if (f.q) { cond.push(`(r.justification ilike :q or r.sub ilike :q or exists (select 1 from principals p where p.sub = r.sub and (p.email ilike :q or p.name ilike :q or p.username ilike :q)))`); params.q = `%${f.q.replace(/[%_\\]/g, '\\$&')}%`; }
  return { where: cond.length ? `where ${cond.join(' and ')}` : '', params };
}
