// Per-person spend caps from the console: bulk set/clear via the gateway admin API (write key), validation,
// admin-only, the default cap for new people (console settings), and invites applying it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { toCents } from '../../src/routes/caps.js';

type B = Record<string, any>;
const ADMIN = 'admin@example.com';
const as = (email: string, groups: string[]) => ({ email, 'cognito:username': `u-${email}`, 'cognito:groups': groups });
const ADMIN_CLAIMS = as(ADMIN, ['console-admins']);
const call = (method: string, path: string, body?: unknown, claims: Record<string, unknown> = ADMIN_CLAIMS) =>
  dispatch({ method, path, query: {}, headers: { 'x-console-session': 't' } as Req['headers'], viewerIp: null, claims, body }) as Promise<{ status: number; body: B }>;

// A tiny in-memory gateway admin API.
let caps: Array<{ id: string; type: 'spend_limit'; scope: { type: string; user_id?: string }; amount: string | null; period: string }> = [];
const sent: Array<{ method: string; path: string; body?: B; key: string | null }> = [];
let failFor: string | null = null;
function adminApi(url: string, init?: RequestInit) {
  const u = new URL(url); const method = init?.method ?? 'GET';
  const key = new Headers(init?.headers).get('x-api-key');
  if (!u.pathname.startsWith('/v1/organizations/spend_limits')) return undefined;
  if (method === 'GET' && u.pathname === '/v1/organizations/spend_limits') return Response.json({ data: caps.filter((c) => !u.searchParams.get('scope_type') || c.scope.type === u.searchParams.get('scope_type')), has_more: false });
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  sent.push({ method, path: u.pathname, body, key });
  if (method === 'POST') {
    if (body.scope.user_id === failFor) return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'boom' } }, { status: 400 });
    caps = caps.filter((c) => !(c.scope.user_id === body.scope.user_id && c.period === body.period));
    const c = { id: `spl_${caps.length + 1}`, type: 'spend_limit' as const, ...body }; caps.push(c); return Response.json(c);
  }
  if (method === 'DELETE') { const id = u.pathname.split('/').pop(); caps = caps.filter((c) => c.id !== id); return Response.json({ type: 'spend_limit_deleted', id }); }
  return Response.json({ data: [] });
}
const overrides = {
  'secrets.GetSecretValueCommand': (input: unknown) => ({ SecretString: (input as B).SecretId.endsWith('write-key') ? 'WRITE' : 'READ' }),
  'cognito.AdminListGroupsForUserCommand': () => ({ Groups: [] }),
  'cognito.ListGroupsCommand': () => ({ Groups: [] }),
  'cognito.ListUsersCommand': (input: unknown) => (/email = /.test(String((input as B).Filter ?? '')) ? { Users: [] } : undefined),
  'cognito.AdminCreateUserCommand': (input: unknown) => ({ User: { Username: `sub-${(input as B).Username}`, Attributes: [{ Name: 'sub', Value: `sub-${(input as B).Username}` }] } }),
  'cognito.AdminAddUserToGroupCommand': () => ({}),
  's3.GetObjectCommand': (input: unknown) => { if ((input as B).Key === 'console/settings.json') { if (!stored) { const e = new Error('nope'); e.name = 'NoSuchKey'; throw e; } return { Body: { transformToString: async () => stored } }; } return undefined; },
  's3.PutObjectCommand': (input: unknown) => { stored = String((input as B).Body); return {}; },
};
let stored: string | null = null;

beforeEach(() => {
  caps = []; sent.length = 0; failFor = null; stored = null;
  process.env.CONSOLE_ONBOARDING = 'on'; process.env.CONSOLE_DEFAULT_MONTHLY_CAP_USD = '10';
  const h = installHarness({ awsOverrides: overrides, settings: { consoleAdminEmail: ADMIN } });
  const base = h.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => adminApi(String(url), init) ?? base(url, init)));
});
afterEach(() => { delete process.env.CONSOLE_ONBOARDING; delete process.env.CONSOLE_DEFAULT_MONTHLY_CAP_USD; disableLocalEditsForTests(); vi.unstubAllGlobals(); });

describe('PUT /quotas/users', () => {
  it('sets a monthly cap for each selected person with the write key, in cents', async () => {
    const r = await call('PUT', '/quotas/users', { users: ['sub-aaaa', 'sub-bbbb'], monthlyUsd: 12.5 });
    expect(r.status).toBe(200);
    expect(r.body.results.map((x: B) => [x.sub, x.ok, x.capUsd])).toEqual([['sub-aaaa', true, 12.5], ['sub-bbbb', true, 12.5]]);
    expect(sent).toEqual([
      { method: 'POST', path: '/v1/organizations/spend_limits', key: 'WRITE', body: { scope: { type: 'user', user_id: 'sub-aaaa' }, amount: '1250', period: 'monthly' } },
      { method: 'POST', path: '/v1/organizations/spend_limits', key: 'WRITE', body: { scope: { type: 'user', user_id: 'sub-bbbb' }, amount: '1250', period: 'monthly' } },
    ]);
  });
  it('null removes each person\'s own cap, and says when there was none', async () => {
    await call('PUT', '/quotas/users', { users: ['sub-aaaa'], monthlyUsd: 10 });
    sent.length = 0;
    const r = await call('PUT', '/quotas/users', { users: ['sub-aaaa', 'sub-bbbb'], monthlyUsd: null });
    expect(r.body.results.map((x: B) => x.message)).toEqual(['Cap removed.', 'Had no cap of their own.']);
    expect(sent).toEqual([{ method: 'DELETE', path: '/v1/organizations/spend_limits/spl_1', key: 'WRITE', body: undefined }]);
    expect(caps).toEqual([]);
  });
  it('reports a failure per person without stopping the rest', async () => {
    failFor = 'sub-bbbb';
    const r = await call('PUT', '/quotas/users', { users: ['sub-aaaa', 'sub-bbbb', 'sub-cccc'], monthlyUsd: 5 });
    expect(r.body.results.map((x: B) => [x.sub, x.ok])).toEqual([['sub-aaaa', true], ['sub-bbbb', false], ['sub-cccc', true]]);
    expect(r.body.results[1].message).toBe('boom');
  });
  it('validates amounts and people', async () => {
    expect((await call('PUT', '/quotas/users', { users: [], monthlyUsd: 5 })).status).toBe(400);
    expect((await call('PUT', '/quotas/users', { users: ['sub-aaaa'], monthlyUsd: -1 })).status).toBe(400);
    expect((await call('PUT', '/quotas/users', { users: ['sub-aaaa'], monthlyUsd: 'ten' })).status).toBe(400);
    // Number() would read these as 16, 1000 and 3.
    for (const v of ['0x10', '1e3', '0b11']) expect((await call('PUT', '/quotas/users', { users: ['sub-aaaa'], monthlyUsd: v })).status, v).toBe(400);
    expect((await call('PUT', '/quotas/users', { users: ['sub-aaaa'] })).status).toBe(400);
    expect((await call('PUT', '/quotas/users', { users: ['../x'], monthlyUsd: 5 })).status).toBe(400);
    expect(sent).toEqual([]);
  });
  it('is admin only', async () => {
    const r = await call('PUT', '/quotas/users', { users: ['sub-aaaa'], monthlyUsd: 5 }, as('v@example.com', ['console-viewers']));
    expect(r.body.error).toBe('view_only');
    expect(sent).toEqual([]);
  });
});

describe('default cap for new people', () => {
  it('starts at the deploy value, saves to the config bucket, and is reported on /quotas and /onboarding', async () => {
    expect((await call('GET', '/settings/console')).body.defaultMonthlyCapUsd).toBe(10);
    const s = await call('PUT', '/settings/console', { defaultMonthlyCapUsd: 25 });
    expect(s.body).toMatchObject({ defaultMonthlyCapUsd: 25, updatedBy: ADMIN });
    expect(JSON.parse(stored!).defaultMonthlyCapUsd).toBe(25);
    expect((await call('GET', '/quotas')).body).toMatchObject({ defaultMonthlyCapUsd: 25, writable: true });
    expect((await call('GET', '/onboarding')).body.defaultMonthlyCapUsd).toBe(25);
    expect((await call('PUT', '/settings/console', { defaultMonthlyCapUsd: null })).body.defaultMonthlyCapUsd).toBeNull();
  });
  it('invites apply the default cap to the new person\'s sub, or the one the admin chose', async () => {
    enableLocalEdits();
    const dry = await call('POST', '/people/invite', { emails: ['n@example.com'], dryRun: true });
    expect(dry.body.rows[0].message).toMatch(/Monthly spend cap \$10\./);
    expect(sent).toEqual([]);
    const r = await call('POST', '/people/invite', { emails: ['n@example.com'], dryRun: false });
    expect(r.body).toMatchObject({ monthlyCapUsd: 10, rows: [{ outcome: 'invited', message: expect.stringMatching(/Monthly spend cap \$10\./) }] });
    expect(sent).toEqual([{ method: 'POST', path: '/v1/organizations/spend_limits', key: 'WRITE', body: { scope: { type: 'user', user_id: 'sub-n@example.com' }, amount: '1000', period: 'monthly' } }]);
    sent.length = 0;
    await call('POST', '/people/invite', { emails: ['m@example.com'], monthlyCapUsd: null, dryRun: false });
    expect(sent).toEqual([]);
  });
});
// Every cap, rule and request amount goes through toCents. A string must be a plain decimal.
describe('toCents', () => {
  it('takes plain decimals, numbers and null', () => {
    expect(toCents(' 150.5 ')).toEqual({ ok: true, cents: '15050' });
    expect(toCents('.5')).toEqual({ ok: true, cents: '50' });
    expect(toCents('10.')).toEqual({ ok: true, cents: '1000' });
    expect(toCents('0.005')).toEqual({ ok: true, cents: '1' });
    expect(toCents(16)).toEqual({ ok: true, cents: '1600' });
    expect(toCents(null)).toEqual({ ok: true, cents: null });
  });
  it('refuses hex, octal, binary, exponents, signs, separators and words', () => {
    for (const v of ['0x10', '0X10', '0o20', '0b11', '1e3', '1E3', '+150', '-150', '1,000', '1 000', '150 USD', '$150', 'Infinity', 'NaN', '.', '', ' ', '1.2.3', '1' + '0'.repeat(400)]) {
      expect(toCents(v).ok, JSON.stringify(v)).toBe(false);
    }
    for (const v of [-1, Infinity, NaN, 100_001, true, {}, [], undefined]) expect(toCents(v).ok, String(v)).toBe(false);
  });
});
