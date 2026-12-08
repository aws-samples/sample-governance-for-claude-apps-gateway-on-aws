// Console access management: the admin grants and removes VIEW access; admin can't be granted or removed from
// the console; invites can't carry console groups; every change hits exactly the expected Cognito calls.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dispatch } from '../../src/router.js';
import type { Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';

type B = Record<string, any>;
const ADMIN = 'admin@example.com';
const calls: Array<{ cmd: string; input: B }> = [];
// username → { email, groups }
let people: Record<string, { email: string; groups: string[] }> = {};
const overrides = {
  'cognito.ListUsersCommand': (input: unknown) => {
    const f = String((input as B).Filter ?? '');
    const byEmail = /email = "([^"]+)"/.exec(f);
    if (byEmail) {
      const hit = Object.entries(people).find(([, p]) => p.email === byEmail[1]);
      return { Users: hit ? [{ Username: hit[0], UserStatus: 'CONFIRMED', Enabled: true, Attributes: [{ Name: 'email', Value: hit[1].email }] }] : [] };
    }
    const m = /username = "([^"]+)"/.exec(f);
    if (!m) return undefined;
    const p = people[m[1]];
    return { Users: p ? [{ Username: m[1], UserStatus: 'CONFIRMED', Enabled: true, Attributes: [{ Name: 'email', Value: p.email }] }] : [] };
  },
  'cognito.AdminListGroupsForUserCommand': (input: unknown) => ({ Groups: (people[(input as B).Username]?.groups ?? []).map((GroupName) => ({ GroupName })) }),
  'cognito.ListGroupsCommand': () => ({ Groups: ['console-admins', 'console-viewers', 'eng'].map((GroupName) => ({ GroupName })) }),
  'cognito.AdminCreateUserCommand': (input: unknown) => {
    const email = String((input as B).Username); calls.push({ cmd: 'Create', input: input as B });
    people[`new-${email}`] = { email, groups: [] }; return { User: { Username: `new-${email}` } };
  },
  'cognito.AdminAddUserToGroupCommand': (input: unknown) => { calls.push({ cmd: 'Add', input: input as B }); people[(input as B).Username].groups.push((input as B).GroupName); return {}; },
  'cognito.AdminRemoveUserFromGroupCommand': (input: unknown) => {
    calls.push({ cmd: 'Remove', input: input as B });
    const p = people[(input as B).Username]; p.groups = p.groups.filter((g) => g !== (input as B).GroupName); return {};
  },
};
const as = (email: string, groups: string[]) => ({ email, 'cognito:username': `caller-${email}`, 'cognito:groups': groups });
const ADMIN_CLAIMS = as(ADMIN, ['console-admins']);
const call = (method: string, path: string, claims: Record<string, unknown> = ADMIN_CLAIMS, body?: unknown) =>
  dispatch({ method, path, query: {}, headers: {} as Req['headers'], viewerIp: null, claims, body }) as Promise<{ status: number; body: B }>;

beforeEach(() => {
  calls.length = 0;
  people = {
    'u-admin': { email: ADMIN, groups: ['console-admins'] },
    'u-app': { email: 'app@example.com', groups: ['eng'] },
    'u-view': { email: 'view@example.com', groups: ['console-viewers'] },
    'u-stray': { email: 'stray@example.com', groups: ['console-admins'] },
  };
  process.env.CONSOLE_ONBOARDING = 'on';
  installHarness({ awsOverrides: overrides, settings: { consoleAdminEmail: ADMIN } });
});
afterEach(() => { delete process.env.CONSOLE_ONBOARDING; });

describe('GET /me', () => {
  it('reports the role and who the admin is', async () => {
    expect((await call('GET', '/me')).body).toMatchObject({ role: 'admin', email: ADMIN, adminEmail: ADMIN, viewerGroup: 'console-viewers' });
    expect((await call('GET', '/me', as('view@example.com', ['console-viewers']))).body).toMatchObject({ role: 'viewer' });
    expect((await call('GET', '/me', as('app@example.com', ['eng']))).status).toBe(403);
  });
});

describe('PUT /people/:username/console-access', () => {
  it('grants view access by adding the viewer group, and removes it again', async () => {
    const g = await call('PUT', '/people/u-app/console-access', ADMIN_CLAIMS, { access: 'viewer' });
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ username: 'u-app', access: 'viewer' });
    expect(calls).toEqual([{ cmd: 'Add', input: { UserPoolId: expect.any(String), Username: 'u-app', GroupName: 'console-viewers' } }]);
    calls.length = 0;
    const r = await call('PUT', '/people/u-app/console-access', ADMIN_CLAIMS, { access: 'none' });
    expect(r.body).toMatchObject({ access: null });
    expect(calls.map((c) => [c.cmd, c.input.GroupName])).toEqual([['Remove', 'console-viewers']]);
  });
  it('is a no-op when the person already has that access', async () => {
    expect((await call('PUT', '/people/u-view/console-access', ADMIN_CLAIMS, { access: 'viewer' })).status).toBe(200);
    expect(calls).toEqual([]);
  });
  it('never makes anyone admin, and never changes the admin', async () => {
    expect((await call('PUT', '/people/u-app/console-access', ADMIN_CLAIMS, { access: 'admin' })).status).toBe(400);
    const r = await call('PUT', '/people/u-admin/console-access', ADMIN_CLAIMS, { access: 'none' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('is_admin');
    expect(calls).toEqual([]);
  });
  it('removing a stray admin-group member takes them out of the admin group too', async () => {
    await call('PUT', '/people/u-stray/console-access', ADMIN_CLAIMS, { access: 'none' });
    expect(calls.map((c) => [c.cmd, c.input.GroupName])).toEqual([['Remove', 'console-admins']]);
  });
  it('is refused for viewers and for stray admin-group members', async () => {
    expect((await call('PUT', '/people/u-app/console-access', as('view@example.com', ['console-viewers']), { access: 'viewer' })).body.error).toBe('view_only');
    expect((await call('PUT', '/people/u-app/console-access', as('stray@example.com', ['console-admins']), { access: 'viewer' })).body.error).toBe('view_only');
    expect(calls).toEqual([]);
  });
  it('404s for an unknown person and explains a missing viewer group', async () => {
    expect((await call('PUT', '/people/nobody/console-access', ADMIN_CLAIMS, { access: 'viewer' })).status).toBe(404);
    installHarness({ settings: { consoleAdminEmail: ADMIN }, awsOverrides: { ...overrides, 'cognito.AdminAddUserToGroupCommand': () => { const e = new Error('Group not found'); e.name = 'ResourceNotFoundException'; throw e; } } });
    const r = await call('PUT', '/people/u-app/console-access', ADMIN_CLAIMS, { access: 'viewer' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('group_missing');
  });
  it('is not served when people management is off for the deploy', async () => {
    delete process.env.CONSOLE_ONBOARDING;
    expect((await call('PUT', '/people/u-app/console-access', ADMIN_CLAIMS, { access: 'viewer' })).status).toBe(405);
  });
});

describe('invites and Admin Center groups', () => {
  it('refuses Admin Center groups in an invitation', async () => {
    for (const g of ['console-admins', 'console-viewers']) {
      const r = await call('POST', '/people/invite', ADMIN_CLAIMS, { emails: ['n@example.com'], groups: [g], dryRun: false });
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/can't grant Admin Center access/);
    }
    expect(calls).toEqual([]);
  });
  it('/onboarding is writable for the admin only', async () => {
    expect((await call('GET', '/onboarding')).body.writable).toBe(true);
    expect((await call('GET', '/onboarding', as('view@example.com', ['console-viewers']))).body.writable).toBe(false);
  });
  it('an invite can give the new people view-only access, and nothing more', async () => {
    const dry = await call('POST', '/people/invite', ADMIN_CLAIMS, { emails: ['n@example.com', 'app@example.com'], consoleAccess: 'viewer', dryRun: true });
    expect(dry.body.rows.map((r: B) => [r.outcome, r.message])).toEqual([
      ['ready', 'Will be invited, with view-only Admin Center access.'],
      ['exists', expect.stringContaining("Admin Center access isn't changed here")],
    ]);
    expect(calls).toEqual([]);
    const r = await call('POST', '/people/invite', ADMIN_CLAIMS, { emails: ['n@example.com', 'app@example.com'], consoleAccess: 'viewer', dryRun: false });
    expect(r.body.consoleAccess).toBe('viewer');
    expect(r.body.rows[0]).toMatchObject({ outcome: 'invited', message: expect.stringContaining('View-only Admin Center access') });
    expect(calls.map((c) => [c.cmd, c.input.Username, c.input.GroupName])).toEqual([['Create', 'n@example.com', undefined], ['Add', 'new-n@example.com', 'console-viewers']]);
    expect(people['u-app'].groups).toEqual(['eng']); // existing people keep their access
    expect((await call('POST', '/people/invite', ADMIN_CLAIMS, { emails: ['z@example.com'], consoleAccess: 'admin', dryRun: false })).status).toBe(400);
  });
});
