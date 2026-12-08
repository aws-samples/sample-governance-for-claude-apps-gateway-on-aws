// The quota Repository contract, run against the memory implementation always and against PostgreSQL (the real schema
// through node-postgres) when QUOTA_DB_URL is set, so the two can't drift. The rules the repository owns: one open
// request per person, the per-period filing limit, idempotent filing, a decision only once, cancel by the owner only,
// a notice marker only once, rule versions with a conflict check, one budget per scope and period.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Repository } from '../../src/core/quota/repo.js';
import { MemoryRepository } from '../../src/core/quota/repo-memory.js';
import { PgRepository } from '../../src/core/quota/repo-pg.js';
import { runMigrations } from '../../src/core/quota/migrations.js';
import type { NewRequest, Principal } from '../../src/core/quota/types.js';
import { DB_URL, PgExecutor, dropAll } from '../harness/sqlPg.js';

const person = (sub: string, teams: string[] = []): Principal => ({ tenantId: 'default', sub, email: `${sub}@example.com`, name: sub.toUpperCase(), username: sub, teams, status: 'active', seenAt: '2026-11-30T10:00:00.000Z' });
const ask = (sub: string, over: Partial<NewRequest> = {}): NewRequest => ({
  tenantId: 'default', sub, period: 'monthly', periodKey: '2026-11', currentCapCents: 5000, currentSource: 'organization', currentSpendCents: 4800,
  requestedCapCents: 10000, wantsTemporary: false, justification: 'Finishing the migration project before the end of the month.', ruleOutcome: null, idempotencyKey: null, ...over,
});

function suite(name: string, make: () => Promise<Repository>, reset: (r: Repository) => Promise<void>) {
  describe(name, () => {
    let repo: Repository;
    beforeAll(async () => { repo = await make(); });
    beforeEach(async () => { await reset(repo); await repo.principals.upsertMany([person('alice', ['eng']), person('bob', ['eng', 'data']), person('carol')]); });

    describe('principals', () => {
      it('upserts and reads back, teams included', async () => {
        await repo.principals.upsertMany([{ ...person('alice', ['eng', 'leads']), status: 'suspended' }]);
        const a = await repo.principals.get('alice');
        expect(a?.teams).toEqual(['eng', 'leads']); expect(a?.status).toBe('suspended');
        expect((await repo.principals.list()).map((p) => p.sub).sort()).toEqual(['alice', 'bob', 'carol']);
        expect(await repo.principals.get('nobody')).toBeNull();
      });
    });

    describe('requests', () => {
      it('files a request and reads it back with the same values', async () => {
        const r = await repo.requests.create(ask('alice', { ruleOutcome: { autoApprove: false, reasons: ['rules off'], rulesVersion: 0 } }), 3);
        expect(r.status).toBe('pending'); expect(r.id).toMatch(/^[0-9a-f-]{36}$/); expect(r.createdAt).toMatch(/Z$/);
        const back = await repo.requests.get(r.id);
        expect(back).toEqual(r);
        expect(back?.ruleOutcome).toEqual({ autoApprove: false, reasons: ['rules off'], rulesVersion: 0 });
        expect(back?.currentCapCents).toBe(5000); expect(back?.requestedCapCents).toBe(10000);
      });
      // The API's longest justification (500 characters, 1,000 UTF-16 units) fits the
      // table's char_length() check and comes back intact.
      it('stores a justification of 500 emoji', async () => {
        const r = await repo.requests.create(ask('alice', { justification: '😀'.repeat(500) }), 3);
        expect((await repo.requests.get(r.id))?.justification).toBe('😀'.repeat(500));
      });
      it('refuses a second open request', async () => {
        await repo.requests.create(ask('alice'), 3);
        await expect(repo.requests.create(ask('alice'), 3)).rejects.toMatchObject({ code: 'open_request' });
      });
      it('counts requests this period against the limit, cancelled ones excepted', async () => {
        const a = await repo.requests.create(ask('alice'), 3); await repo.requests.cancel(a.id, 'alice');
        const b = await repo.requests.create(ask('alice'), 3); await repo.requests.decide(b.id, dec('denied'), 'denied');
        const c = await repo.requests.create(ask('alice'), 3); await repo.requests.decide(c.id, dec('approved'), 'approved');
        await expect(repo.requests.create(ask('alice'), 2)).rejects.toMatchObject({ code: 'too_many' });
        await expect(repo.requests.create(ask('alice', { periodKey: '2026-12' }), 2)).resolves.toMatchObject({ status: 'pending' });
        expect(await repo.requests.countThisPeriod('alice', '2026-11', ['approved', 'auto_approved'])).toBe(1);
        expect(await repo.requests.countThisPeriod('alice', '2026-11', ['denied'])).toBe(1);
      });
      it('returns the same request for a repeated idempotency key', async () => {
        const a = await repo.requests.create(ask('alice', { idempotencyKey: 'k1' }), 3);
        const b = await repo.requests.create(ask('alice', { idempotencyKey: 'k1' }), 3);
        expect(b.id).toBe(a.id);
        expect((await repo.requests.listBySub('alice', 10)).length).toBe(1);
      });
      it('decides once: the second decision is refused and the first stands', async () => {
        const r = await repo.requests.create(ask('alice'), 3);
        const { request, decision } = await repo.requests.decide(r.id, dec('approved', { approvalType: 'this_period', capCents: 10000, gatewayAuditId: 'aud-1' }), 'approved');
        expect(request.status).toBe('approved'); expect(request.decidedAt).toBeTruthy();
        expect(decision).toMatchObject({ requestId: r.id, outcome: 'approved', approvalType: 'this_period', capCents: 10000, gatewayAuditId: 'aud-1', overBudget: false });
        await expect(repo.requests.decide(r.id, dec('denied'), 'denied')).rejects.toMatchObject({ code: 'decided' });
        expect((await repo.requests.get(r.id))?.status).toBe('approved');
        expect((await repo.requests.decisionsFor([r.id])).map((d) => d.id)).toEqual([decision.id]);
        await expect(repo.requests.decide('00000000-0000-4000-8000-000000000000', dec('denied'), 'denied')).rejects.toMatchObject({ code: 'not_found' });
      });
      it('cancels only for the owner and only while pending', async () => {
        const r = await repo.requests.create(ask('alice'), 3);
        await expect(repo.requests.cancel(r.id, 'bob')).rejects.toMatchObject({ code: 'not_owner' });
        expect((await repo.requests.cancel(r.id, 'alice')).status).toBe('cancelled');
        await expect(repo.requests.cancel(r.id, 'alice')).rejects.toMatchObject({ code: 'decided' });
      });
      it('queues pending first, oldest at the top, then the rest newest first; filters by status, team and text', async () => {
        const a = await repo.requests.create(ask('alice', { justification: 'Alice needs more for the quarterly close reporting.' }), 3);
        const b = await repo.requests.create(ask('bob'), 3);
        const c = await repo.requests.create(ask('carol'), 3);
        await repo.requests.decide(a.id, dec('denied'), 'denied');
        const all = await repo.requests.listQueue({ page: 1, limit: 10 });
        expect(all.total).toBe(3);
        expect(all.rows.map((x) => x.sub)).toEqual(['bob', 'carol', 'alice']);
        expect((await repo.requests.listQueue({ status: ['pending'], page: 1, limit: 10 })).rows.map((x) => x.sub)).toEqual(['bob', 'carol']);
        expect((await repo.requests.listQueue({ team: 'data', page: 1, limit: 10 })).rows.map((x) => x.sub)).toEqual(['bob']);
        expect((await repo.requests.listQueue({ q: 'quarterly', page: 1, limit: 10 })).rows.map((x) => x.sub)).toEqual(['alice']);
        expect((await repo.requests.listQueue({ q: 'BOB@example', page: 1, limit: 10 })).rows.map((x) => x.sub)).toEqual(['bob']);
        expect((await repo.requests.listQueue({ q: '%', page: 1, limit: 10 })).total).toBe(0);
        const p2 = await repo.requests.listQueue({ page: 2, limit: 2 });
        expect(p2.rows.map((x) => x.sub)).toEqual(['alice']); expect(p2.total).toBe(3);
        void b; void c;
      });
      it('expires pending requests whose period ended', async () => {
        const old = await repo.requests.create(ask('alice', { periodKey: '2026-10' }), 3);
        await repo.requests.create(ask('bob', { periodKey: '2026-11' }), 3);
        expect(await repo.requests.expireBefore('2026-11-01T00:00:00.000Z')).toBe(1);
        expect((await repo.requests.get(old.id))?.status).toBe('expired');
        expect((await repo.requests.listQueue({ status: ['pending'], page: 1, limit: 10 })).rows.map((x) => x.sub)).toEqual(['bob']);
      });
    });

    describe('reverts', () => {
      it('schedules, lists what is due, and finishes once', async () => {
        const r = await repo.requests.create(ask('alice'), 3);
        const rv = await repo.reverts.schedule({ requestId: r.id, sub: 'alice', period: 'monthly', revertAt: '2026-12-01T00:00:00.000Z', setCapCents: 10000, restoreCapCents: null, restoreRemove: true });
        expect(rv.status).toBe('pending');
        expect(await repo.reverts.due('2026-11-30T23:59:59.000Z')).toEqual([]);
        expect((await repo.reverts.due('2026-12-01T00:00:00.000Z')).map((x) => x.id)).toEqual([rv.id]);
        expect((await repo.reverts.pendingFor('alice'))?.id).toBe(rv.id);
        await repo.reverts.finish(rv.id, 'done', 'Restored: no cap of their own.');
        expect(await repo.reverts.due('2026-12-01T00:00:00.000Z')).toEqual([]);
        expect(await repo.reverts.pendingFor('alice')).toBeNull();
        await repo.reverts.finish(rv.id, 'failed', 'should not overwrite');
        expect((await repo.reverts.due('2026-12-01T00:00:00.000Z')).length).toBe(0);
      });
    });

    describe('rules', () => {
      it('starts at the defaults and saves versions with a conflict check', async () => {
        const cur = await repo.rules.current();
        expect(cur.version).toBe(0); expect(cur.enabled).toBe(false); expect(cur.maxRequestsPerPeriod).toBe(3);
        const v1 = await repo.rules.save({ ...cur, enabled: true, maxCapCents: 20000, excludedTeams: ['contractors'] }, 0, 'admin@example.com');
        expect(v1.version).toBe(1); expect(v1.excludedTeams).toEqual(['contractors']); expect(v1.updatedBy).toBe('admin@example.com');
        await expect(repo.rules.save({ ...v1, maxCapCents: 1 }, 0, 'x')).rejects.toMatchObject({ code: 'changed' });
        expect((await repo.rules.current()).maxCapCents).toBe(20000);
      });
      it('two saves from the same version: one is saved, the other is told it changed', async () => {
        const cur = await repo.rules.current();
        const out = await Promise.allSettled([repo.rules.save({ ...cur, enabled: true, maxCapCents: 1000 }, 0, 'a@example.com'), repo.rules.save({ ...cur, enabled: true, maxCapCents: 2000 }, 0, 'b@example.com')]);
        expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        expect(out.find((o) => o.status === 'rejected')).toMatchObject({ reason: { code: 'changed' } });
        expect((await repo.rules.current()).version).toBe(1);
      });
    });

    describe('warning settings', () => {
      it('start at the defaults and save versions with a conflict check', async () => {
        expect(await repo.warnings.current()).toMatchObject({ version: 0, userThresholds: [90, 98], updatedBy: null });
        const v1 = await repo.warnings.save([75, 95], 0, 'admin@example.com');
        expect(v1).toMatchObject({ version: 1, userThresholds: [75, 95], updatedBy: 'admin@example.com' });
        expect(v1.updatedAt).toBeTruthy();
        await expect(repo.warnings.save([50], 0, 'x')).rejects.toMatchObject({ code: 'changed' });
        expect((await repo.warnings.current()).userThresholds).toEqual([75, 95]);
        expect((await repo.warnings.save([], 1, 'admin@example.com')).userThresholds).toEqual([]);
      });
      it('two saves from the same version: one is saved, the other is told it changed', async () => {
        const out = await Promise.allSettled([repo.warnings.save([80], 0, 'a@example.com'), repo.warnings.save([70], 0, 'b@example.com')]);
        expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        expect(out.find((o) => o.status === 'rejected')).toMatchObject({ reason: { code: 'changed' } });
        expect((await repo.warnings.current()).version).toBe(1);
      });
    });
    describe('budgets', () => {
      it('creates one per scope and period, updates, measures and removes', async () => {
        const b = await repo.budgets.create({ tenantId: 'default', name: 'Engineering', scopeType: 'team', scopeId: 'eng', period: 'monthly', amountCents: 100000, thresholds: [50, 80, 90, 98, 100], atFull: 'stop_approvals', createdBy: 'admin@example.com' });
        await expect(repo.budgets.create({ tenantId: 'default', name: 'Dup', scopeType: 'team', scopeId: 'eng', period: 'monthly', amountCents: 1, thresholds: [100], atFull: 'alert_only', createdBy: 'x' })).rejects.toMatchObject({ code: 'changed' });
        const org = await repo.budgets.create({ tenantId: 'default', name: 'Everyone', scopeType: 'organization', scopeId: null, period: 'monthly', amountCents: 500000, thresholds: [100], atFull: 'alert_only', createdBy: 'x' });
        expect((await repo.budgets.list()).map((x) => x.name)).toEqual(['Engineering', 'Everyone']);
        await repo.budgets.writeMeasure({ budgetId: b.id, periodKey: '2026-11', consumedCents: 93000, allocatedCents: null, members: 2, uncapped: 1, highestThresholdCrossed: 90, asOf: '2026-11-30T10:00:00.000Z' });
        const got = await repo.budgets.get(b.id);
        expect(got?.measure).toMatchObject({ consumedCents: 93000, allocatedCents: null, members: 2, uncapped: 1, highestThresholdCrossed: 90 });
        const upd = await repo.budgets.update(b.id, { amountCents: 120000, thresholds: [80, 100] }, 'admin@example.com');
        expect(upd.amountCents).toBe(120000); expect(upd.thresholds).toEqual([80, 100]); expect(upd.updatedBy).toBe('admin@example.com');
        await repo.budgets.remove(b.id);
        expect((await repo.budgets.list()).map((x) => x.id)).toEqual([org.id]);
        await repo.budgets.writeMeasure({ budgetId: b.id, periodKey: '2026-11', consumedCents: 1, allocatedCents: 1, members: 0, uncapped: 0, highestThresholdCrossed: 0, asOf: '2026-11-30T10:00:00.000Z' });
        expect(await repo.budgets.get(b.id)).toBeNull();
      });
    });

    describe('notifications and markers', () => {
      it('keeps an inbox per recipient, counts unread, marks read for the owner only, and purges expired', async () => {
        const far = '2027-01-01T00:00:00.000Z', past = '2020-01-01T00:00:00.000Z';
        await repo.notifications.add([
          { tenantId: 'default', recipient: 'alice', kind: 'request.decided', severity: 'info', title: 'Approved', body: 'Your cap is $100.', link: '/my/spend', expiresAt: far },
          { tenantId: 'default', recipient: 'alice', kind: 'threshold.user', severity: 'warn', title: '90%', body: 'Nearly there.', link: null, expiresAt: far },
          { tenantId: 'default', recipient: 'role:admin', kind: 'request.created', severity: 'info', title: 'New request', body: 'alice asks for $100.', link: '/spend/requests', expiresAt: far },
          { tenantId: 'default', recipient: 'alice', kind: 'threshold.user', severity: 'warn', title: 'old', body: 'gone', link: null, expiresAt: past },
        ]);
        const inbox = await repo.notifications.inbox('alice', { unreadOnly: false, limit: 10 });
        expect(inbox.unread).toBe(2); expect(inbox.rows.map((n) => n.title)).toEqual(['90%', 'Approved']);
        expect(await repo.notifications.markRead([inbox.rows[0].id], 'bob')).toBe(0);
        expect(await repo.notifications.markRead([inbox.rows[0].id], 'alice')).toBe(1);
        expect((await repo.notifications.inbox('alice', { unreadOnly: true, limit: 10 })).rows.map((n) => n.title)).toEqual(['Approved']);
        expect((await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 10 })).unread).toBe(1);
        expect(await repo.notifications.purge('2026-11-30T10:00:00.000Z')).toBe(1);
      });
      // Digests, inbox paging, mark all read.
      const far = '2027-01-01T00:00:00.000Z';
      const adminNew = { tenantId: 'default', recipient: 'role:admin', kind: 'request.created' as const, severity: 'info' as const, title: '', body: '', link: null, expiresAt: far };
      const said = (who: string) => (n: number) => (n === 1 ? { title: 'New request', body: `${who} asks.`, link: `/r/${who}` } : { title: `${n} new requests`, body: `Latest: ${who} asks.`, link: '/r' });
      it('gathers same-key events into one unread digest per recipient, and starts a new one once it is read', async () => {
        await repo.notifications.coalesce(adminNew, 'request.created', said('alice'));
        await repo.notifications.coalesce(adminNew, 'request.created', said('bob'));
        await repo.notifications.coalesce({ ...adminNew, recipient: 'carol' }, 'request.created', said('x'));
        let box = await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 10 });
        expect(box.rows.map((n) => [n.title, n.body, n.link, n.count])).toEqual([['2 new requests', 'Latest: bob asks.', '/r', 2]]);
        expect(box).toMatchObject({ unread: 1, total: 1 });
        expect((await repo.notifications.inbox('carol', { unreadOnly: false, limit: 10 })).rows[0]).toMatchObject({ title: 'New request', count: 1 });
        await repo.notifications.markRead([box.rows[0].id], 'role:admin');
        await repo.notifications.coalesce(adminNew, 'request.created', said('dana'));
        box = await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 10 });
        expect(box.rows.map((n) => [n.title, n.count, !!n.readAt])).toEqual([['New request', 1, false], ['2 new requests', 2, true]]);
        await repo.notifications.add([{ ...adminNew, title: 'Plain', body: 'not a digest' }]);
        expect((await repo.notifications.inbox('role:admin', { unreadOnly: true, limit: 10 })).rows.map((n) => [n.title, n.count])).toEqual([['Plain', 1], ['New request', 1]]);
      });
      it('a digest past its expiry starts again at 1; marking with the count seen keeps a grown digest unread', async () => {
        await repo.notifications.coalesce({ ...adminNew, expiresAt: '2020-01-01T00:00:00.000Z' }, 'old', said('a'));
        await repo.notifications.coalesce(adminNew, 'old', said('b'));
        let box = await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 10 });
        expect(box.rows.map((n) => [n.title, n.body, n.count])).toEqual([['New request', 'b asks.', 1]]);
        await repo.notifications.coalesce(adminNew, 'old', said('c'));
        const id = box.rows[0].id;
        expect(await repo.notifications.markRead([id], 'role:admin', { [id]: 1 })).toBe(0);
        expect(await repo.notifications.markRead([id], 'role:admin', { [id]: 2 })).toBe(1);
        box = await repo.notifications.inbox('role:admin', { unreadOnly: true, limit: 10 });
        expect(box.rows).toEqual([]);
      });
      it('ten digests started at once end as one, with all counted', async () => {
        await Promise.all(Array.from({ length: 10 }, (_, i) => repo.notifications.coalesce(adminNew, 'burst', said(`p${i}`))));
        const box = await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 10 });
        expect(box.rows).toHaveLength(1); expect(box.rows[0].count).toBe(10); expect(box.rows[0].title).toBe('10 new requests');
      });
      it('two digests started at once end as one, with both counted', async () => {
        await Promise.all([repo.notifications.coalesce(adminNew, 'k', said('a')), repo.notifications.coalesce(adminNew, 'k', said('b'))]);
        const box = await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 10 });
        expect(box.rows).toHaveLength(1); expect(box.rows[0].count).toBe(2);
      });
      it('pages the inbox with an offset and a total, and marks all read for one recipient only', async () => {
        for (const t of ['one', 'two', 'three']) await repo.notifications.add([{ ...adminNew, title: t }]);
        await repo.notifications.add([{ ...adminNew, recipient: 'alice', title: 'mine' }]);
        const p1 = await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 2 });
        expect(p1.rows.map((n) => n.title)).toEqual(['three', 'two']); expect(p1).toMatchObject({ total: 3, unread: 3 });
        expect((await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 2, offset: 2 })).rows.map((n) => n.title)).toEqual(['one']);
        expect(await repo.notifications.markAllRead('role:admin')).toBe(3);
        expect((await repo.notifications.inbox('role:admin', { unreadOnly: false, limit: 10 })).unread).toBe(0);
        expect((await repo.notifications.inbox('alice', { unreadOnly: false, limit: 10 })).unread).toBe(1);
      });
      it('reads many people at once, and lists who filed and their teams', async () => {
        expect((await repo.principals.getMany(['bob', 'nobody', 'alice', 'bob'])).map((p) => p.sub).sort()).toEqual(['alice', 'bob']);
        expect(await repo.principals.getMany([])).toEqual([]);
        await repo.requests.create(ask('alice'), 3); await repo.requests.create(ask('bob'), 3);
        expect(await repo.requests.requesters()).toEqual(['alice', 'bob']);
        expect(await repo.requests.teams()).toEqual(['data', 'eng']);                       // carol filed nothing
        await repo.principals.upsertMany(Array.from({ length: 230 }, (_, i) => person(`p${String(i).padStart(3, '0')}`, ['bulk'])));   // more than one batch
        expect((await repo.principals.getMany(Array.from({ length: 230 }, (_, i) => `p${String(i).padStart(3, '0')}`))).length).toBe(230);
      });
      it('marks once per subject, period and threshold', async () => {
        expect(await repo.markers.tryMark('threshold.user', 'alice', '2026-11', 90)).toBe(true);
        expect(await repo.markers.tryMark('threshold.user', 'alice', '2026-11', 90)).toBe(false);
        expect(await repo.markers.tryMark('threshold.user', 'alice', '2026-11', 98)).toBe(true);
        expect(await repo.markers.tryMark('threshold.user', 'alice', '2026-12', 90)).toBe(true);
        expect(await repo.markers.tryMark('threshold.user', 'bob', '2026-11', 90)).toBe(true);
      });
    });
  });
}

const dec = (outcome: 'approved' | 'denied', over: Partial<Parameters<Repository['requests']['decide']>[1]> = {}) => ({
  decidedBy: 'admin@example.com', outcome, approvalType: outcome === 'approved' ? ('standing' as const) : null, capCents: outcome === 'approved' ? 10000 : null,
  note: null, overBudget: false, gatewayAuditId: null, ...over,
});

const mem = new MemoryRepository();
suite('MemoryRepository', async () => mem, async () => mem.reset());

if (DB_URL) {
  let pgx: PgExecutor;
  suite('PgRepository (PostgreSQL)', async () => { pgx = PgExecutor.connect(); await dropAll(pgx); await runMigrations(pgx); return new PgRepository(pgx); },
    async (r) => { void r; for (const t of ['warning_settings', 'notice_markers', 'notifications', 'budget_measures', 'budgets', 'approval_rules', 'scheduled_reverts', 'decisions', 'requests', 'principals']) await pgx.query(`delete from ${t}`); });
  afterAll(async () => { await pgx?.end(); });
} else {
  describe.skip('PgRepository (PostgreSQL): set QUOTA_DB_URL to run', () => { it('skipped', () => {}); });
}
