// Spend cap requests through the router: who may reach what, filing rules, each approval
// type's exact gateway writes, the concurrency guards, reverts, notifications, and "feature off = today's console".
// The gateway is a fake adapter (no admin API); the directory and access labels are stubbed; the repository is memory.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { MemoryRepository } from '../../src/core/quota/repo-memory.js';
import { __setQuotaRepoForTests } from '../../src/core/quota/store.js';
import { __setGatewayAdapterForTests, type GatewayAdapter, type GatewayStanding, type OwnCap } from '../../src/core/quota/adapter.js';
import { decideMany, processReverts } from '../../src/core/quota/service.js';
import { runQuotaEngine, due } from '../../src/core/quota/engine.js';
import { __resetRateLimitForTests, POSTS_PER_MINUTE } from '../../src/routes/me.js';
import type { Period } from '../../src/shared/caps.js';
import type { Access } from '../../src/shared/access.js';

type B = Record<string, any>;
const ADMIN = { sub: 'sub-admin-0001', email: 'admin@example.com', 'cognito:username': 'admin', 'cognito:groups': ['console-admins'] };
const VIEWER = { sub: 'sub-viewer-001', email: 'viewer@example.com', 'cognito:username': 'viewer', 'cognito:groups': ['console-viewers'] };
const ALICE = { sub: 'sub-alice-0001', email: 'alice@example.com', 'cognito:username': 'alice', 'cognito:groups': ['eng'] };
const BOB = { sub: 'sub-bob-000001', email: 'bob@example.com', 'cognito:username': 'bob', 'cognito:groups': ['eng'] };
const NOSUB = { email: 'ghost@example.com', 'cognito:username': 'ghost', 'cognito:groups': [] };

const call = (method: string, path: string, claims: Record<string, unknown>, body?: unknown, query: Record<string, string> = {}) =>
  dispatch({ method, path, query, headers: {} as Req['headers'], viewerIp: null, claims, body }) as Promise<{ status: number; body: B }>;

/* ---------- stubs: directory, access labels, gateway ---------- */
const NAMES: Record<string, string | null> = { [ALICE.sub]: 'Alice Archer', [BOB.sub]: null, [VIEWER.sub]: 'Vera Viewer' };
const people = [ALICE, BOB, VIEWER].map((c) => ({ username: c['cognito:username'], sub: c.sub, email: c.email, name: NAMES[c.sub] ?? null, emailVerified: true, status: 'CONFIRMED', get enabled() { return enabledOf(c.sub); }, created: null, modified: null, groups: c['cognito:groups'], console: null }));
let accessOf: Record<string, Access> = {};
vi.mock('../../src/routes/users.js', async (orig) => ({ ...(await orig<typeof import('../../src/routes/users.js')>()), directory: async () => people }));
// A person marked suspended here has sign-in off and a suspension on record (the console's own offboarding).
vi.mock('../../src/core/people-records.js', async (orig) => {
  const real = await orig<typeof import('../../src/core/people-records.js')>();
  return { ...real, getRecord: async (sub: string) => (accessOf[sub] === 'suspended' ? { sub, state: 'suspended', events: [] } as never : null) };
});
const enabledOf = (sub: string) => accessOf[sub] !== 'suspended';

/** A gateway with one own cap per (sub, period) and an organization default; every write recorded. */
class FakeGateway implements GatewayAdapter {
  own = new Map<string, number | null>();          // `${sub}|${period}` → cents (null = exempt)
  org: number | null = 5000;
  spend = new Map<string, number>();
  writes: Array<{ op: 'set' | 'remove'; sub: string; period: Period; cents?: number | null }> = [];
  failWrites = false;
  private standing(sub: string, period: Period): GatewayStanding {
    const k = `${sub}|${period}`;
    const has = this.own.has(k);
    const cap = has ? this.own.get(k)! : this.org;
    return { sub, email: null, name: null, groups: [], period, spendCents: this.spend.get(sub) ?? 0, capCents: cap, source: has ? 'user' : this.org === null ? 'none' : 'organization' };
  }
  async standings(period: Period) { return { rows: [ALICE, BOB].map((c) => this.standing(c.sub, period)), truncated: false, walkedAt: new Date().toISOString() }; }
  async standingFor(subs: string[], period: Period) { return new Map(subs.filter((s) => this.spend.has(s)).map((s) => [s, this.standing(s, period)])); }
  async ownCap(sub: string, period: Period): Promise<OwnCap | null> { this.ownCapReads++; const k = `${sub}|${period}`; return this.own.has(k) ? { id: `cap-${k}`, amountCents: this.own.get(k)! } : null; }
  ownCapReads = 0;
  async setOwnCap(sub: string, period: Period, cents: number | null) { if (this.failWrites) throw new Error('gateway said no'); this.writes.push({ op: 'set', sub, period, cents }); this.own.set(`${sub}|${period}`, cents); return { auditId: `aud-${this.writes.length}` }; }
  async removeOwnCap(sub: string, period: Period) { if (this.failWrites) throw new Error('gateway said no'); const k = `${sub}|${period}`; const had = this.own.delete(k); if (had) this.writes.push({ op: 'remove', sub, period }); return { removed: had, auditId: had ? `aud-${this.writes.length}` : null }; }
}

let repo: MemoryRepository, gw: FakeGateway;
const ask = (claims = ALICE, over: B = {}) => call('POST', '/me/requests', claims, { requestedCapUsd: 100, justification: 'Finishing the data migration before the quarter closes.', ...over });

beforeAll(() => { process.env.CONSOLE_QUOTA_REQUESTS = 'true'; process.env.CONSOLE_ONBOARDING = 'on'; });
afterAll(() => { delete process.env.CONSOLE_QUOTA_REQUESTS; delete process.env.CONSOLE_ONBOARDING; __setQuotaRepoForTests(null); __setGatewayAdapterForTests(null); });
beforeEach(() => {
  installHarness();
  repo = new MemoryRepository(); __setQuotaRepoForTests(repo);
  gw = new FakeGateway(); __setGatewayAdapterForTests(gw);
  gw.spend.set(ALICE.sub, 4800); gw.spend.set(BOB.sub, 1200);
  accessOf = {}; __resetRateLimitForTests();
});
afterEach(() => disableLocalEditsForTests());

describe('who may reach what', () => {
  it('a pool member who is neither admin nor viewer becomes a member and sees only /me routes', async () => {
    const me = await call('GET', '/me', ALICE);
    expect(me.status).toBe(200); expect(me.body.role).toBe('member');
    expect((await call('GET', '/me/spend', ALICE)).status).toBe(200);
    for (const p of ['/overview', '/users', '/quotas', '/requests', '/notifications', '/config', '/spend/limits']) expect((await call('GET', p, ALICE)).status, p).toBe(403);
    expect((await call('PUT', '/quotas/users', ALICE, { users: [ALICE.sub], monthlyUsd: 999 })).status).toBe(403);
    expect((await call('POST', '/requests/00000000-0000-4000-8000-000000000000/decide', ALICE, { outcome: 'approved', approvalType: 'standing' })).status).toBe(403);
  });
  it('without the feature, a pool member has no access at all (today\'s behaviour)', async () => {
    delete process.env.CONSOLE_QUOTA_REQUESTS;
    try {
      expect((await call('GET', '/me', ALICE)).status).toBe(403);
      expect((await call('GET', '/me/spend', ADMIN)).status).toBe(404);
      expect((await call('GET', '/requests', ADMIN)).status).toBe(404);
      expect((await call('GET', '/settings/warnings', ADMIN)).status).toBe(404);
      expect((await call('PUT', '/settings/warnings', ADMIN, { thresholds: [80], version: 0 })).status).toBe(405);   // the write isn't served
      expect((await call('GET', '/settings/approval-rules', ADMIN)).status).toBe(404);
      const ov = await call('GET', '/overview', ADMIN);
      expect('spendRequests' in (ov.body ?? {})).toBe(false);
    } finally { process.env.CONSOLE_QUOTA_REQUESTS = 'true'; }
  });
  it('the person is always the token\'s sub: a sub in the body or query is ignored', async () => {
    const r = await ask(ALICE, { sub: BOB.sub, userId: BOB.sub });
    expect(r.status).toBe(201); expect(r.body.request.sub).toBe(ALICE.sub);
    const mine = await call('GET', '/me/requests', BOB, undefined, { sub: ALICE.sub });
    expect(mine.body.rows).toEqual([]);
  });
  it('refuses a token without a sub', async () => {
    expect((await call('GET', '/me/spend', NOSUB)).status).toBe(403);
  });
  it('viewers read the queue but cannot decide', async () => {
    const r = await ask();
    expect((await call('GET', '/requests', VIEWER)).status).toBe(200);
    expect((await call('POST', `/requests/${r.body.request.id}/decide`, VIEWER, { outcome: 'denied' })).status).toBe(403);
  });
  // 2026-12-01: in the 500-person scale test every viewer who asked got 403 view_only.
  it('viewers ask for a higher cap and handle their own notices like any member; every other write stays refused', async () => {
    gw.spend.set(VIEWER.sub, 4000);
    const r = await ask(VIEWER);
    expect(r.status).toBe(201); expect(r.body.request.sub).toBe(VIEWER.sub);
    expect((await call('POST', `/me/requests/${r.body.request.id}/cancel`, VIEWER)).status).toBe(200);
    const again = await ask(VIEWER, { sub: ALICE.sub });
    expect(again.body.request.sub).toBe(VIEWER.sub);                                    // still never a sub from the body
    await call('POST', `/requests/${again.body.request.id}/decide`, ADMIN, { outcome: 'denied' });
    const n = (await call('GET', '/me/notifications', VIEWER)).body.rows[0];
    expect((await call('POST', '/me/notifications/read', VIEWER, { ids: [n.id] })).body.read).toBe(1);
    expect((await call('POST', '/me/notifications/read', VIEWER, { all: true })).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', '/requests/decide', { ids: [again.body.request.id], outcome: 'denied' }], ['POST', `/requests/${again.body.request.id}/decide`, { outcome: 'denied' }],
      ['POST', '/notifications/read', { all: true }], ['PUT', '/settings/warnings', { thresholds: [80], version: 0 }], ['PUT', '/quotas/caps', { scope: 'organization', period: 'monthly', amountUsd: 1 }],
    ] as const) {
      const res = await call(method, path, VIEWER, body);
      expect(res.status, path).toBe(403); expect(res.body.error, path).toBe('view_only');
    }
  });
});

describe('warning thresholds', () => {
  const put = (claims: Record<string, unknown>, body: unknown) => call('PUT', '/settings/warnings', claims, body);
  it('start at 90% and 98%; admins and viewers read them, members can\'t', async () => {
    for (const who of [ADMIN, VIEWER]) expect((await call('GET', '/settings/warnings', who)).body).toMatchObject({ thresholds: [90, 98], version: 0, updatedBy: null, defaults: [90, 98], max: 5 });
    expect((await call('GET', '/settings/warnings', ALICE)).status).toBe(403);
  });
  it('only the admin changes them, and My spend follows', async () => {
    expect((await put(VIEWER, { thresholds: [75, 95], version: 0 })).status).toBe(403);
    expect((await put(ALICE, { thresholds: [75, 95], version: 0 })).status).toBe(403);
    const r = await put(ADMIN, { thresholds: [95, 75], version: 0 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ thresholds: [75, 95], version: 1, updatedBy: 'admin@example.com' });
    const me = (await call('GET', '/me/spend', ALICE)).body;                     // $48 of $50: 96%
    expect(me.thresholds).toEqual([75, 95]);
    expect(me.warnings).toEqual([75, 95]);
  });
  it('an empty list turns the warnings off', async () => {
    expect((await put(ADMIN, { thresholds: [], version: 0 })).body.thresholds).toEqual([]);
    expect((await call('GET', '/me/spend', ALICE)).body).toMatchObject({ thresholds: [], warnings: [] });
  });
  it('checks the values and the version', async () => {
    for (const thresholds of ['90', [0], [101], [90.5], [90, 90], [10, 20, 30, 40, 50, 60], [null]]) expect((await put(ADMIN, { thresholds, version: 0 })).status).toBe(400);
    expect((await put(ADMIN, { thresholds: [80] })).status).toBe(400);
    expect((await put(ADMIN, { thresholds: [80], version: -1 })).status).toBe(400);
    expect((await call('GET', '/settings/warnings', ADMIN)).body.version).toBe(0);    // nothing saved
  });
  it('a save from an old version is refused with what is there now', async () => {
    expect((await put(ADMIN, { thresholds: [80], version: 0 })).status).toBe(200);
    const stale = await put(ADMIN, { thresholds: [50], version: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'changed', current: { thresholds: [80], version: 1 } });
  });
});

describe('automatic approval', () => {
  const rules = (over: B = {}) => ({ enabled: true, maxCapUsd: 200, maxIncreaseUsd: null, maxIncreasePct: null, maxAutoPerPersonPerPeriod: 1, excludedTeams: [], maxRequestsPerPeriod: 3, version: 0, ...over });
  const put = (body: unknown, claims: Record<string, unknown> = ADMIN) => call('PUT', '/settings/approval-rules', claims, body);
  const adminInbox = async () => (await call('GET', '/notifications', ADMIN)).body.rows as B[];
  it('starts off; admins and viewers read the rules, members can\'t', async () => {
    for (const who of [ADMIN, VIEWER]) {
      expect((await call('GET', '/settings/approval-rules', who)).body).toMatchObject({ enabled: false, maxCapUsd: null, maxIncreaseUsd: null, maxIncreasePct: null,
        maxAutoPerPersonPerPeriod: 1, excludedTeams: [], maxRequestsPerPeriod: 3, version: 0, updatedBy: null, canChange: true, limits: { maxCapUsd: 100000, maxRequestsPerPeriod: 20 } });
    }
    expect((await call('GET', '/settings/approval-rules', ALICE)).status).toBe(403);
  });
  it('only the admin changes them, from the version they read, and every value is checked', async () => {
    expect((await put(rules(), VIEWER)).status).toBe(403);
    expect((await put(rules(), ALICE)).status).toBe(403);
    const badOnes: B[] = [{ enabled: 'yes' }, { maxCapUsd: null }, { maxCapUsd: 0 }, { maxCapUsd: -5 }, { maxCapUsd: 100_001 }, { maxCapUsd: 'lots' },
      { maxIncreasePct: 0 }, { maxIncreasePct: 1.5 }, { maxIncreasePct: 1001 }, { maxAutoPerPersonPerPeriod: 0 }, { maxAutoPerPersonPerPeriod: 11 },
      { maxRequestsPerPeriod: 0 }, { maxRequestsPerPeriod: 21 }, { excludedTeams: 'eng' }, { excludedTeams: [''] }, { version: undefined }, { requireBudgetHeadroom: 'no' }];
    for (const o of badOnes) expect((await put(rules(o))).status).toBe(400);
    expect((await put(rules({ maxCapUsd: null }))).body.message).toMatch(/at least one limit/);
    expect((await put(rules({ enabled: false, maxCapUsd: null }))).status).toBe(200);       // off needs no limit
    const r = await put(rules({ excludedTeams: ['contractors', 'contractors'], maxIncreasePct: 100, version: 1 }));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ enabled: true, maxCapUsd: 200, maxIncreasePct: 100, excludedTeams: ['contractors'], version: 2, updatedBy: 'admin@example.com' });
    const stale = await put(rules({ maxCapUsd: 50, version: 1 }));
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'changed', current: { version: 2, maxCapUsd: 200 } });
  });
  it('within the limits, a request is approved without an admin: the cap is written and both sides are told', async () => {
    expect((await put(rules())).status).toBe(200);
    const r = await ask();
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ autoApproved: true, request: { status: 'auto_approved' } });
    expect(gw.writes).toEqual([{ op: 'set', sub: ALICE.sub, period: 'monthly', cents: 10000 }]);
    const d = (await call('GET', `/requests/${r.body.request.id}`, ADMIN)).body;
    expect(d.decision).toMatchObject({ decidedBy: 'rule:1', outcome: 'approved', approvalType: 'standing', capCents: 10000 });
    const mine = (await call('GET', '/me/notifications', ALICE)).body.rows as B[];
    expect(mine[0]).toMatchObject({ kind: 'request.auto_approved', title: 'Request approved' });
    const theirs = await adminInbox();
    expect(theirs[0]).toMatchObject({ kind: 'request.auto_approved', title: 'Approved automatically', link: `/spend/requests/${r.body.request.id}` });
    expect(theirs[0].body).toMatch(/alice@example\.com now has \$100\.00 a month \(was \$50\.00\), from now on, under rules version 1/);
  });
  it('a this-month-only request approved automatically goes back at the month\'s end', async () => {
    await put(rules());
    expect((await ask(ALICE, { wantsTemporary: true })).body.autoApproved).toBe(true);
    expect((await call('GET', '/me/spend', ALICE)).body.temporary).toMatchObject({ restoreRemove: true });
    expect((await adminInbox())[0].body).toMatch(/for this month only/);
  });
  it('over a limit, it waits for an admin with the reason', async () => {
    await put(rules({ maxCapUsd: 80 }));
    const a = await ask();
    expect(a.body).toMatchObject({ autoApproved: false, request: { status: 'pending', ruleOutcome: { autoApprove: false, reasons: ['above the $80.00 automatic limit'], rulesVersion: 1 } } });
    await call('POST', `/me/requests/${a.body.request.id}/cancel`, ALICE);
    await put(rules({ maxCapUsd: null, maxIncreasePct: 50, version: 1 }));                    // $50 cap: at most $25 more
    expect((await ask()).body.request.ruleOutcome.reasons).toEqual(['an increase of $50.00 is more than the $25.00 rules allow automatically']);
    expect(gw.writes).toEqual([]);
    // Both requests are in one unread digest (2026-12-01): the newest on top, with the count.
    expect((await adminInbox())[0]).toMatchObject({ title: '2 new spend cap requests', count: 2, link: '/spend/requests' });
  });
  it('excluded groups always wait for an admin', async () => {
    await put(rules({ excludedTeams: ['eng'] }));
    expect((await ask()).body.request.ruleOutcome.reasons).toEqual(["team eng needs an admin's decision"]);
  });
  it('one automatic approval per person a month unless the rules allow more', async () => {
    await put(rules({ maxCapUsd: 1000 }));
    expect((await ask()).body.autoApproved).toBe(true);
    const second = await ask(ALICE, { requestedCapUsd: 200 });
    expect(second.body).toMatchObject({ autoApproved: false, request: { status: 'pending', ruleOutcome: { reasons: ['already approved automatically 1 time this period'] } } });
  });
  it('a refused cap write leaves the request waiting and tells the admin why', async () => {
    await put(rules());
    gw.failWrites = true;
    const r = await ask();
    expect(r.body).toMatchObject({ autoApproved: false, request: { status: 'pending' } });
    expect((await adminInbox())[0]).toMatchObject({ title: 'Automatic approval failed' });
  });
  it('without people management the rules can\'t be changed and don\'t act', async () => {
    await put(rules());
    delete process.env.CONSOLE_ONBOARDING;
    try {
      expect((await call('GET', '/settings/approval-rules', ADMIN)).body).toMatchObject({ enabled: true, canChange: false });
      expect((await put(rules({ version: 1 }))).status).toBe(405);
      const r = await ask();
      expect(r.body).toMatchObject({ autoApproved: false, request: { status: 'pending', ruleOutcome: { reasons: ['automatic approval needs people management, which is off on this Admin Center'] } } });
      expect(gw.writes).toEqual([]);
    } finally { process.env.CONSOLE_ONBOARDING = 'on'; }
  });
});

describe('My spend and filing', () => {
  it('shows the binding cap, its source, spend, the 90% warning, and that a request is possible', async () => {
    const r = await call('GET', '/me/spend', ALICE);
    expect(r.body.standing).toMatchObject({ capUsd: 50, source: 'organization', spendUsd: 48, blocked: false });
    expect(r.body.standing.utilization).toBeCloseTo(0.96);
    expect(r.body.warnings).toEqual([90]);
    expect(r.body.canRequest).toEqual({ ok: true });
    expect(r.body.periodKey).toMatch(/^\d{4}-\d{2}$/);
    expect(r.body.limits).toMatchObject({ maxRequestsPerPeriod: 3, justification: { min: 20, max: 500 } });
    expect(r.body.thresholds).toEqual([90, 98]);
    expect(r.body.requestsUsed).toBe(0);
    expect(new Date(r.body.periodStartsAt).toISOString()).toBe(`${r.body.periodKey}-01T00:00:00.000Z`);
  });
  it('files a request, notifies the admin inbox, and shows it as open', async () => {
    const r = await ask(ALICE, { wantsTemporary: true });
    expect(r.status).toBe(201);
    expect(r.body.request).toMatchObject({ sub: ALICE.sub, status: 'pending', requestedCapCents: 10000, currentCapCents: 5000, currentSource: 'organization', currentSpendCents: 4800, wantsTemporary: true });
    expect(r.body.request.ruleOutcome).toMatchObject({ autoApprove: false, reasons: ['automatic approval is off'] });
    expect(r.body.autoApproved).toBe(false);
    const inbox = await call('GET', '/notifications', ADMIN);
    expect(inbox.body.unread).toBe(1); expect(inbox.body.rows[0]).toMatchObject({ kind: 'request.created', link: `/spend/requests/${r.body.request.id}` });
    const me = await call('GET', '/me/spend', ALICE);
    expect(me.body.openRequest.id).toBe(r.body.request.id);
    expect(me.body.canRequest).toEqual({ ok: false, reason: 'You already have a request waiting for a decision.' });
    expect(gw.writes).toEqual([]);
  });
  it('validates the amount, the justification and the flags', async () => {
    expect((await ask(ALICE, { requestedCapUsd: 'lots' })).status).toBe(400);
    expect((await ask(ALICE, { requestedCapUsd: 0 })).status).toBe(400);
    expect((await ask(ALICE, { requestedCapUsd: 100_001 })).status).toBe(400);
    expect((await ask(ALICE, { requestedCapUsd: 40 })).body).toMatchObject({ error: 'not_an_increase' });
    expect((await ask(ALICE, { justification: 'more please' })).status).toBe(400);
    expect((await ask(ALICE, { justification: 'x'.repeat(501) })).status).toBe(400);
    expect((await ask(ALICE, { wantsTemporary: 'yes' })).status).toBe(400);
    expect((await ask(ALICE, { idempotencyKey: 'bad key!' })).status).toBe(400);
  });
  // Found by the live regression run: "0x10" was taken as $16, and 10 emoji passed the
  // 20-character minimum (String.length says 20) but not the table's char_length() check, so the insert gave a 502.
  it('takes a string amount only as a plain decimal', async () => {
    // Under the 10-a-minute filing limit; caps.test.ts checks the longer list against toCents itself.
    for (const v of ['0x10', '1e3', '+150', '1,000', '150 USD']) expect((await ask(ALICE, { requestedCapUsd: v })).status, v).toBe(400);
    // None of those was filed: this one would be an open_request (409) otherwise.
    const r = await ask(ALICE, { requestedCapUsd: ' 150.5 ' });
    expect(r.status).toBe(201); expect(r.body.request).toMatchObject({ requestedCapCents: 15050 });
  });
  it('counts the justification in characters, as the database does, and leaves NUL out', async () => {
    const e = '😀';
    for (const n of [10, 19, 501]) {
      const r = await ask(ALICE, { justification: e.repeat(n) });
      expect(r.status, `${n} emoji`).toBe(400); expect(r.body.message).toBe('Say why, in 20 to 500 characters.');
    }
    expect((await ask(ALICE, { justification: 'x'.repeat(19) + '\u0000' })).status).toBe(400);
    const most = await ask(ALICE, { justification: e.repeat(500) });
    expect(most.status).toBe(201); expect(most.body.request.justification).toBe(e.repeat(500));
    const nul = await ask(BOB, { requestedCapUsd: 60, justification: 'Finishing the\u0000 data migration before the quarter closes.' });
    expect(nul.status).toBe(201); expect(nul.body.request.justification).toBe('Finishing the data migration before the quarter closes.');
  });
  it('refuses a second open request, and the fourth this period', async () => {
    const a = await ask(); expect(a.status).toBe(201);
    expect((await ask()).body).toMatchObject({ error: 'open_request' });
    for (let i = 0; i < 2; i++) {
      const id = (await call('GET', '/me/spend', ALICE)).body.openRequest.id;
      expect((await call('POST', `/requests/${id}/decide`, ADMIN, { outcome: 'denied' })).status).toBe(200);
      expect((await ask()).status).toBe(201);
    }
    const id = (await call('GET', '/me/spend', ALICE)).body.openRequest.id;
    await call('POST', `/requests/${id}/decide`, ADMIN, { outcome: 'denied' });
    // the page says so before anyone fills the form in, by the same count filing uses
    const me = (await call('GET', '/me/spend', ALICE)).body;
    expect(me.requestsUsed).toBe(3);
    expect(me.canRequest).toEqual({ ok: false, reason: "You've made 3 requests this month, the most allowed. You can ask again when the month resets." });
    expect((await ask()).body).toMatchObject({ error: 'too_many' });
  });
  it('returns the same request for a repeated idempotency key', async () => {
    const a = await ask(ALICE, { idempotencyKey: 'retry-key-0001' });
    const b = await ask(ALICE, { idempotencyKey: 'retry-key-0001' });
    expect(b.body.request.id).toBe(a.body.request.id);
  });
  it('refuses suspended people, people the gateway has no meter row for, and people with no cap', async () => {
    accessOf[ALICE.sub] = 'suspended';
    expect((await ask()).body).toMatchObject({ error: 'suspended' });
    accessOf = {}; gw.spend.delete(ALICE.sub);
    expect((await ask()).body).toMatchObject({ error: 'no_standing' });
    gw.spend.set(ALICE.sub, 0); gw.org = null;
    expect((await ask()).body).toMatchObject({ error: 'no_cap' });
  });
  it('lets the owner cancel, not someone else', async () => {
    const r = await ask();
    expect((await call('POST', `/me/requests/${r.body.request.id}/cancel`, BOB)).status).toBe(404);
    expect((await call('POST', `/me/requests/${r.body.request.id}/cancel`, ALICE)).body.request.status).toBe('cancelled');
    expect((await call('POST', `/me/requests/${r.body.request.id}/cancel`, ALICE)).status).toBe(409);
    expect((await call('GET', '/me/spend', ALICE)).body.requestsUsed).toBe(0);   // a withdrawn request doesn't count
  });
  it('rate-limits filing per person', async () => {
    for (let i = 0; i < POSTS_PER_MINUTE; i++) await ask(ALICE, { justification: 'x' });
    expect((await ask()).status).toBe(429);
    expect((await ask(BOB)).status).toBe(201);
  });
});

describe('deciding', () => {
  const decide = (id: string, body: B, claims = ADMIN) => call('POST', `/requests/${id}/decide`, claims, body);

  it('standing: writes the requested amount as their own cap, records the audit id, tells them', async () => {
    const r = (await ask()).body.request;
    const d = await decide(r.id, { outcome: 'approved', approvalType: 'standing', note: 'Go for it.', expected: { capUsd: 50, source: 'organization' } });
    expect(d.status).toBe(200);
    expect(gw.writes).toEqual([{ op: 'set', sub: ALICE.sub, period: 'monthly', cents: 10000 }]);
    expect(d.body.decision).toMatchObject({ outcome: 'approved', approvalType: 'standing', capCents: 10000, decidedBy: 'admin@example.com', gatewayAuditId: 'aud-1', note: 'Go for it.' });
    expect(d.body.request.status).toBe('approved');
    const inbox = await call('GET', '/me/notifications', ALICE);
    expect(inbox.body.rows[0]).toMatchObject({ kind: 'request.decided', title: 'Request approved' });
    expect(inbox.body.rows[0].body).toContain('$100.00 a month');
    expect(await repo.reverts.pendingFor(ALICE.sub)).toBeNull();
  });
  it('a different amount than asked', async () => {
    const r = (await ask()).body.request;
    await decide(r.id, { outcome: 'approved', approvalType: 'standing', capUsd: 75 });
    expect(gw.writes[0]).toMatchObject({ cents: 7500 });
  });
  it('exempt: writes "no cap for this person"', async () => {
    const r = (await ask()).body.request;
    const d = await decide(r.id, { outcome: 'approved', approvalType: 'exempt', capUsd: 999 });
    expect(gw.writes).toEqual([{ op: 'set', sub: ALICE.sub, period: 'monthly', cents: null }]);
    expect(d.body.decision).toMatchObject({ approvalType: 'exempt', capCents: null });
  });
  it('this period: writes the cap and schedules a revert to "no cap of their own" at the next period start', async () => {
    const r = (await ask()).body.request;
    await decide(r.id, { outcome: 'approved', approvalType: 'this_period' });
    const rv = await repo.reverts.pendingFor(ALICE.sub);
    expect(rv).toMatchObject({ setCapCents: 10000, restoreRemove: true, restoreCapCents: null });
    expect(rv!.revertAt).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/);
    expect((await call('GET', '/me/spend', ALICE)).body.temporary).toMatchObject({ restoreRemove: true });
  });
  it('this period over an own cap: the revert restores that cap', async () => {
    gw.own.set(`${ALICE.sub}|monthly`, 6000);
    const r = (await ask()).body.request;
    await decide(r.id, { outcome: 'approved', approvalType: 'this_period' });
    expect(await repo.reverts.pendingFor(ALICE.sub)).toMatchObject({ restoreRemove: false, restoreCapCents: 6000 });
  });
  it('keeps a note without NUL and cuts it at 500 characters, never inside an emoji', async () => {
    const r = (await ask()).body.request;
    const d = await decide(r.id, { outcome: 'denied', note: `Not\u0000 now. ${'😀'.repeat(600)}` });
    expect(d.status).toBe(200);
    expect(d.body.decision.note).toBe(`Not now. ${'😀'.repeat(491)}`);
  });
  it('deny: no gateway write, a note to the person', async () => {
    const r = (await ask()).body.request;
    const d = await decide(r.id, { outcome: 'denied', note: 'Budget is tight this month.' });
    expect(d.body.request.status).toBe('denied'); expect(gw.writes).toEqual([]);
    expect((await call('GET', '/me/notifications', ALICE)).body.rows[0].body).toContain('Budget is tight this month.');
  });
  it('refuses when the cap moved since the admin opened it, and sends nothing', async () => {
    const r = (await ask()).body.request;
    gw.own.set(`${ALICE.sub}|monthly`, 8000);
    const d = await decide(r.id, { outcome: 'approved', approvalType: 'standing', expected: { capUsd: 50, source: 'organization' } });
    expect(d.status).toBe(409); expect(d.body).toMatchObject({ error: 'changed', current: { capUsd: 80, source: 'user' } });
    expect(gw.writes).toEqual([]);
    expect((await repo.requests.get(r.id))?.status).toBe('pending');
  });
  it('decides once', async () => {
    const r = (await ask()).body.request;
    expect((await decide(r.id, { outcome: 'denied' })).status).toBe(200);
    expect((await decide(r.id, { outcome: 'approved', approvalType: 'standing' })).body).toMatchObject({ error: 'decided' });
    expect(gw.writes).toEqual([]);
  });
  it('a refused gateway write leaves the request pending and says why', async () => {
    const r = (await ask()).body.request;
    gw.failWrites = true;
    const d = await decide(r.id, { outcome: 'approved', approvalType: 'standing' });
    expect(d.status).toBe(502); expect(d.body.message).toContain('gateway said no');
    expect((await repo.requests.get(r.id))?.status).toBe('pending');
    expect(await repo.reverts.pendingFor(ALICE.sub)).toBeNull();
  });
  it('validates the body', async () => {
    const r = (await ask()).body.request;
    expect((await decide(r.id, { outcome: 'maybe' })).status).toBe(400);
    expect((await decide(r.id, { outcome: 'approved' })).status).toBe(400);
    expect((await decide(r.id, { outcome: 'approved', approvalType: 'standing', capUsd: -1 })).status).toBe(400);
    expect((await decide(r.id, { outcome: 'approved', approvalType: 'standing', expected: { capUsd: 50 } })).status).toBe(400);
    expect((await decide('not-a-uuid', { outcome: 'denied' })).status).toBe(404);
  });
  it('needs people management on, like every cap write', async () => {
    const r = (await ask()).body.request;
    delete process.env.CONSOLE_ONBOARDING;
    try { expect((await decide(r.id, { outcome: 'denied' })).status).toBe(404); }
    finally { process.env.CONSOLE_ONBOARDING = 'on'; }
  });
  it('the queue lists pending first, with the person and the latest decision', async () => {
    const a = (await ask(ALICE)).body.request;
    const b = (await ask(BOB, { requestedCapUsd: 60 })).body.request;
    await decide(a.id, { outcome: 'denied' });
    const q = await call('GET', '/requests', ADMIN);
    expect(q.body.rows.map((x: B) => x.id)).toEqual([b.id, a.id]);
    expect(q.body.rows[1]).toMatchObject({ person: { email: 'alice@example.com', teams: ['eng'] }, decision: { outcome: 'denied' } });
    expect(q.body.pending).toBe(1);
    const one = await call('GET', `/requests/${b.id}`, ADMIN);
    expect(one.body).toMatchObject({ request: { id: b.id }, live: { capUsd: 50, source: 'organization', spendUsd: 12 } });
    expect((await call('GET', '/requests', ADMIN, undefined, { status: 'nonsense' })).status).toBe(400);
  });
  it('Overview carries the counts', async () => {
    const a = (await ask(ALICE)).body.request; await ask(BOB, { requestedCapUsd: 60 });
    await decide(a.id, { outcome: 'approved', approvalType: 'standing' });
    const ov = await call('GET', '/overview', ADMIN);
    expect(ov.body.spendRequests).toMatchObject({ pending: 1, decided7d: { approved: 1, autoApproved: 0, denied: 0 } });
  });
});

describe('deciding many at once', () => {
  const many = (body: B, claims = ADMIN) => call('POST', '/requests/decide', claims, body);
  it('approves as each person asked: this month only for those who asked for that, standing otherwise, each for the amount asked', async () => {
    const a = (await ask(ALICE, { wantsTemporary: true })).body.request;
    const b = (await ask(BOB, { requestedCapUsd: 60 })).body.request;
    const r = await many({ ids: [a.id, b.id], outcome: 'approved', note: 'Approved for the quarter close.' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ decided: 2, notDecided: 0, results: [{ id: a.id, ok: true }, { id: b.id, ok: true }] });
    expect(gw.writes).toEqual([{ op: 'set', sub: ALICE.sub, period: 'monthly', cents: 10000 }, { op: 'set', sub: BOB.sub, period: 'monthly', cents: 6000 }]);
    expect(gw.ownCapReads).toBe(0);                                                      // what to restore comes from the standing: no walk of every cap
    expect(r.body.results[0].decision).toMatchObject({ approvalType: 'this_period', capCents: 10000, decidedBy: 'admin@example.com', note: 'Approved for the quarter close.' });
    expect(r.body.results[1].decision).toMatchObject({ approvalType: 'standing', capCents: 6000 });
    expect(await repo.reverts.pendingFor(ALICE.sub)).toMatchObject({ setCapCents: 10000, restoreRemove: true });
    expect(await repo.reverts.pendingFor(BOB.sub)).toBeNull();
    expect((await call('GET', '/me/notifications', BOB)).body.rows[0]).toMatchObject({ title: 'Request approved' });
  });
  it('one type for everyone when the admin picks it', async () => {
    const a = (await ask(ALICE, { wantsTemporary: true })).body.request;
    const b = (await ask(BOB, { requestedCapUsd: 60 })).body.request;
    await many({ ids: [a.id, b.id], outcome: 'approved', approvalType: 'this_period' });
    expect(await repo.reverts.pendingFor(BOB.sub)).toMatchObject({ setCapCents: 6000 });
    expect((await repo.requests.decisionsFor([a.id])).at(-1)).toMatchObject({ approvalType: 'this_period' });
  });
  it('leaves a request whose cap changed since it was filed, and decides the rest', async () => {
    const a = (await ask(ALICE)).body.request;
    const b = (await ask(BOB, { requestedCapUsd: 60 })).body.request;
    gw.own.set(`${ALICE.sub}|monthly`, 15000);                                           // someone gave Alice $150 meanwhile
    const r = await many({ ids: [a.id, b.id], outcome: 'approved' });
    expect(r.body).toMatchObject({ decided: 1, notDecided: 1 });
    expect(r.body.results[0]).toMatchObject({ id: a.id, ok: false, code: 'changed', sub: ALICE.sub });
    expect(r.body.results[0].message).toMatch(/now \$150\.00/);
    expect(gw.writes).toEqual([{ op: 'set', sub: BOB.sub, period: 'monthly', cents: 6000 }]);   // nothing lowered Alice's cap
    expect((await repo.requests.get(a.id))?.status).toBe('pending');
  });
  it('reports unknown and already-decided requests in place, in the order asked', async () => {
    const a = (await ask(ALICE)).body.request;
    const b = (await ask(BOB, { requestedCapUsd: 60 })).body.request;
    await call('POST', `/requests/${a.id}/decide`, ADMIN, { outcome: 'denied' });
    const ghost = '00000000-0000-4000-8000-000000000000';
    const r = await many({ ids: [ghost, a.id, b.id], outcome: 'denied', note: 'Budget is committed.' });
    expect(r.body.results.map((x: B) => [x.id, x.ok, x.code ?? null])).toEqual([[ghost, false, 'not_found'], [a.id, false, 'decided'], [b.id, true, null]]);
    expect((await call('GET', '/me/notifications', BOB)).body.rows[0].body).toContain('Budget is committed.');
    expect(gw.writes).toEqual([]);
  });
  it('a refused cap write leaves each request waiting and says why', async () => {
    const a = (await ask(ALICE)).body.request;
    gw.failWrites = true;
    const r = await many({ ids: [a.id], outcome: 'approved' });
    expect(r.body.results[0]).toMatchObject({ ok: false, code: 'gateway_write_failed' });
    expect((await repo.requests.get(a.id))?.status).toBe('pending');
  });
  it('checks the body: 1 to 25 ids, no exemptions and no custom amounts in bulk', async () => {
    const a = (await ask(ALICE)).body.request;
    const ids = Array.from({ length: 26 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    for (const body of [{ outcome: 'approved' }, { ids: [], outcome: 'approved' }, { ids, outcome: 'denied' }, { ids: ['nope'], outcome: 'denied' },
      { ids: [a.id], outcome: 'maybe' }, { ids: [a.id], outcome: 'approved', approvalType: 'exempt' }, { ids: [a.id], outcome: 'approved', capUsd: 500 }, { ids: [a.id], outcome: 'denied', note: 5 }]) {
      expect((await many(body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect((await many({ ids: [a.id], outcome: 'approved', approvalType: 'exempt' })).body.message).toMatch(/one request at a time/);
    expect(gw.writes).toEqual([]);
  });
  it('starts nothing new once the batch has used its time, and says which were not tried', async () => {
    const a = (await ask(ALICE)).body.request;
    const res = await decideMany('admin@example.com', [a.id], { outcome: 'approved', approvalType: 'as_asked', note: null }, -1);
    expect(res).toEqual([expect.objectContaining({ id: a.id, ok: false, code: 'not_tried' })]);
    expect(gw.writes).toEqual([]); expect((await repo.requests.get(a.id))?.status).toBe('pending');
  });
  it('needs people management on, like every cap write', async () => {
    const a = (await ask(ALICE)).body.request;
    delete process.env.CONSOLE_ONBOARDING;
    // Not served: 405, because GET /requests/:id also matches the path.
    try { expect((await many({ ids: [a.id], outcome: 'denied' })).status).toBe(405); }
    finally { process.env.CONSOLE_ONBOARDING = 'on'; }
    expect((await repo.requests.get(a.id))?.status).toBe('pending');
  });
});

describe('the queue at scale', () => {
  it('shows the directory\'s name and email, searches names, and filters by team', async () => {
    const a = (await ask(ALICE)).body.request;
    await ask(BOB, { requestedCapUsd: 60 });
    const q = await call('GET', '/requests', ADMIN);
    expect(q.body.rows.find((x: B) => x.id === a.id).person).toMatchObject({ name: 'Alice Archer', email: 'alice@example.com', teams: ['eng'] });
    expect(q.body.teams).toEqual(['eng']);
    expect((await call('GET', '/requests', ADMIN, undefined, { q: 'archer' })).body.rows.map((x: B) => x.sub)).toEqual([ALICE.sub]);
    expect((await call('GET', '/requests', ADMIN, undefined, { q: 'bob@' })).body.rows.map((x: B) => x.sub)).toEqual([BOB.sub]);
    expect((await call('GET', '/requests', ADMIN, undefined, { team: 'eng' })).body.total).toBe(2);
    expect((await call('GET', '/requests', ADMIN, undefined, { team: 'sales' })).body.total).toBe(0);
  });
  it('follows a rename in the directory on the next read', async () => {
    await ask(ALICE);
    NAMES[ALICE.sub] = 'Alice Brandt';
    const p = people.find((x) => x.sub === ALICE.sub)!; p.name = 'Alice Brandt';
    try {
      expect((await call('GET', '/requests', ADMIN, undefined, { q: 'brandt' })).body.rows.map((x: B) => x.sub)).toEqual([ALICE.sub]);
      expect((await repo.principals.get(ALICE.sub))?.name).toBe('Alice Brandt');
    } finally { NAMES[ALICE.sub] = 'Alice Archer'; p.name = 'Alice Archer'; }
  });
  // 2026-12-01: the sidebar badge read a page of 50 on every page; the console's own groups showed as teams.
  it('?count=1 is how many wait, and nothing else; viewers read it, members don\'t', async () => {
    await ask(ALICE); await ask(BOB, { requestedCapUsd: 60 });
    const c = await call('GET', '/requests', ADMIN, undefined, { count: '1' });
    expect(c.status).toBe(200); expect(c.body).toEqual({ pending: 2 });
    expect((await call('GET', '/requests', VIEWER, undefined, { count: '1' })).body).toEqual({ pending: 2 });
    expect((await call('GET', '/requests', ALICE, undefined, { count: '1' })).status).toBe(403);
  });
  it('leaves the Admin Center\'s own access groups out of teams', async () => {
    gw.spend.set(VIEWER.sub, 4000);
    const v = (await ask(VIEWER)).body.request;
    await ask(ALICE);
    const q = await call('GET', '/requests', ADMIN);
    expect(q.body.teams).toEqual(['eng']);                                                  // not console-viewers
    expect(q.body.rows.find((x: B) => x.id === v.id).person.teams).toEqual([]);
    expect((await call('GET', `/requests/${v.id}`, ADMIN)).body.person.teams).toEqual([]);
  });
  it('pages: total, page and limit', async () => {
    await ask(ALICE); await ask(BOB, { requestedCapUsd: 60 });
    const q = await call('GET', '/requests', ADMIN, undefined, { limit: '1', page: '2' });
    expect(q.body).toMatchObject({ total: 2, page: 2, limit: 1, pending: 2 });
    expect(q.body.rows).toHaveLength(1);
    expect(q.body.rows[0].sub).toBe(BOB.sub);                                             // oldest waiting first
  });
});

describe('admin notices as digests', () => {
  const inbox = (query: Record<string, string> = {}) => call('GET', '/notifications', ADMIN, undefined, query);
  it('requests while the notice is unread are counted into it; once read, the next one starts a new notice', async () => {
    const a = (await ask(ALICE)).body.request;
    let rows = (await inbox()).body.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'New spend cap request', count: 1, link: `/spend/requests/${a.id}` });
    await ask(BOB, { requestedCapUsd: 60 });
    rows = (await inbox()).body.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: '2 new spend cap requests', count: 2, link: '/spend/requests' });
    expect(rows[0].body).toMatch(/^Latest: bob@example\.com asks for \$60\.00 a month .* 2 waiting in all\.$/);
    await call('POST', '/notifications/read', ADMIN, { ids: [rows[0].id] });
    await call('POST', `/me/requests/${a.id}/cancel`, ALICE);
    await ask(ALICE, { requestedCapUsd: 70 });
    rows = (await inbox()).body.rows;
    expect(rows.map((n: B) => [n.title, n.count, !!n.readAt])).toEqual([['New spend cap request', 1, false], ['Request withdrawn', 1, false], ['2 new spend cap requests', 2, true]]);
    expect(rows[1].body).toBe('alice@example.com withdrew their request for $100.00.');   // the email, not the sub
  });
  it('marking read with the count shown leaves a digest that has gathered more since unread', async () => {
    await ask(ALICE);
    const shown = (await inbox()).body.rows[0];                                            // "New spend cap request", count 1
    await ask(BOB, { requestedCapUsd: 60 });                                               // counted in before the mark lands
    expect((await call('POST', '/notifications/read', ADMIN, { ids: [shown.id], counts: { [shown.id]: shown.count } })).body.read).toBe(0);
    const now = (await inbox()).body.rows[0];
    expect(now).toMatchObject({ id: shown.id, count: 2, readAt: null });
    expect((await call('POST', '/notifications/read', ADMIN, { ids: [now.id], counts: { [now.id]: 2 } })).body.read).toBe(1);
  });
  it('pages with offset and a total, and Mark all read covers what wasn\'t loaded', async () => {
    for (let i = 0; i < 3; i++) await repo.notifications.add([{ tenantId: 'default', recipient: 'role:admin', kind: 'revert.skipped', severity: 'warn', title: `Revert ${i}`, body: 'x', link: null, expiresAt: '2099-01-01T00:00:00.000Z' }]);
    const first = (await inbox({ limit: '2' })).body;
    expect(first).toMatchObject({ total: 3, unread: 3 }); expect(first.rows.map((n: B) => n.title)).toEqual(['Revert 2', 'Revert 1']);
    expect((await inbox({ limit: '2', offset: '2' })).body.rows.map((n: B) => n.title)).toEqual(['Revert 0']);
    expect((await call('POST', '/notifications/read', ADMIN, { all: true })).body.read).toBe(3);
    expect((await inbox()).body.unread).toBe(0);
  });
});

describe('reverts', () => {
  const approveThisPeriod = async (own?: number) => {
    if (own !== undefined) gw.own.set(`${ALICE.sub}|monthly`, own);
    const r = (await ask()).body.request;
    await call('POST', `/requests/${r.id}/decide`, ADMIN, { outcome: 'approved', approvalType: 'this_period' });
    gw.writes = [];
    return (await repo.reverts.pendingFor(ALICE.sub))!;
  };
  it('at the boundary, removes the cap the approval added and tells the person', async () => {
    const rv = await approveThisPeriod();
    const run = await processReverts(new Date(rv.revertAt));
    expect(run).toMatchObject({ due: 1, done: 1 });
    expect(gw.writes).toEqual([{ op: 'remove', sub: ALICE.sub, period: 'monthly' }]);
    expect((await call('GET', '/me/notifications', ALICE)).body.rows[0]).toMatchObject({ kind: 'revert.done' });
  });
  it('restores an own cap the person had before', async () => {
    const rv = await approveThisPeriod(6000);
    await processReverts(new Date(rv.revertAt));
    expect(gw.writes).toEqual([{ op: 'set', sub: ALICE.sub, period: 'monthly', cents: 6000 }]);
  });
  it('skips, and tells the admin, when someone changed the cap since', async () => {
    const rv = await approveThisPeriod();
    gw.own.set(`${ALICE.sub}|monthly`, 20000);
    const run = await processReverts(new Date(rv.revertAt));
    expect(run).toMatchObject({ skipped: 1 }); expect(gw.writes).toEqual([]);
    expect((await call('GET', '/notifications', ADMIN)).body.rows[0]).toMatchObject({ kind: 'revert.skipped', severity: 'warn' });
  });
  it('defers a failed write for a day, then gives up and tells the admin', async () => {
    const rv = await approveThisPeriod();
    gw.failWrites = true;
    expect(await processReverts(new Date(rv.revertAt))).toMatchObject({ deferred: 1 });
    expect(await processReverts(new Date(Date.parse(rv.revertAt) + 25 * 3_600_000))).toMatchObject({ failed: 1 });
    expect((await call('GET', '/notifications', ADMIN)).body.rows[0]).toMatchObject({ kind: 'revert.failed', severity: 'bad' });
  });
  it('two overlapping runs act once', async () => {
    const rv = await approveThisPeriod();
    const at = new Date(rv.revertAt);
    const [a, b] = await Promise.all([processReverts(at), processReverts(at)]);
    expect(a.done + b.done).toBe(1);
    expect(gw.writes.length).toBe(1);
  });
  it('the engine opens the database only near a period boundary or at the purge minute', async () => {
    expect(due(new Date('2026-12-01T05:00:00Z')).boundary).toBe(true);
    expect(due(new Date('2026-12-15T05:00:00Z'))).toEqual({ boundary: false, purge: false });
    expect(due(new Date('2026-12-15T03:02:00Z')).purge).toBe(true);
    expect(due(new Date('2026-12-15T03:05:00Z')).purge).toBe(false);
    expect(await runQuotaEngine(new Date('2026-12-15T05:00:00Z'))).toEqual({ ran: false, why: 'nothing due' });
    const rv = await approveThisPeriod();
    const run = await runQuotaEngine(new Date(Date.parse(rv.revertAt) + 60_000));
    expect(run).toMatchObject({ ran: true, reverts: { done: 1 } });
  });
});

describe('notifications', () => {
  it('marks read for the owner only', async () => {
    const r = (await ask()).body.request;
    await call('POST', `/requests/${r.id}/decide`, ADMIN, { outcome: 'denied' });
    const n = (await call('GET', '/me/notifications', ALICE)).body.rows[0];
    expect((await call('POST', '/me/notifications/read', BOB, { ids: [n.id] })).body.read).toBe(0);
    expect((await call('POST', '/me/notifications/read', ALICE, { ids: [n.id] })).body.read).toBe(1);
    expect((await call('GET', '/me/notifications', ALICE, undefined, { unread: '1' })).body.rows).toEqual([]);
    expect((await call('POST', '/me/notifications/read', ALICE, { ids: ['x'] })).status).toBe(400);
  });
});

// Keep the local edit-mode import used: some suites switch edit modes; this one relies on CONSOLE_ONBOARDING only.
void enableLocalEdits;
// A failure the caller can't fix (core/http.ts failure): logged under a reference; a member
// gets only the reference, admins and viewers the message too. The live regression run showed a member the raw
// PostgreSQL error (constraint name and all) in a 502.
describe('failures a member can\'t fix', () => {
  const DB_ERR = Object.assign(new Error('ERROR: new row for relation "requests" violates check constraint "requests_justification_check"\nDetail: Failing row contains (alice@example.com, secret justification).'), { name: 'DatabaseErrorException' });
  const logged = () => (vi.mocked(console.error).mock.calls.map((c) => JSON.parse(String(c[0]))) as B[]).filter((x) => x.evt === 'console.failure');
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });
  it('a member sees a reference, never the database error, and the log has its first line under that reference', async () => {
    vi.spyOn(repo.notifications, 'inbox').mockRejectedValue(DB_ERR);
    const r = await call('GET', '/me/notifications', ALICE);
    expect(r.status).toBe(502);
    expect(r.body.error).toBe('internal_error');
    expect(r.body.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(r.body.message).toBe(`Something went wrong on our side. Try again in a few minutes. If it keeps happening, tell your admin, with reference ${r.body.ref}.`);
    for (const leak of ['relation', 'requests_justification_check', 'DatabaseErrorException', 'alice@example.com', 'secret']) expect(JSON.stringify(r.body)).not.toContain(leak);
    const [log] = logged();
    expect(log).toMatchObject({ ref: r.body.ref, method: 'GET', path: '/me/notifications', role: 'member', status: 502, error: 'DatabaseErrorException' });
    expect(log.message).toBe('ERROR: new row for relation "requests" violates check constraint "requests_justification_check"');
  });
  it('admins and viewers still get the message, with the reference', async () => {
    vi.spyOn(repo.notifications, 'inbox').mockRejectedValue(DB_ERR);
    for (const who of [ADMIN, VIEWER]) {
      const r = await call('GET', '/me/notifications', who);
      expect(r.status).toBe(502);
      expect(r.body).toMatchObject({ error: 'DatabaseErrorException', path: '/me/notifications' });
      expect(r.body.message).toContain('violates check constraint'); expect(r.body.ref).toMatch(/^[0-9a-f]{8}$/);
    }
    expect(logged().map((x) => x.role)).toEqual(['admin', 'viewer']);
  });
  it('filing while the gateway is unreachable: a member keeps the code, not the address', async () => {
    gw.standingFor = async () => { throw new Error('connect ECONNREFUSED 10.0.3.7:8443'); };
    const m = await call('POST', '/me/requests', ALICE, { requestedCapUsd: 100, justification: 'Finishing the data migration before the quarter closes.' });
    expect(m.status).toBe(502); expect(m.body.error).toBe('gateway_unavailable');
    expect(JSON.stringify(m.body)).not.toContain('10.0.3.7');
    const a = await call('POST', '/me/requests', ADMIN, { requestedCapUsd: 100, justification: 'Finishing the data migration before the quarter closes.' });
    expect(a.status).toBe(502); expect(a.body.message).toContain('ECONNREFUSED');
    expect(logged().map((x) => [x.role, x.error, x.message])).toEqual([['member', 'gateway_unavailable', 'connect ECONNREFUSED 10.0.3.7:8443'], ['admin', 'gateway_unavailable', 'connect ECONNREFUSED 10.0.3.7:8443']]);
  });
});
