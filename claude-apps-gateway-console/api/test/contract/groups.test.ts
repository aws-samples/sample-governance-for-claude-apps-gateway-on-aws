// Groups and caps by scope and period, through a fake Cognito pool and a fake
// gateway admin API that upserts on (scope, period) like gateway 2.1.274.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dispatch } from '../../src/router.js';
import { handler } from '../../src/handler.js';
import { type Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { mkdir } from 'node:fs/promises';

type B = Record<string, any>;
const POOL = 'us-east-1_EXAMPLE61';
const ADMIN = 'admin@example.com';
const claimsOf = (email: string, groups: string[]) => ({ email, 'cognito:username': `u-${email}`, 'cognito:groups': groups });
const ADMIN_CLAIMS = claimsOf(ADMIN, ['console-admins']);
const call = (method: string, p: string, opts: { body?: unknown; query?: Record<string, string>; claims?: Record<string, unknown> } = {}) =>
  dispatch({ method, path: p, query: opts.query ?? {}, headers: { 'x-console-session': 't' } as Req['headers'], viewerIp: null, claims: opts.claims ?? ADMIN_CLAIMS, body: opts.body }) as Promise<{ status: number; body: B }>;

// Fake pool: people and groups, mutated by the group commands.
let people: Array<{ username: string; sub: string; email: string; groups: string[]; enabled?: boolean }> = [];
let groups: Array<{ GroupName: string; Description?: string }> = [];
const cmds: string[] = [];
// Fake admin API.
let caps: Array<{ id: string; type: 'spend_limit'; scope: B; amount: string | null; period: string }> = [];
let spend: Record<string, number> = {};
const sent: Array<{ method: string; path: string; body?: B }> = [];
function adminApi(url: string, init?: RequestInit) {
  const u = new URL(url); const method = init?.method ?? 'GET';
  if (!u.pathname.startsWith('/v1/organizations/spend_limits')) return undefined;
  if (method === 'GET' && u.pathname.endsWith('/effective')) {
    const period = u.searchParams.get('period[]');
    // Like the gateway: by id it answers for anyone; a person's own cap is the one that applies (a $0 suspension too).
    const ids = u.searchParams.getAll('user_ids[]');
    const subs = ids.length ? ids : Object.keys(spend);
    return Response.json({ data: subs.map((sub) => { const own = caps.find((c) => c.scope.type === 'user' && c.scope.user_id === sub && c.period === period); return { scope: { type: 'user', user_id: sub }, groups: [], actor: { type: 'user_actor', user_id: sub, name: null, email_address: null, deleted: false }, amount: own?.amount ?? null, currency: 'USD', period, source: own ? { type: 'user', user_id: sub } : null, spend_limit_id: own?.id ?? null, period_to_date_spend: String(Math.round((spend[sub] ?? 0) * 100)) }; }), has_more: false });
  }
  if (method === 'GET') return Response.json({ data: caps, has_more: false });
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  sent.push({ method, path: u.pathname, body });
  if (method === 'POST') {
    const key = (s: B) => `${s.type}|${s.user_id ?? s.rbac_group_id ?? ''}`;
    const existing = caps.find((c) => key(c.scope) === key(body.scope) && c.period === body.period);
    if (existing) { existing.amount = body.amount; return Response.json(existing); }
    const c = { id: `spl_${caps.length + 1}`, type: 'spend_limit' as const, ...body }; caps.push(c); return Response.json(c);
  }
  if (method === 'DELETE') { const id = u.pathname.split('/').pop(); caps = caps.filter((c) => c.id !== id); return Response.json({ type: 'spend_limit_deleted', id }); }
  return undefined;
}
const B_ = (x: unknown) => x as B;
const cognito = {
  'cognito.ListUsersCommand': () => ({ Users: people.map((p) => ({ Username: p.username, Attributes: [{ Name: 'sub', Value: p.sub }, { Name: 'email', Value: p.email }], UserStatus: 'CONFIRMED', Enabled: p.enabled !== false })) }),
  'cognito.AdminListGroupsForUserCommand': (i: unknown) => ({ Groups: (people.find((p) => p.username === B_(i).Username)?.groups ?? []).map((g) => ({ GroupName: g })) }),
  'cognito.ListGroupsCommand': () => ({ Groups: groups }),
  'cognito.CreateGroupCommand': (i: unknown) => {
    cmds.push(`create ${B_(i).GroupName}`);
    if (groups.some((g) => g.GroupName === B_(i).GroupName)) { const e = new Error('exists'); e.name = 'GroupExistsException'; throw e; }
    groups.push({ GroupName: B_(i).GroupName, Description: B_(i).Description }); return {};
  },
  'cognito.DeleteGroupCommand': (i: unknown) => { cmds.push(`delete ${B_(i).GroupName}`); groups = groups.filter((g) => g.GroupName !== B_(i).GroupName); for (const p of people) p.groups = p.groups.filter((g) => g !== B_(i).GroupName); return {}; },
  'cognito.AdminAddUserToGroupCommand': (i: unknown) => {
    const p = people.find((x) => x.username === B_(i).Username);
    if (!p) { const e = new Error('User does not exist.'); e.name = 'UserNotFoundException'; throw e; }
    cmds.push(`add ${p.username} ${B_(i).GroupName}`); if (!p.groups.includes(B_(i).GroupName)) p.groups.push(B_(i).GroupName); return {};
  },
  'cognito.AdminRemoveUserFromGroupCommand': (i: unknown) => { const p = people.find((x) => x.username === B_(i).Username)!; cmds.push(`remove ${p.username} ${B_(i).GroupName}`); p.groups = p.groups.filter((g) => g !== B_(i).GroupName); return {}; },
  'secrets.GetSecretValueCommand': (i: unknown) => ({ SecretString: B_(i).SecretId.endsWith('write-key') ? 'WRITE' : 'READ' }),
  'logs.StartQueryCommand': () => ({ queryId: 'q' }),
  'logs.GetQueryResultsCommand': () => ({ status: 'Complete', results: [] }),
  's3.GetObjectCommand': (i: unknown) => { if (String(B_(i).Key).startsWith('console/')) { const e = new Error('nope'); e.name = 'NoSuchKey'; throw e; } return undefined; },
};

let dir = '';
async function setup(yaml: (t: string) => string) {
  dir = await mkdtemp(path.join(os.tmpdir(), 'console-groups-'));
  const configFile = path.join(dir, 'gateway.yaml');
  await writeFile(configFile, yaml(await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8')));
  // Offboarding records from a local folder (no S3), so a test can mark someone suspended.
  const h = installHarness({ awsOverrides: cognito, settings: { configFile, consoleAdminEmail: ADMIN, cognitoUserPoolId: POOL, configS3Uri: undefined, localDir: path.join(dir, '.local') } });
  const base = h.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => adminApi(String(url), init) ?? base(url, init)));
}
// Directory mode: the claim is cognito:groups, a "Testers" policy for gw-test sits above the base.
const directoryMode = (t: string) => t
  .replace('  scopes: [openid, email, profile]', '  scopes: [openid, email, profile]\n  groups_claim: cognito:groups')
  .replace(/\n    - match: \{\}/, '\n    # name: Testers\n    - match: { groups: [gw-test] }\n      desktop: { banner: { enabled: true, text: Testers } }\n    - match: {}');

beforeEach(async () => {
  people = [
    { username: 'u1', sub: 'sub-0001', email: 'a@example.com', groups: ['gw-test'] },
    { username: 'u2', sub: 'sub-0002', email: 'b@example.com', groups: [] },
    { username: 'u3', sub: 'sub-0003', email: 'admin@example.com', groups: ['console-admins'] },
  ];
  groups = [{ GroupName: 'gw-test', Description: 'Testing' }, { GroupName: 'console-admins' }, { GroupName: 'console-viewers' }, { GroupName: `${POOL}_Okta` }];
  caps = [{ id: 'spl_g', type: 'spend_limit', scope: { type: 'rbac_group', rbac_group_id: 'gw-test' }, amount: '50000', period: 'monthly' }];
  spend = { 'sub-0001': 89.49, 'sub-0002': 12 };
  cmds.length = 0; sent.length = 0;
  process.env.CONSOLE_ONBOARDING = 'on';
  await setup(directoryMode);
});
afterEach(async () => { delete process.env.CONSOLE_ONBOARDING; vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });

describe('GET /groups', () => {
  it('lists policy groups only, with members, the policy each selects and its caps', async () => {
    const r = await call('GET', '/groups');
    expect(r.status).toBe(200);
    expect(r.body.groups.map((g: B) => g.name)).toEqual(['gw-test']);
    const g = r.body.groups[0];
    expect(g.members.map((m: B) => m.email)).toEqual(['a@example.com']);
    expect(g.policy).toMatchObject({ state: 'selects', label: 'Testers' });
    expect(g.caps).toEqual([{ id: 'spl_g', period: 'monthly', amountUsd: 500 }]);
    expect(r.body.claim.state).toBe('waiting'); // set, but no member has been served the group policy in the logs
    expect(r.body.groupMatch).toBe('directory');
  });
  it('no policy for a group → none, with where members fall; an earlier policy → shadowed', async () => {
    groups.push({ GroupName: 'nurses' });
    people[1].groups = ['nurses', 'gw-test'];
    await setup((t) => directoryMode(t).replace('    # name: Testers', '    # name: Clinicians\n    - match: { groups: [nurses] }\n    # name: Testers'));
    const r = await call('GET', '/groups');
    const nurses = r.body.groups.find((g: B) => g.name === 'nurses');
    expect(nurses.policy).toMatchObject({ state: 'selects', label: 'Clinicians' });
    groups.push({ GroupName: 'unused' }); __clearCacheForTests();
    const r2 = await call('GET', '/groups');
    expect(r2.body.groups.find((g: B) => g.name === 'unused').policy).toMatchObject({ state: 'none', fallsTo: { label: 'Everyone (base)' } });
    // nurses-only member b@ also in gw-test: Testers comes after Clinicians, so for b@ Testers is shadowed.
    people[0].groups = ['gw-test', 'nurses']; __clearCacheForTests();
    const r3 = await call('GET', '/groups');
    expect(r3.body.groups.find((g: B) => g.name === 'gw-test').policy).toMatchObject({ state: 'shadowed', shadowedBy: { label: 'Clinicians' } });
  });
  it('the claim not set reads as not_set', async () => {
    await setup((t) => t);
    expect((await call('GET', '/groups')).body.claim.state).toBe('not_set');
  });
});

describe('group writes', () => {
  it('create: validates the name, refuses reserved names, reports exists on the field, adds people', async () => {
    expect((await call('POST', '/groups', { body: { name: 'has space' } })).status).toBe(400);
    expect((await call('POST', '/groups', { body: { name: 'console-viewers' } })).body.detail).toMatch(/reserved for Admin Center access/);
    expect((await call('POST', '/groups', { body: { name: `${POOL}_Google` } })).body.detail).toMatch(/federated identity provider/);
    const dup = await call('POST', '/groups', { body: { name: 'gw-test' } });
    expect(dup).toMatchObject({ status: 409, body: { error: 'exists', field: 'name', message: 'A group named gw-test already exists.' } });
    const r = await call('POST', '/groups', { body: { name: 'nurses-pilot', description: 'Clinical pilot', members: ['u2', 'ghost'] } });
    expect(r.status).toBe(201);
    expect(r.body.results.map((x: B) => [x.username, x.ok, x.message])).toEqual([['u2', true, 'Added.'], ['ghost', false, 'This person isn\'t in the user pool.']]);
    expect(groups.find((g) => g.GroupName === 'nurses-pilot')?.Description).toBe('Clinical pilot');
  });
  it('preview shows who moves to which policy and cap; members add / remove per person', async () => {
    const pv = await call('GET', '/groups/gw-test/preview', { query: { add: 'u2', remove: 'u1' } });
    const byUser = Object.fromEntries(pv.body.rows.map((x: B) => [x.username, x]));
    expect(byUser.u2).toMatchObject({ change: 'add', from: { policy: { label: 'Everyone (base)' }, monthlyCap: { source: null } }, to: { policy: { label: 'Testers' }, monthlyCap: { amountUsd: 500, source: { type: 'rbac_group', group: 'gw-test' } } } });
    expect(byUser.u1).toMatchObject({ change: 'remove', to: { policy: { label: 'Everyone (base)' } } });
    const r = await call('POST', '/groups/gw-test/members', { body: { add: ['u2'], remove: ['u1'] } });
    expect(r.body.results.map((x: B) => [x.username, x.change, x.ok])).toEqual([['u2', 'add', true], ['u1', 'remove', true]]);
    expect(cmds).toEqual(['add u2 gw-test', 'remove u1 gw-test']);
  });
  it('through the Lambda handler, a preview for several people counts every one of them', async () => {
    // What API Gateway hands the Lambda for ?add=u2,u3&remove=u1 (the browser encodes the comma).
    const event = {
      version: '2.0', routeKey: 'GET /api/{proxy+}', rawPath: '/api/groups/gw-test/preview', rawQueryString: 'add=u2%2Cu3&remove=u1',
      queryStringParameters: { add: 'u2,u3', remove: 'u1' }, headers: {}, isBase64Encoded: false,
      requestContext: { http: { method: 'GET', path: '/api/groups/gw-test/preview', protocol: 'HTTP/1.1', sourceIp: '192.0.2.4', userAgent: 'vitest' }, authorizer: { jwt: { claims: { email: ADMIN, 'cognito:username': 'u3' }, scopes: [] } } },
    } as unknown as Parameters<typeof handler>[0];
    const r = await handler(event) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).rows.map((x: B) => [x.username, x.change]).sort()).toEqual([['u1', 'remove'], ['u2', 'add'], ['u3', 'add']]);
  });
  it('Admin Center and federated groups can\'t be changed here', async () => {
    expect((await call('POST', '/groups/console-admins/members', { body: { add: ['u2'] } })).status).toBe(403);
    expect(cmds).toEqual([]);
  });
  it('impact then delete: needs the typed name, deletes the group then its caps', async () => {
    const im = await call('GET', '/groups/gw-test/impact');
    expect(im.body.moves).toMatchObject([{ email: 'a@example.com', from: { policy: { label: 'Testers' } }, to: { policy: { label: 'Everyone (base)' } } }]);
    expect(im.body.policiesMatchingNobody).toMatchObject([{ label: 'Testers' }]);
    expect(im.body.caps).toEqual([{ id: 'spl_g', period: 'monthly', amountUsd: 500 }]);
    expect((await call('POST', '/groups/gw-test/delete', { body: { confirm: 'gw' } })).status).toBe(400);
    const r = await call('POST', '/groups/gw-test/delete', { body: { confirm: 'gw-test' } });
    expect(r.body).toMatchObject({ deleted: 'gw-test', caps: [{ id: 'spl_g', ok: true }] });
    expect(cmds).toEqual(['delete gw-test']);
    expect(sent).toEqual([{ method: 'DELETE', path: '/v1/organizations/spend_limits/spl_g', body: undefined }]);
  });
  it('viewers can read but not write', async () => {
    const viewer = claimsOf('v@example.com', ['console-viewers']);
    expect((await call('GET', '/groups', { claims: viewer })).status).toBe(200);
    expect((await call('POST', '/groups', { body: { name: 'x' }, claims: viewer })).body.error).toBe('view_only');
  });
  it('another IdP\'s claim: membership is managed there', async () => {
    await setup((t) => directoryMode(t).replace('https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE61', 'https://example.okta.com'));
    const r = await call('GET', '/groups');
    expect(r.body).toMatchObject({ managedElsewhere: true, claim: { state: 'unknown' } });
    expect(r.body.groups.map((g: B) => [g.name, g.members])).toEqual([['gw-test', null]]);
    expect((await call('POST', '/groups', { body: { name: 'x' } })).status).toBe(409);
  });
});

describe('groups in /effective are the gateway\'s own', () => {
  // u2 is in no group (Cognito), but the gateway lists gw-test for them with gw-test's cap. Gateway 2.1.274 did that
  // after a sign-in that carried no groups, and the console corrected it (staleGroupFix) until the upgrade; 2.1.295+
  // resolves groups from the latest sign-in itself (verified live on 2.1.309, 2026-10-30), so rows pass through.
  const staleRow = () => {
    const base = adminApi;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const r = base(String(url), init);
      if (r && (init?.method ?? 'GET') === 'GET' && new URL(String(url)).pathname.endsWith('/effective')) {
        const body = await r.json() as { data: B[] };
        for (const row of body.data) if (row.scope.user_id === 'sub-0002') Object.assign(row, { groups: ['gw-test'], amount: '50000', source: { type: 'rbac_group', rbac_group_id: 'gw-test' }, spend_limit_id: 'spl_g' });
        return Response.json(body);
      }
      return r ?? new Response('{}');
    }));
  };
  it('the row is shown as the gateway reports it, whatever the directory says', async () => {
    staleRow(); __clearCacheForTests();
    const r = await call('GET', '/quotas/effective', { query: { period: 'monthly' } });
    const u2 = r.body.rows.find((x: B) => x.userId === 'sub-0002');
    expect(u2).toMatchObject({ groups: ['gw-test'], capUsd: 500, capSource: { type: 'rbac_group' } });
    expect(u2).not.toHaveProperty('staleGroups');
  });
});

describe('caps by scope and period', () => {
  it('preview lists who the new cap applies to and who is already over it', async () => {
    const r = await call('GET', '/quotas/preview', { query: { scope: 'rbac_group', group: 'gw-test', period: 'weekly', amount: '50' } });
    expect(r.body.rows).toMatchObject([{ email: 'a@example.com', spendUsd: 89.49, over: true, after: { amountUsd: 50, source: { type: 'rbac_group', group: 'gw-test' } } }]);
    const org = await call('GET', '/quotas/preview', { query: { scope: 'organization', period: 'monthly', amount: '100' } });
    // a@ keeps the group's $500 (group beats organization); b@ and the admin get the new $100.
    expect(org.body.rows.map((x: B) => [x.email, x.after.amountUsd, x.after.source?.type, x.changes])).toEqual([['a@example.com', 500, 'rbac_group', false], ['b@example.com', 100, 'organization', true], ['admin@example.com', 100, 'organization', true]]);
  });
  it('sets a group weekly cap and an organization cap (upsert), removes with null, refuses suspended people', async () => {
    let r = await call('PUT', '/quotas/caps', { body: { scope: 'rbac_group', group: 'gw-test', period: 'weekly', amountUsd: 50 } });
    expect(r.body.results).toEqual([{ target: 'group:gw-test', ok: true, message: 'Cap set.' }]);
    expect(sent.at(-1)).toEqual({ method: 'POST', path: '/v1/organizations/spend_limits', body: { scope: { type: 'rbac_group', rbac_group_id: 'gw-test' }, amount: '5000', period: 'weekly' } });
    r = await call('PUT', '/quotas/caps', { body: { scope: 'organization', period: 'monthly', amountUsd: 0 } });
    expect(sent.at(-1)?.body).toEqual({ scope: { type: 'organization' }, amount: '0', period: 'monthly' });
    r = await call('PUT', '/quotas/caps', { body: { scope: 'rbac_group', group: 'gw-test', period: 'monthly', amountUsd: null } });
    expect(r.body.results[0].message).toBe('Cap removed.');
    expect(sent.at(-1)).toEqual({ method: 'DELETE', path: '/v1/organizations/spend_limits/spl_g', body: undefined });
    expect((await call('PUT', '/quotas/caps', { body: { scope: 'user', users: ['sub-0001'], period: 'hourly', amountUsd: 1 } })).status).toBe(400);
    await mkdir(path.join(dir, '.local', 'people'), { recursive: true });
    await writeFile(path.join(dir, '.local', 'people', 'sub-0002.json'), JSON.stringify({ sub: 'sub-0002', username: 'u2', email: 'b@example.com', state: 'suspended', groups: [], consoleRole: null, priorMonthlyCapCents: null, invitedAt: null, spendAtOffboard: null, history: [], updatedAt: '2026-10-01T00:00:00Z' }));
    // Record says suspended but sign-in is on and the cap isn't $0 (drift): not locked.
    __clearCacheForTests();
    r = await call('PUT', '/quotas/caps', { body: { scope: 'user', users: ['sub-0002'], period: 'daily', amountUsd: 5 } });
    expect(r.body.results.map((x: B) => [x.target, x.ok])).toEqual([['sub-0002', true]]);
    // Suspended (sign-in off, own monthly cap $0): locked, on both write routes.
    people[1].enabled = false;
    caps.push({ id: 'spl_u2', type: 'spend_limit', scope: { type: 'user', user_id: 'sub-0002' }, amount: '0', period: 'monthly' });
    __clearCacheForTests();
    r = await call('PUT', '/quotas/caps', { body: { scope: 'user', users: ['sub-0001', 'sub-0002'], period: 'daily', amountUsd: 5 } });
    expect(r.body.results.map((x: B) => [x.target, x.ok])).toEqual([['sub-0001', true], ['sub-0002', false]]);
    expect(r.body.results[1].message).toMatch(/Restore them first/);
    const before = sent.length;
    r = await call('PUT', '/quotas/users', { body: { users: ['sub-0002', 'sub-0001'], monthlyUsd: 10 } });
    expect(r.body.results.map((x: B) => [x.sub, x.ok])).toEqual([['sub-0002', false], ['sub-0001', true]]);
    expect(sent.slice(before).map((x) => x.body?.scope?.user_id)).toEqual(['sub-0001']);
    // The preview and the group members say so too.
    const pv = await call('GET', '/quotas/preview', { query: { scope: 'organization', period: 'monthly', amount: '100' } });
    expect(pv.body.rows.find((x: B) => x.sub === 'sub-0002')).toMatchObject({ access: 'suspended', suspended: true });
  });
});
