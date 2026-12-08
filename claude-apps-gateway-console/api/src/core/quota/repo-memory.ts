// In-memory Repository (repo.ts): the dev server without a database, and the tests, which run
// the same suite against this and against PostgreSQL (test/accuracy/quota-repo.test.ts) so the two can't drift. Rows
// are kept as plain objects and copied on the way out, so a caller can't change the store by mutating a result.
import { randomUUID } from 'node:crypto';
import type { QueueFilter, Repository } from './repo.js';
import {
  DEFAULT_RULES, DEFAULT_WARNINGS, QuotaError, type WarningSettings, type ApprovalRules, type Budget, type BudgetMeasure, type Decision, type Notification, type Page, type Principal,
  type QuotaRequest, type ScheduledRevert,
} from './types.js';
import { periodEnd } from '../../shared/periods.js';

const copy = <T>(x: T): T => structuredClone(x);
const now = () => new Date().toISOString();
const paged = <T>(rows: T[], f: { page: number; limit: number }): Page<T> => ({ rows: rows.slice((f.page - 1) * f.limit, f.page * f.limit).map(copy), total: rows.length, page: f.page, limit: f.limit });

export class MemoryRepository implements Repository {
  private people = new Map<string, Principal>();
  private reqs = new Map<string, QuotaRequest>();
  private decs: Decision[] = [];
  private revs = new Map<string, ScheduledRevert>();
  private ruleVersions: ApprovalRules[] = [];
  private warningVersions: WarningSettings[] = [];
  private buds = new Map<string, Budget>();
  private measures = new Map<string, BudgetMeasure>();
  private notes: Array<Notification & { seq: number; coalesceKey: string | null }> = [];
  private seq = 0;
  private marks = new Set<string>();

  principals: Repository['principals'] = {
    upsertMany: async (p) => { for (const x of p) this.people.set(x.sub, copy(x)); },
    get: async (sub) => copy(this.people.get(sub) ?? null),
    getMany: async (subs) => [...new Set(subs)].flatMap((s) => (this.people.has(s) ? [copy(this.people.get(s)!)] : [])),
    list: async () => [...this.people.values()].map(copy),
  };

  requests: Repository['requests'] = {
    create: async (r, maxPerPeriod) => {
      if (r.idempotencyKey) { const same = [...this.reqs.values()].find((x) => x.sub === r.sub && x.idempotencyKey === r.idempotencyKey); if (same) return copy(same); }
      const mine = [...this.reqs.values()].filter((x) => x.sub === r.sub);
      if (mine.some((x) => x.status === 'pending')) throw new QuotaError('open_request', 'You already have a request waiting for a decision.');
      const thisPeriod = mine.filter((x) => x.periodKey === r.periodKey && x.status !== 'cancelled').length;
      if (thisPeriod >= maxPerPeriod) throw new QuotaError('too_many', `You've made ${thisPeriod} requests this period, the most allowed.`);
      const req: QuotaRequest = { ...copy(r), id: randomUUID(), status: 'pending', createdAt: now(), decidedAt: null };
      this.reqs.set(req.id, req);
      return copy(req);
    },
    get: async (id) => copy(this.reqs.get(id) ?? null),
    listQueue: async (f) => paged(this.queue(f), f),
    requesters: async () => [...new Set([...this.reqs.values()].map((x) => x.sub))].sort(),
    teams: async () => [...new Set([...this.reqs.values()].flatMap((x) => this.people.get(x.sub)?.teams ?? []))].sort(),
    listBySub: async (sub, limit) => [...this.reqs.values()].filter((x) => x.sub === sub).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit).map(copy),
    countThisPeriod: async (sub, periodKey, statuses) => [...this.reqs.values()].filter((x) => x.sub === sub && x.periodKey === periodKey && statuses.includes(x.status)).length,
    decide: async (id, d, status) => {
      const r = this.reqs.get(id);
      if (!r) throw new QuotaError('not_found', 'No such request.');
      if (r.status !== 'pending') throw new QuotaError('decided', `This request was already ${r.status.replace('_', '-')}.`);
      const decision: Decision = { ...copy(d), requestId: id, id: randomUUID(), createdAt: now() };
      this.decs.push(decision);
      r.status = status; r.decidedAt = decision.createdAt;
      return { request: copy(r), decision: copy(decision) };
    },
    decisionsFor: async (ids) => this.decs.filter((d) => ids.includes(d.requestId)).map(copy),
    cancel: async (id, sub) => {
      const r = this.reqs.get(id);
      if (!r) throw new QuotaError('not_found', 'No such request.');
      if (r.sub !== sub) throw new QuotaError('not_owner', 'Not your request.');
      if (r.status !== 'pending') throw new QuotaError('decided', `This request was already ${r.status.replace('_', '-')}.`);
      r.status = 'cancelled'; r.decidedAt = now();
      return copy(r);
    },
    expireBefore: async (at) => {
      let n = 0;
      for (const r of this.reqs.values()) if (r.status === 'pending' && periodEnd(r.periodKey).toISOString() <= at) { r.status = 'expired'; r.decidedAt = at; n++; }
      return n;
    },
  };

  private queue(f: QueueFilter): QuotaRequest[] {
    let rows = [...this.reqs.values()];
    if (f.status?.length) rows = rows.filter((x) => f.status!.includes(x.status));
    if (f.sub) rows = rows.filter((x) => x.sub === f.sub);
    if (f.team) rows = rows.filter((x) => this.people.get(x.sub)?.teams.includes(f.team!));
    if (f.q) { const q = f.q.toLowerCase(); rows = rows.filter((x) => { const p = this.people.get(x.sub); return [p?.email, p?.name, p?.username, x.sub, x.justification].some((v) => v?.toLowerCase().includes(q)); }); }
    const rank = (x: QuotaRequest) => (x.status === 'pending' ? 0 : 1);
    return rows.sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt)));
  }

  reverts: Repository['reverts'] = {
    schedule: async (r) => { const x: ScheduledRevert = { ...copy(r), id: randomUUID(), status: 'pending', note: null, processedAt: null }; this.revs.set(x.id, x); return copy(x); },
    due: async (at) => [...this.revs.values()].filter((x) => x.status === 'pending' && x.revertAt <= at).sort((a, b) => a.revertAt.localeCompare(b.revertAt)).map(copy),
    pendingFor: async (sub) => copy([...this.revs.values()].find((x) => x.sub === sub && x.status === 'pending') ?? null),
    finish: async (id, status, note) => { const x = this.revs.get(id); if (x && x.status === 'pending') { x.status = status; x.note = note ?? null; x.processedAt = now(); } },
  };

  rules: Repository['rules'] = {
    current: async () => copy(this.ruleVersions.at(-1) ?? DEFAULT_RULES),
    save: async (r, expectedVersion, actor) => {
      const cur = this.ruleVersions.at(-1) ?? DEFAULT_RULES;
      if (cur.version !== expectedVersion) throw new QuotaError('changed', 'The rules changed since you opened them. Nothing was saved.');
      const next: ApprovalRules = { ...copy(r), version: cur.version + 1, updatedBy: actor, updatedAt: now() };
      this.ruleVersions.push(next);
      return copy(next);
    },
  };

  warnings: Repository['warnings'] = {
    current: async () => copy(this.warningVersions.at(-1) ?? DEFAULT_WARNINGS),
    save: async (userThresholds, expectedVersion, actor) => {
      const cur = this.warningVersions.at(-1) ?? DEFAULT_WARNINGS;
      if (cur.version !== expectedVersion) throw new QuotaError('changed', 'The warning thresholds changed since you opened them. Nothing was saved.');
      const next: WarningSettings = { tenantId: cur.tenantId, version: cur.version + 1, userThresholds: [...userThresholds], updatedBy: actor, updatedAt: now() };
      this.warningVersions.push(next);
      return copy(next);
    },
  };

  budgets: Repository['budgets'] = {
    list: async () => [...this.buds.values()].sort((a, b) => a.name.localeCompare(b.name)).map((b) => ({ ...copy(b), measure: copy(this.measures.get(b.id) ?? null) })),
    get: async (id) => { const b = this.buds.get(id); return b ? { ...copy(b), measure: copy(this.measures.get(id) ?? null) } : null; },
    create: async (b) => {
      if ([...this.buds.values()].some((x) => x.scopeType === b.scopeType && x.scopeId === b.scopeId && x.period === b.period)) throw new QuotaError('changed', 'A budget for that scope and period already exists.');
      const x: Budget = { ...copy(b), id: randomUUID(), createdAt: now(), updatedBy: null, updatedAt: null }; this.buds.set(x.id, x); return copy(x);
    },
    update: async (id, patch, actor) => {
      const b = this.buds.get(id);
      if (!b) throw new QuotaError('not_found', 'No such budget.');
      Object.assign(b, copy(patch), { updatedBy: actor, updatedAt: now() });
      return copy(b);
    },
    remove: async (id) => { this.buds.delete(id); this.measures.delete(id); },
    writeMeasure: async (m) => { if (this.buds.has(m.budgetId)) this.measures.set(m.budgetId, copy(m)); },
  };

  notifications: Repository['notifications'] = {
    add: async (n) => { for (const x of n) this.notes.push({ ...copy(x), id: randomUUID(), createdAt: now(), readAt: null, count: 1, coalesceKey: null, seq: ++this.seq }); },
    coalesce: async (n, key, text) => {
      const open = this.notes.find((x) => x.recipient === n.recipient && x.coalesceKey === key && !x.readAt);
      if (open) { const count = open.expiresAt <= now() ? 1 : open.count + 1; Object.assign(open, text(count), { count, severity: n.severity, createdAt: now(), expiresAt: n.expiresAt, seq: ++this.seq }); return; }
      this.notes.push({ ...copy(n), ...text(1), id: randomUUID(), createdAt: now(), readAt: null, count: 1, coalesceKey: key, seq: ++this.seq });
    },
    inbox: async (recipient, o) => {
      const mine = this.notes.filter((x) => x.recipient === recipient && x.expiresAt > now()).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.seq - a.seq);
      const unread = mine.filter((x) => !x.readAt).length;
      const from = o.offset ?? 0;
      return { rows: (o.unreadOnly ? mine.filter((x) => !x.readAt) : mine).slice(from, from + o.limit).map(({ seq: _s, coalesceKey: _k, ...x }) => { void _s; void _k; return copy(x); }), unread, total: mine.length };
    },
    markRead: async (ids, recipient, seen) => { let n = 0; for (const x of this.notes) if (ids.includes(x.id) && x.recipient === recipient && !x.readAt && (!seen || x.count <= (seen[x.id] ?? 1))) { x.readAt = now(); n++; } return n; },
    markAllRead: async (recipient) => { let n = 0; for (const x of this.notes) if (x.recipient === recipient && !x.readAt) { x.readAt = now(); n++; } return n; },
    purge: async (at) => { const before = this.notes.length; this.notes = this.notes.filter((x) => x.expiresAt > at); return before - this.notes.length; },
  };

  markers: Repository['markers'] = {
    tryMark: async (kind, subject, periodKey, threshold) => { const k = `${kind}|${subject}|${periodKey}|${threshold}`; if (this.marks.has(k)) return false; this.marks.add(k); return true; },
  };

  /** Test-only: start over. */
  reset(): void { this.people.clear(); this.reqs.clear(); this.decs = []; this.revs.clear(); this.ruleVersions = []; this.warningVersions = []; this.buds.clear(); this.measures.clear(); this.notes = []; this.marks.clear(); }
}
