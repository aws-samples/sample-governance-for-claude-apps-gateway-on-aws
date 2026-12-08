// The shared directory copy (core/directory.ts): read per group, paced under Cognito's UserList limit, stored once for
// every API instance, rebuilt under a lease when old, patched by console writes. Scale test 2026-11-04: the old read
// stopped at 2,000 people and dropped most people's groups under Cognito's rate limit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { makeFakeS3 } from '../harness/fakeS3.js';
import { FIXED_NOW } from '../harness/settings.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { __rebuildingForTests, __resetRefresherAskForTests, buildDirectory, MAX_AGE_MS, patchMembership, refreshDirectory, refreshPeople, USERLIST_RPS } from '../../src/core/directory.js';
import { directory } from '../../src/routes/users.js';
import { handler as refreshHandler } from '../../src/directory-refresh.js';
import { get } from '../harness/call.js';

type B = Record<string, any>;
const BUCKET = 'dir-bucket';
interface P { username: string; email: string; groups: string[]; enabled?: boolean }
let people: P[] = [];
let groups: string[] = [];
const calls: Array<{ op: string; at: number; input: B }> = [];
let failGroup: string | null = null;
const page = <T,>(xs: T[], token: string | undefined, n = 60) => { const at = token ? Number(token) : 0; return { items: xs.slice(at, at + n), next: at + n < xs.length ? String(at + n) : undefined }; };
const asUser = (p: P) => ({ Username: p.username, Attributes: [{ Name: 'sub', Value: `sub-${p.username}` }, { Name: 'email', Value: p.email }], UserStatus: 'CONFIRMED', Enabled: p.enabled !== false });
const cognito = {
  'cognito.ListUsersCommand': (i: unknown) => {
    const x = i as B; calls.push({ op: 'ListUsers', at: Date.now(), input: x });
    const f = /^username = "(.*)"$/.exec(x.Filter ?? '');
    if (f) return { Users: people.filter((p) => p.username === f[1]).map(asUser) };
    const pg = page(people, x.PaginationToken); return { Users: pg.items.map(asUser), PaginationToken: pg.next };
  },
  'cognito.ListGroupsCommand': (i: unknown) => { const x = i as B; calls.push({ op: 'ListGroups', at: Date.now(), input: x }); const pg = page(groups, x.NextToken); return { Groups: pg.items.map((GroupName) => ({ GroupName, Description: `${GroupName} group` })), NextToken: pg.next }; },
  'cognito.ListUsersInGroupCommand': (i: unknown) => {
    const x = i as B; calls.push({ op: 'ListUsersInGroup', at: Date.now(), input: x });
    if (x.GroupName === failGroup) throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' });
    const pg = page(people.filter((p) => p.groups.includes(x.GroupName)), x.NextToken); return { Users: pg.items.map(asUser), NextToken: pg.next };
  },
  'cognito.AdminListGroupsForUserCommand': (i: unknown) => { const x = i as B; calls.push({ op: 'AdminListGroupsForUser', at: Date.now(), input: x }); return { Groups: (people.find((p) => p.username === x.Username)?.groups ?? []).map((GroupName) => ({ GroupName })) }; },
};
let s3 = makeFakeS3(BUCKET);
const install = (store: 'bucket' | 'memory' = 'bucket') => installHarness({ awsOverrides: { ...cognito, ...s3.overrides }, settings: store === 'bucket' ? { directoryS3Uri: `s3://${BUCKET}/`, directoryStore: undefined } : {} });
const op = (name: string) => calls.filter((c) => c.op === name).length;

beforeEach(() => {
  groups = ['eng', 'sales', ...Array.from({ length: 70 }, (_, k) => `team-${k}`)];
  people = Array.from({ length: 5000 }, (_, i) => ({ username: `u${i}`, email: `p${i}@example.com`, groups: [i % 3 ? 'eng' : 'sales', `team-${i % 70}`] }));
  calls.length = 0; failGroup = null; s3 = makeFakeS3(BUCKET);
  // The build paces itself with setTimeout: fake it too (setup.ts fakes only Date), and put that back after.
  vi.useRealTimers(); vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});
afterEach(() => { vi.useRealTimers(); vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date'] }); });
/** Let the fake clock run until `p` settles (the build paces itself with timers). */
const run = async <T,>(p: Promise<T>) => { let done = false; p.then(() => { done = true; }, () => { done = true; }); for (let i = 0; !done && i < 5000; i++) await vi.advanceTimersByTimeAsync(100); return p; };

describe('reading 5,000 people', () => {
  it('everyone, every group, from ListUsers + ListGroups + ListUsersInGroup: ~300 calls, none per person', async () => {
    install('memory');
    const snap = await run(buildDirectory());
    expect(snap.people).toHaveLength(5000);
    expect(snap.groups).toHaveLength(72);
    expect(snap.failedGroups).toEqual([]);
    expect(snap.people.find((p) => p.username === 'u4')!.groups).toEqual(['eng', 'team-4']);
    expect(snap.people.find((p) => p.username === 'u3')!.groups).toEqual(['sales', 'team-3']);
    expect(op('AdminListGroupsForUser')).toBe(0);
    expect(op('ListUsers')).toBe(84); // 5,000 / 60
    expect(op('ListUsersInGroup')).toBeLessThan(260);
  });
  it(`paced: never more than ${USERLIST_RPS} UserList calls (ListUsers + ListUsersInGroup) in any second (Cognito allows 30)`, async () => {
    install('memory');
    await run(buildDirectory());
    const t = calls.filter((c) => c.op === 'ListUsers' || c.op === 'ListUsersInGroup').map((c) => c.at).sort((a, b) => a - b);
    let worst = 0;
    for (let i = 0, j = 0; i < t.length; i++) { while (t[i] - t[j] >= 1000) j++; worst = Math.max(worst, i - j + 1); }
    expect(worst).toBeLessThanOrEqual(USERLIST_RPS + 1);
    expect(t.at(-1)! - t[0]).toBeLessThan(20_000); // ~300 calls at 20/s
  });
  it('a group that can\'t be read keeps its members from the copy before and is named, instead of showing nobody', async () => {
    install('memory');
    const first = await run(buildDirectory());
    failGroup = 'eng';
    const second = await run(buildDirectory(first));
    expect(second.failedGroups).toEqual(['eng']);
    expect(second.people.filter((p) => p.groups.includes('eng'))).toHaveLength(first.people.filter((p) => p.groups.includes('eng')).length);
  });
});

describe('one copy for every API instance', () => {
  it('the first read builds and stores it; another instance reads the stored copy without asking Cognito', async () => {
    install();
    expect((await run(directory())).length).toBe(5000);
    expect(s3.get('directory.json')).toBeTruthy();
    expect(s3.get('directory.lock')).toBeNull(); // the lease is released
    const before = calls.length;
    __clearCacheForTests(); // another Lambda instance: empty memory
    expect((await run(directory())).length).toBe(5000);
    expect(calls.length).toBe(before);
  });
  it('older than MAX_AGE: the page gets the older copy at once and the rebuild runs alongside (scale test: waiting for it went over 29 s)', async () => {
    install();
    await run(directory());
    vi.setSystemTime(Date.now() + MAX_AGE_MS + 1000);
    people.push({ username: 'new', email: 'new@example.com', groups: ['eng'] });
    __clearCacheForTests();
    let got: number | null = null;
    void directory().then((d) => { got = d.length; });
    await vi.advanceTimersByTimeAsync(0); // no time passes: a paced build (84+ pages) can't have finished
    expect(got).toBe(5000);
    await run(__rebuildingForTests());
    __clearCacheForTests();
    expect((await run(directory())).length).toBe(5001);
  });
  it('another instance holding the lease: this one serves the older copy and doesn\'t read Cognito', async () => {
    install();
    await run(directory());
    vi.setSystemTime(Date.now() + MAX_AGE_MS + 1000);
    s3.put('directory.lock', JSON.stringify({ until: Date.now() + 60_000 }));
    __clearCacheForTests();
    const before = calls.length;
    expect((await run(directory())).length).toBe(5000);
    await run(__rebuildingForTests());
    expect(calls.length).toBe(before);
  });
  it('a dead builder\'s lease expires and is taken over', async () => {
    install();
    await run(directory());
    vi.setSystemTime(Date.now() + MAX_AGE_MS + 1000);
    s3.put('directory.lock', JSON.stringify({ until: Date.now() - 1 }));
    people.push({ username: 'late', email: 'late@example.com', groups: [] });
    __clearCacheForTests();
    await run(directory());
    await run(__rebuildingForTests());
    __clearCacheForTests();
    expect((await run(directory())).some((p) => p.username === 'late')).toBe(true);
  });
  it('the scheduled refresh rebuilds a copy 3+ minutes old and leaves a younger one alone', async () => {
    install();
    await run(directory());
    expect(await run(refreshDirectory())).toMatchObject({ refreshed: false, reason: 'fresh' });
    vi.setSystemTime(Date.now() + 3 * 60_000 + 1000);
    expect(await run(refreshDirectory())).toMatchObject({ refreshed: true, people: 5000, groups: 72, failedGroups: [] });
  });
});

// The stack's refresher (api/src/directory-refresh.ts) has 5 minutes; the API's 29 s held ~8,000 people at most.
describe('with the stack\'s refresher', () => {
  const invokes: B[] = [];
  let onInvoke: () => void = () => {};
  const lambda = { 'lambda.InvokeCommand': (i: unknown) => { invokes.push(i as B); onInvoke(); return { StatusCode: 202 }; } };
  const installR = (extra: Record<string, (i: unknown) => unknown> = {}) => installHarness({ awsOverrides: { ...cognito, ...s3.overrides, ...lambda, ...extra }, settings: { directoryS3Uri: `s3://${BUCKET}/`, directoryStore: undefined, directoryRefreshFn: 'refresher' } });
  const payload = (i: B) => JSON.parse(Buffer.from(i.Payload as Uint8Array).toString('utf8')) as unknown;
  beforeEach(() => { invokes.length = 0; onInvoke = () => {}; __resetRefresherAskForTests(); });

  it('an old copy is served at once and the refresher is asked, not waited for; the API reads nothing from Cognito', async () => {
    install(); await run(directory());
    installR();
    vi.setSystemTime(Date.now() + MAX_AGE_MS + 1000);
    __clearCacheForTests();
    const before = calls.length;
    expect((await run(directory())).length).toBe(5000);
    expect(calls.length).toBe(before);
    expect(invokes).toHaveLength(1);
    expect(invokes[0]).toMatchObject({ FunctionName: 'refresher', InvocationType: 'Event' });
    expect(payload(invokes[0])).toEqual({ reason: 'old' });
    __clearCacheForTests(); await run(directory());
    expect(invokes).toHaveLength(1); // at most once a minute from one instance
  });
  it('no copy yet: the refresher is asked, and its copy is used as soon as it lands', async () => {
    install('memory'); const snap = await run(buildDirectory());
    installR();
    onInvoke = () => { setTimeout(() => s3.put('directory.json', JSON.stringify(snap)), 3000); };
    const before = calls.length;
    expect((await run(directory())).length).toBe(5000);
    expect(payload(invokes[0])).toEqual({ reason: 'missing' });
    expect(calls.length).toBe(before);
  });
  it('no copy after 20 s (a directory too big for one request): "still reading", then it loads once the copy lands', async () => {
    install('memory'); const snap = await run(buildDirectory());
    installR();
    const r = await run(get('/groups'));
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ pending: true, what: 'everyone in the Cognito directory for the first time' });
    s3.put('directory.json', JSON.stringify(snap)); __clearCacheForTests();
    expect((await run(get('/groups'))).status).toBe(200);
  });
  it('the refresher can\'t be asked (no permission): the API builds the copy itself, as without one', async () => {
    installR({ 'lambda.InvokeCommand': () => { throw Object.assign(new Error('not authorized to perform: lambda:InvokeFunction'), { name: 'AccessDeniedException' }); } });
    expect((await run(directory())).length).toBe(5000);
    expect(s3.get('directory.json')).toBeTruthy();
  });
  it('the refresher\'s handler rebuilds the stored copy (schedule) and logs it', async () => {
    install();
    const r = await run(refreshHandler({ source: 'aws.events', 'detail-type': 'Scheduled Event' }));
    expect(r.directory).toMatchObject({ refreshed: true, people: 5000, groups: 72 });
    expect(JSON.parse(s3.get('directory.json')!.body).people).toHaveLength(5000);
  });
});

describe('console writes show at once', () => {
  it('group membership is patched into the stored copy (every instance sees it on its next read)', async () => {
    install();
    await run(directory());
    await patchMembership('sales', ['u1'], ['u0']);
    __clearCacheForTests();
    const d = await run(directory());
    expect(d.find((p) => p.username === 'u1')!.groups).toContain('sales');
    expect(d.find((p) => p.username === 'u0')!.groups).not.toContain('sales');
  });
  it('invited, suspended, removed: those people are re-read and put in the copy', async () => {
    install();
    await run(directory());
    people.push({ username: 'invitee', email: 'invitee@example.com', groups: ['eng'] });
    people[5].enabled = false;
    people = people.filter((p) => p.username !== 'u7');
    await run(refreshPeople(['invitee', 'u5', 'u7']));
    __clearCacheForTests();
    const d = await run(directory());
    expect(d.find((p) => p.username === 'invitee')).toMatchObject({ email: 'invitee@example.com', groups: ['eng'] });
    expect(d.find((p) => p.username === 'u5')!.enabled).toBe(false);
    expect(d.some((p) => p.username === 'u7')).toBe(false);
    expect(op('AdminListGroupsForUser')).toBe(2); // only the people re-read, not everyone
  });
  it('writes that land while a build reads Cognito are kept, and the build is stored too (it used to give up)', async () => {
    install();
    await run(directory());
    vi.setSystemTime(Date.now() + 3 * 60_000 + 1000);
    people.push({ username: 'outside', email: 'outside@example.com', groups: ['eng'] }); // added in Cognito directly: only a build sees it
    // Between the build reading Cognito and storing: the console adds u1 to sales, removes u7, deletes team-5.
    s3.beforeNextPut((k) => k === 'directory.json', () => {
      const cur = JSON.parse(s3.get('directory.json')!.body) as { people: Array<{ username: string; groups: string[] }>; groups: Array<{ name: string }> };
      cur.people.find((p) => p.username === 'u1')!.groups = ['eng', 'sales', 'team-1'];
      cur.people = cur.people.filter((p) => p.username !== 'u7');
      cur.groups = cur.groups.filter((g) => g.name !== 'team-5');
      for (const p of cur.people) p.groups = p.groups.filter((g) => g !== 'team-5');
      s3.put('directory.json', JSON.stringify(cur));
    });
    expect(await run(refreshDirectory())).toMatchObject({ refreshed: true });
    const stored = JSON.parse(s3.get('directory.json')!.body) as { people: Array<{ username: string; groups: string[] }>; groups: Array<{ name: string }> };
    expect(stored.people.find((p) => p.username === 'u1')!.groups).toContain('sales');
    expect(stored.people.some((p) => p.username === 'u7')).toBe(false);
    expect(stored.groups.some((g) => g.name === 'team-5')).toBe(false);
    expect(stored.people.some((p) => p.groups.includes('team-5'))).toBe(false);
    expect(stored.people.some((p) => p.username === 'outside')).toBe(true);
    expect(stored.people).toHaveLength(5000); // 5,001 read, u7 removed
  });
});
