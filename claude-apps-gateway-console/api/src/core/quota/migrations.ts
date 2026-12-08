// The quota database's schema, as numbered migrations. Applied in order by
// runMigrations: the db-migrate function at each deploy (through the Data API, which takes one statement per call, so
// each migration is a list of statements), and the tests against a throwaway PostgreSQL. Never edit an applied
// migration; add the next one. Arrays are jsonb, not text[], because the Data API can't take an array parameter.
import type { SqlExecutor } from './sql.js';

export interface Migration { version: number; name: string; statements: string[] }

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'init', statements: [
    `create table if not exists principals (
       tenant_id text not null default 'default',
       sub text primary key,
       email text, name text, username text,
       teams jsonb not null default '[]',
       status text not null default 'active' check (status in ('active','suspended','removed')),
       seen_at timestamptz not null default now())`,
    `create table if not exists requests (
       id uuid primary key,
       tenant_id text not null default 'default',
       sub text not null,
       period text not null check (period in ('daily','weekly','monthly')),
       period_key text not null,
       current_cap_cents bigint,
       current_source text not null check (current_source in ('user','rbac_group','organization','none')),
       current_spend_cents bigint not null,
       requested_cap_cents bigint not null,
       wants_temporary boolean not null default false,
       justification text not null check (char_length(justification) between 20 and 500),
       status text not null check (status in ('pending','approved','auto_approved','denied','cancelled','expired')),
       rule_outcome jsonb,
       idempotency_key text,
       created_at timestamptz not null default now(),
       decided_at timestamptz,
       unique (sub, idempotency_key))`,
    `create index if not exists requests_queue on requests (tenant_id, status, created_at)`,
    `create index if not exists requests_by_sub on requests (sub, created_at desc)`,
    `create index if not exists requests_by_period on requests (sub, period_key)`,
    `create unique index if not exists requests_one_open on requests (sub) where status = 'pending'`,
    `create table if not exists decisions (
       id uuid primary key,
       request_id uuid not null references requests(id),
       decided_by text not null,
       outcome text not null check (outcome in ('approved','denied')),
       approval_type text check (approval_type in ('this_period','standing','exempt')),
       cap_cents bigint,
       note text,
       over_budget boolean not null default false,
       gateway_audit_id text,
       created_at timestamptz not null default now())`,
    `create index if not exists decisions_by_request on decisions (request_id)`,
    `create table if not exists scheduled_reverts (
       id uuid primary key,
       request_id uuid not null references requests(id),
       sub text not null,
       period text not null,
       revert_at timestamptz not null,
       set_cap_cents bigint,
       restore_cap_cents bigint,
       restore_remove boolean not null default false,
       status text not null default 'pending' check (status in ('pending','done','skipped','failed')),
       note text,
       processed_at timestamptz)`,
    `create index if not exists reverts_due on scheduled_reverts (status, revert_at)`,
    `create table if not exists approval_rules (
       tenant_id text not null default 'default',
       version int not null,
       enabled boolean not null default false,
       max_cap_cents bigint, max_increase_cents bigint, max_increase_pct numeric,
       max_auto_per_person_per_period int not null default 1,
       excluded_teams jsonb not null default '[]',
       require_budget_headroom boolean not null default true,
       max_requests_per_period int not null default 3,
       updated_by text not null, updated_at timestamptz not null default now(),
       primary key (tenant_id, version))`,
    `create table if not exists budgets (
       id uuid primary key,
       tenant_id text not null default 'default',
       name text not null,
       scope_type text not null check (scope_type in ('organization','team')),
       scope_id text,
       period text not null check (period in ('daily','weekly','monthly')),
       amount_cents bigint not null,
       thresholds jsonb not null default '[50,80,90,98,100]',
       at_full text not null default 'stop_approvals' check (at_full in ('alert_only','stop_approvals')),
       created_by text not null, created_at timestamptz not null default now(),
       updated_by text, updated_at timestamptz)`,
    `create unique index if not exists budgets_one_per_scope on budgets (tenant_id, scope_type, coalesce(scope_id, ''), period)`,
    `create table if not exists budget_measures (
       budget_id uuid primary key references budgets(id) on delete cascade,
       period_key text not null,
       consumed_cents bigint not null,
       allocated_cents bigint,
       members int not null, uncapped int not null,
       highest_threshold_crossed int not null default 0,
       as_of timestamptz not null)`,
    `create table if not exists notifications (
       id uuid primary key,
       tenant_id text not null default 'default',
       recipient text not null,
       kind text not null,
       severity text not null check (severity in ('info','warn','bad')),
       title text not null, body text not null, link text,
       created_at timestamptz not null default now(),
       read_at timestamptz,
       expires_at timestamptz not null)`,
    `create index if not exists notifications_inbox on notifications (recipient, read_at, created_at desc)`,
    `create index if not exists notifications_expiry on notifications (expires_at)`,
    `create table if not exists notice_markers (
       kind text not null, subject text not null, period_key text not null, threshold int not null default 0,
       sent_at timestamptz not null default now(),
       primary key (kind, subject, period_key, threshold))`,
  ] },
  // The admin's warning thresholds (design F13), versioned like approval_rules.
  { version: 2, name: 'warning_settings', statements: [
    `create table if not exists warning_settings (
       tenant_id text not null default 'default',
       version int not null,
       user_thresholds jsonb not null default '[90,98]',
       updated_by text not null, updated_at timestamptz not null default now(),
       primary key (tenant_id, version))`,
  ] },
  // Digests: same-kind admin notices gather into one unread notice with a count, instead of
  // one per request (216 "New spend cap request" notices in the 500-person scale test). At most one unread digest per
  // recipient and key; existing notices are plain ones (no key, count 1).
  { version: 3, name: 'notification_digests', statements: [
    `alter table notifications add column if not exists coalesce_key text`,
    `alter table notifications add column if not exists count int not null default 1`,
    `create unique index if not exists notifications_open_digest on notifications (recipient, coalesce_key) where read_at is null and coalesce_key is not null`,
  ] },
];

/** Applies every migration newer than the newest applied, each in its own transaction. Returns the versions applied. */
export async function runMigrations(db: SqlExecutor, migrations: Migration[] = MIGRATIONS): Promise<number[]> {
  await db.query('create table if not exists schema_migrations (version int primary key, name text not null, applied_at timestamptz not null default now())');
  const rows = await db.query<{ v: unknown }>('select coalesce(max(version), 0) as v from schema_migrations');
  const have = Number(rows[0]?.v ?? 0);
  const applied: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (m.version <= have) continue;
    await db.transaction(async (tx) => {
      for (const s of m.statements) await tx.query(s);
      await tx.query('insert into schema_migrations (version, name) values (:version, :name)', { version: m.version, name: m.name });
    });
    applied.push(m.version);
  }
  return applied;
}
