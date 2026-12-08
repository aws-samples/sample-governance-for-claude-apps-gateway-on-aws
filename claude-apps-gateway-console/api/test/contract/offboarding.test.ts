// Offboarding: Suspend (reversible) → Remove (permanent), Restore, Revoke invite. Checks the exact Cognito calls,
// the $0 cap and its restore, the record kept in the config bucket, and the guards (admin seat, self, wrong state).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/router.js';
import type { Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { __clearCacheForTests } from '../../src/core/cache.js';

type B = Record<string, any>;
const ADMIN = 'admin@example.com';
interface P { sub: string; email: string; groups: string[]; enabled: boolean; status: string }
let people: Record<string, P> = {};
const calls: string[] = [];
const objects = new Map<string, string>();
let caps: Array<{ id: string; scope: { type: string; user_id?: string }; amount: string | null; period: string }> = [];
let failSignOut = false;
let failCap = false;
let failDelete = false;
let failPut: number | null = null; // fail the nth PutObject
let puts = 0;
let n = 0;

const userOut = (username: string, p: P) => ({ Username: username, UserStatus: p.status, Enabled: p.enabled, UserCreateDate: new Date('2026-09-01T00:00:00Z'), Attributes: [{ Name: 'email', Value: p.email }, { Name: 'sub', Value: p.sub }] });
const who = (i: unknown) => String((i as B).Username);
const overrides = {
  'cognito.ListUsersCommand': (input: unknown) => {
    const m = /username = "([^"]+)"/.exec(String((input as B).Filter ?? ''));
    if (!m) return { Users: Object.entries(people).map(([u, p]) => userOut(u, p)) };
    return { Users: people[m[1]] ? [userOut(m[1], people[m[1]])] : [] };
  },
  'cognito.AdminListGroupsForUserCommand': (i: unknown) => ({ Groups: (people[who(i)]?.groups ?? []).map((GroupName) => ({ GroupName })) }),
  'cognito.ListGroupsCommand': () => ({ Groups: [] }),
  'cognito.AdminDisableUserCommand': (i: unknown) => { calls.push(`disable ${who(i)}`); people[who(i)].enabled = false; return {}; },
  'cognito.AdminEnableUserCommand': (i: unknown) => { calls.push(`enable ${who(i)}`); people[who(i)].enabled = true; return {}; },
  'cognito.AdminUserGlobalSignOutCommand': (i: unknown) => { calls.push(`signout ${who(i)}`); if (failSignOut) throw Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }); return {}; },
  'cognito.AdminDeleteUserCommand': (i: unknown) => { calls.push(`delete ${who(i)}`); if (failDelete) throw new Error('Cognito unavailable'); delete people[who(i)]; return {}; },
  'cognito.AdminRemoveUserFromGroupCommand': (i: unknown) => { calls.push(`ungroup ${who(i)} ${(i as B).GroupName}`); const p = people[who(i)]; p.groups = p.groups.filter((g) => g !== (i as B).GroupName); return {}; },
  'cognito.AdminAddUserToGroupCommand': (i: unknown) => { calls.push(`group ${who(i)} ${(i as B).GroupName}`); people[who(i)].groups.push((i as B).GroupName); return {}; },
  'secrets.GetSecretValueCommand': (i: unknown) => ({ SecretString: (i as B).SecretId.endsWith('write-key') ? 'WRITE' : 'READ' }),
  's3.GetObjectCommand': (i: unknown) => {
    const k = (i as B).Key as string;
    if (!k.startsWith('console/')) return undefined;
    if (!objects.has(k)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    return { Body: { transformToString: async () => objects.get(k)! } };
  },
  's3.PutObjectCommand': (i: unknown) => { if (++puts === failPut) throw new Error('SlowDown'); objects.set((i as B).Key, String((i as B).Body)); return {}; },
  's3.ListObjectsV2Command': (i: unknown) => ({ Contents: [...objects.keys()].filter((k) => k.startsWith((i as B).Prefix)).map((Key) => ({ Key })), IsTruncated: false }),
};

function adminApi(url: string, init?: RequestInit): Response | undefined {
  const u = new URL(url); const method = init?.method ?? 'GET';
  if (!u.pathname.startsWith('/v1/organizations/spend_limits')) return undefined;
  if (u.pathname.endsWith('/effective')) {
    // Like the gateway: the cap that applies is the one in the caps list right now (a suspension's $0 included).
    const users = u.searchParams.getAll('user_ids[]');
    const row = (user: string) => { const own = caps.find((c) => c.scope.user_id === user && c.period === 'monthly'); return { scope: { type: 'user', user_id: user }, actor: { email_address: null, name: null }, groups: [], period: 'monthly', period_to_date_spend: '2869', amount: own ? own.amount : null, source: own ? { type: 'user', user_id: user } : null, spend_limit_id: own?.id ?? null }; };
    return Response.json({ data: users.map(row), has_more: false });
  }
  if (method === 'GET') return Response.json({ data: caps, has_more: false });
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (method === 'POST') {
    calls.push(`cap ${body.scope.user_id} ${body.amount}`);
    if (failCap) return Response.json({ error: { type: 'api_error', message: 'boom' } }, { status: 500 });
    caps = caps.filter((c) => !(c.scope.user_id === body.scope.user_id && c.period === body.period));
    caps.push({ id: `spl_${++n}`, ...body }); return Response.json(caps.at(-1));
  }
  if (method === 'DELETE') { const id = u.pathname.split('/').pop(); const c = caps.find((x) => x.id === id); calls.push(`uncap ${c?.scope.user_id}`); caps = caps.filter((x) => x.id !== id); return Response.json({ id }); }
  return undefined;
}

const as = (email: string, username: string, groups: string[]) => ({ email, 'cognito:username': username, 'cognito:groups': groups });
const ADMIN_CLAIMS = as(ADMIN, 'u-admin', ['console-admins']);
const call = (method: string, path: string, body?: unknown, claims: Record<string, unknown> = ADMIN_CLAIMS) =>
  dispatch({ method, path, query: {}, headers: {} as Req['headers'], viewerIp: null, claims, body }) as Promise<{ status: number; body: B }>;
const record = (sub: string) => JSON.parse(objects.get(`console/people/${sub}.json`) ?? 'null');

beforeEach(() => {
  calls.length = 0; objects.clear(); failSignOut = false; failCap = false; failDelete = false; failPut = null; puts = 0; n = 0;
  people = {
    'u-admin': { sub: 'sub-admin-1', email: ADMIN, groups: ['console-admins'], enabled: true, status: 'CONFIRMED' },
    'u-dev': { sub: 'sub-dev-0001', email: 'dev@example.com', groups: ['eng', 'console-viewers'], enabled: true, status: 'CONFIRMED' },
    'u-new': { sub: 'sub-new-0001', email: 'new@example.com', groups: [], enabled: true, status: 'FORCE_CHANGE_PASSWORD' },
  };
  caps = [{ id: 'spl_dev', scope: { type: 'user', user_id: 'sub-dev-0001' }, amount: '2000', period: 'monthly' }, { id: 'spl_new', scope: { type: 'user', user_id: 'sub-new-0001' }, amount: '1000', period: 'monthly' }];
  process.env.CONSOLE_ONBOARDING = 'on';
  const h = installHarness({ awsOverrides: overrides, settings: { consoleAdminEmail: ADMIN }, insights: async () => [] });
  const base = h.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => adminApi(String(url), init) ?? base(url, init)));
});
afterEach(() => { delete process.env.CONSOLE_ONBOARDING; delete process.env.CONSOLE_AUDIT_LOG_RETENTION_DAYS; vi.unstubAllGlobals(); });

describe('suspend', () => {
  it('turns sign-in off, signs out, sets a $0 cap, removes console access, and keeps app groups', async () => {
    const r = await call('POST', '/people/u-dev/suspend', { reason: 'left_company', note: 'Last day Friday' });
    expect(r.status).toBe(200);
    expect(calls).toEqual(['disable u-dev', 'signout u-dev', 'cap sub-dev-0001 0', 'ungroup u-dev console-viewers']);
    expect(r.body.steps.every((s: B) => s.ok)).toBe(true);
    expect(people['u-dev'].groups).toEqual(['eng']);
    const rec = record('sub-dev-0001');
    expect(rec).toMatchObject({ state: 'suspended', email: 'dev@example.com', priorMonthlyCapCents: '2000', consoleRole: 'viewer', groups: ['eng', 'console-viewers'], spendAtOffboard: { spendUsd: 28.69, capUsd: 20 } });
    expect(rec.history).toHaveLength(1);
    expect(rec.history[0]).toMatchObject({ action: 'suspended', by: ADMIN, reason: 'left_company', note: 'Last day Friday' });
  });
  it('keeps going when one step fails and reports it', async () => {
    failSignOut = true;
    const r = await call('POST', '/people/u-dev/suspend', {});
    expect(r.status).toBe(200);
    expect(calls).toEqual(['disable u-dev', 'signout u-dev', 'cap sub-dev-0001 0', 'ungroup u-dev console-viewers']);
    expect(r.body.steps.find((s: B) => s.step === 'sessions')).toMatchObject({ ok: false, message: 'throttled' });
    expect(record('sub-dev-0001').history[0].steps.find((s: B) => s.step === 'sessions').ok).toBe(false);
  });
  it('refuses the admin seat, the caller, pending invites, and people already suspended', async () => {
    expect((await call('POST', '/people/u-admin/suspend', {})).body.error).toBe('is_admin');
    people['u-other'] = { sub: 'sub-other-01', email: 'other@example.com', groups: ['console-viewers'], enabled: true, status: 'CONFIRMED' };
    expect((await call('POST', '/people/u-new/suspend', {})).body.error).toBe('invite_pending');
    await call('POST', '/people/u-dev/suspend', {});
    expect((await call('POST', '/people/u-dev/suspend', {})).body.error).toBe('already_suspended');
    calls.length = 0;
    // a viewer can't call it at all; the router refuses before the route runs
    expect((await call('POST', '/people/u-other/suspend', {}, as('view@example.com', 'u-view', ['console-viewers']))).body.error).toBe('view_only');
    expect(calls).toEqual([]);
  });
  it('validates reason and note', async () => {
    expect((await call('POST', '/people/u-dev/suspend', { reason: 'fired' })).status).toBe(400);
    expect((await call('POST', '/people/u-dev/suspend', { note: 'x'.repeat(501) })).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe('restore', () => {
  it('turns sign-in back on, puts the old cap back, and returns view access', async () => {
    await call('POST', '/people/u-dev/suspend', {});
    calls.length = 0;
    const r = await call('POST', '/people/u-dev/restore', { note: 'Came back' });
    expect(r.status).toBe(200);
    expect(calls).toEqual(['enable u-dev', 'cap sub-dev-0001 2000', 'group u-dev console-viewers']);
    expect(record('sub-dev-0001')).toMatchObject({ state: 'active' });
    expect(record('sub-dev-0001').history.map((h: B) => h.action)).toEqual(['suspended', 'restored']);
  });
  it('removes the $0 cap when they had no cap of their own', async () => {
    caps = caps.filter((c) => c.id !== 'spl_dev');
    await call('POST', '/people/u-dev/suspend', {});
    expect(record('sub-dev-0001').priorMonthlyCapCents).toBeNull();
    calls.length = 0;
    await call('POST', '/people/u-dev/restore', {});
    expect(calls).toEqual(['enable u-dev', 'uncap sub-dev-0001', 'group u-dev console-viewers']);
  });
  it('without a record, only lifts a $0 cap', async () => {
    people['u-dev'].enabled = false; caps[0].amount = '0';
    const r = await call('POST', '/people/u-dev/restore', {});
    expect(calls).toEqual(['enable u-dev', 'uncap sub-dev-0001']);
    expect(r.body.steps[1].message).toMatch(/earlier cap is unknown/);
  });
  it('refuses people who are not suspended', async () => {
    expect((await call('POST', '/people/u-dev/restore', {})).body.error).toBe('not_suspended');
  });
  it('a failed cap step leaves the record suspended (drift), and Restore again finishes it', async () => {
    await call('POST', '/people/u-dev/suspend', {});
    failCap = true;
    const r = await call('POST', '/people/u-dev/restore', {});
    expect(r.body.state).toBe('suspended');
    expect(record('sub-dev-0001').state).toBe('suspended');
    expect(people['u-dev'].enabled).toBe(true);
    failCap = false; calls.length = 0;
    const again = await call('POST', '/people/u-dev/restore', {});
    expect(again.body.state).toBe('active');
    expect(calls).toEqual(['cap sub-dev-0001 2000', 'group u-dev console-viewers']);
    expect(record('sub-dev-0001').state).toBe('active');
  });
});

describe('remove permanently', () => {
  it('only works on suspended people, writes the record first, then deletes the user and keeps the $0 cap', async () => {
    expect((await call('POST', '/people/u-dev/remove', {})).body.error).toBe('not_suspended');
    await call('POST', '/people/u-dev/suspend', { reason: 'left_company' });
    calls.length = 0;
    const r = await call('POST', '/people/u-dev/remove', { reason: 'left_company', note: 'Laptop returned' });
    expect(r.status).toBe(200);
    expect(calls).toEqual(['delete u-dev']);
    expect(people['u-dev']).toBeUndefined();
    expect(caps.find((c) => c.scope.user_id === 'sub-dev-0001')?.amount).toBe('0');
    const rec = record('sub-dev-0001');
    expect(rec).toMatchObject({ state: 'removed', email: 'dev@example.com' });
    expect(rec.history.map((h: B) => h.action)).toEqual(['suspended', 'removed']);
  });
  it('refuses a sign-in turned off outside the console until Suspend finishes it, then removes', async () => {
    people['u-dev'].enabled = false; // disabled in Cognito directly: their own cap is still $20
    const r = await call('POST', '/people/u-dev/remove', {});
    expect(r).toMatchObject({ status: 409, body: { error: 'suspend_unfinished' } });
    expect(calls).toEqual([]);
    expect(people['u-dev']).toBeDefined();
    await call('POST', '/people/u-dev/suspend', {});
    calls.length = 0;
    expect((await call('POST', '/people/u-dev/remove', {})).status).toBe(200);
    expect(calls).toEqual(['delete u-dev']);
  });
  it('refuses a suspension whose $0 cap step failed', async () => {
    failCap = true;
    await call('POST', '/people/u-dev/suspend', {});
    failCap = false; calls.length = 0;
    expect((await call('POST', '/people/u-dev/remove', {})).body.error).toBe('suspend_unfinished');
    expect(calls).toEqual([]);
  });
  it('accepts a sign-in turned off outside the console when their own cap is already $0', async () => {
    people['u-dev'].enabled = false; caps[0].amount = '0';
    expect((await call('POST', '/people/u-dev/remove', {})).status).toBe(200);
    expect(calls).toEqual(['delete u-dev']);
  });
  it('the record keeps a removed person labelled on the person page and in the offboarding list', async () => {
    await call('POST', '/people/u-dev/suspend', {});
    await call('POST', '/people/u-dev/remove', {});
    const list = await call('GET', '/people/offboarding');
    expect(list.body.records).toEqual([expect.objectContaining({ sub: 'sub-dev-0001', email: 'dev@example.com', state: 'removed', removedBy: ADMIN })]);
    const page = await call('GET', '/users/sub-dev-0001');
    expect(page.status).toBe(200);
    expect(page.body.user).toMatchObject({ email: 'dev@example.com', status: 'NOT_IN_DIRECTORY', offboarding: { state: 'removed' } });
  });
});

describe('revoke invite', () => {
  it('deletes an invite nobody accepted and its invite-time cap', async () => {
    const r = await call('POST', '/people/u-new/revoke-invite', { note: 'Typo in the address' });
    expect(r.status).toBe(200);
    expect(calls).toEqual(['delete u-new', 'uncap sub-new-0001']);
    expect(record('sub-new-0001')).toMatchObject({ state: 'invite_revoked', email: 'new@example.com' });
  });
  it('a delete that fails changes nothing: no record says the invite was revoked', async () => {
    failDelete = true;
    const r = await call('POST', '/people/u-new/revoke-invite', {});
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(record('sub-new-0001')).toBeNull();
    expect(caps.find((c) => c.scope.user_id === 'sub-new-0001')?.amount).toBe('1000');
  });
  it('refuses people who accepted', async () => {
    expect((await call('POST', '/people/u-dev/revoke-invite', {})).body.error).toBe('invite_accepted');
    expect(calls).toEqual([]);
  });
});

describe('one definition of suspended (access)', () => {
  const accessOf = async (sub: string) => (await call('GET', '/users')).body.users.find((u: B) => u.sub === sub)?.access;
  it('labels every state, and the person page agrees with the list', async () => {
    expect(await accessOf('sub-dev-0001')).toBe('active');
    expect(await accessOf('sub-new-0001')).toBe('invited');
    await call('POST', '/people/u-dev/suspend', {});
    expect(await accessOf('sub-dev-0001')).toBe('suspended');
    expect((await call('GET', '/users/sub-dev-0001')).body.user.access).toBe('suspended');
    // turned back on outside the console (the directory is cached for a few minutes)
    people['u-dev'].enabled = true;
    __clearCacheForTests();
    expect(await accessOf('sub-dev-0001')).toBe('drift');
  });
  it('sign-in turned off outside the console is "signin_off" until Suspend finishes it', async () => {
    people['u-dev'].enabled = false;
    expect(await accessOf('sub-dev-0001')).toBe('signin_off');
    const r = await call('POST', '/people/u-dev/suspend', { reason: 'security' });
    expect(r.status).toBe(200);
    expect(calls).toEqual(['signout u-dev', 'cap sub-dev-0001 0', 'ungroup u-dev console-viewers']);
    expect(r.body.steps[0]).toMatchObject({ step: 'sign_in', ok: true, message: 'Sign-in was already off.' });
    expect(record('sub-dev-0001')).toMatchObject({ state: 'suspended', priorMonthlyCapCents: '2000', consoleRole: 'viewer' });
    expect(await accessOf('sub-dev-0001')).toBe('suspended');
  });
  it('a suspension whose $0 cap failed is "suspend_incomplete"; suspending again finishes it and keeps the saved cap', async () => {
    failCap = true;
    const r = await call('POST', '/people/u-dev/suspend', {});
    expect(r.body.steps.find((s: B) => s.step === 'cap').ok).toBe(false);
    expect(await accessOf('sub-dev-0001')).toBe('suspend_incomplete');
    failCap = false; calls.length = 0;
    const again = await call('POST', '/people/u-dev/suspend', {});
    expect(again.status).toBe(200);
    expect(calls).toEqual(['signout u-dev', 'cap sub-dev-0001 0']);
    const rec = record('sub-dev-0001');
    expect(rec).toMatchObject({ priorMonthlyCapCents: '2000', consoleRole: 'viewer', groups: ['eng', 'console-viewers'] });
    expect(rec.history.map((h: B) => h.action)).toEqual(['suspended', 'suspended']);
    expect(await accessOf('sub-dev-0001')).toBe('suspended');
    // Restore still puts the original cap and console access back
    calls.length = 0;
    await call('POST', '/people/u-dev/restore', {});
    expect(calls).toEqual(['enable u-dev', 'cap sub-dev-0001 2000', 'group u-dev console-viewers']);
  });
  it('suspending again after sign-in was turned back on never saves the $0 as their old cap', async () => {
    await call('POST', '/people/u-dev/suspend', {});
    people['u-dev'].enabled = true;
    await call('POST', '/people/u-dev/suspend', {});
    expect(record('sub-dev-0001').priorMonthlyCapCents).toBe('2000');
  });
  it('Restore finishes a drift: sign-in already on, cap and console access back, record active', async () => {
    await call('POST', '/people/u-dev/suspend', {});
    people['u-dev'].enabled = true;
    calls.length = 0;
    const r = await call('POST', '/people/u-dev/restore', {});
    expect(r.status).toBe(200);
    expect(calls).toEqual(['cap sub-dev-0001 2000', 'group u-dev console-viewers']);
    expect(r.body.steps[0].message).toBe('Sign-in was already on.');
    expect(record('sub-dev-0001').state).toBe('active');
    expect(await accessOf('sub-dev-0001')).toBe('active');
  });
  it('says when the last record save fails instead of dropping it', async () => {
    failPut = 2;
    const r = await call('POST', '/people/u-dev/suspend', {});
    expect(r.status).toBe(200);
    expect(r.body.steps.at(-1)).toMatchObject({ step: 'record', ok: false });
  });
});

describe('GET /people/offboarding', () => {
  it('reports the audit log retention the deploy set', async () => {
    expect((await call('GET', '/people/offboarding')).body).toMatchObject({ records: [], auditRetentionDays: 365, reasons: ['left_company', 'role_change', 'security', 'other'] });
    process.env.CONSOLE_AUDIT_LOG_RETENTION_DAYS = '731';
    expect((await call('GET', '/people/offboarding')).body.auditRetentionDays).toBe(731);
    process.env.CONSOLE_AUDIT_LOG_RETENTION_DAYS = 'never';
    expect((await call('GET', '/people/offboarding')).body.auditRetentionDays).toBeNull();
  });
  it('is not served when people management is off', async () => {
    delete process.env.CONSOLE_ONBOARDING;
    expect((await call('POST', '/people/u-dev/suspend', {})).status).toBe(405);
  });
});
