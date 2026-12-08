// Onboarding (invite / resend) on the fake AWS harness: validation, dry-run preview, the exact Cognito calls,
// and the write gate (local edit mode or CONSOLE_ONBOARDING=on; GET-only otherwise).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { INVITE_BUDGET_MS } from '../../src/routes/onboarding.js';

type B = Record<string, any>;
const calls: Array<{ cmd: string; input: B }> = [];
let existing: Record<string, string> = {}; // email → UserStatus
let failGroup: string | null = null;
let slowCreate: (() => void) | null = null;
const groups = ['eng', 'ops'];
const overrides = {
  'cognito.ListGroupsCommand': () => ({ Groups: groups.map((GroupName) => ({ GroupName })) }),
  'cognito.ListUsersCommand': (input: unknown) => {
    const f = String((input as B).Filter ?? '');
    const m = /(email|username) = "([^"]+)"/.exec(f);
    if (!m) return undefined; // the directory listing keeps its recorded fixture
    const email = m[1] === 'email' ? m[2] : Object.keys(existing).find((e) => `user-${e}` === m[2]);
    return { Users: email && existing[email] ? [{ Username: `user-${email}`, UserStatus: existing[email], Enabled: true, Attributes: [{ Name: 'email', Value: email }] }] : [] };
  },
  'cognito.AdminCreateUserCommand': (input: unknown) => { calls.push({ cmd: 'AdminCreateUser', input: input as B }); slowCreate?.(); return { User: { Username: `user-${(input as B).Username}` } }; },
  'cognito.AdminAddUserToGroupCommand': (input: unknown) => { calls.push({ cmd: 'AdminAddUserToGroup', input: input as B }); if ((input as B).GroupName === failGroup) throw new Error('group write failed'); return {}; },
};
const post = (path: string, body?: unknown) => dispatch({ method: 'POST', path, query: {}, headers: { 'x-console-session': 't' } as Req['headers'], viewerIp: null, claims: TEST_CLAIMS, body }) as Promise<{ status: number; body: B }>;

beforeEach(() => { calls.length = 0; existing = {}; failGroup = null; slowCreate = null; installHarness({ awsOverrides: overrides }); });
afterEach(() => { disableLocalEditsForTests(); delete process.env.CONSOLE_ONBOARDING; });

describe('write gate', () => {
  it('is GET-only unless edit mode is local or CONSOLE_ONBOARDING=on', async () => {
    expect((await post('/people/invite', { emails: ['a@example.com'] })).status).toBe(405);
    process.env.CONSOLE_ONBOARDING = 'on';
    expect((await post('/people/invite', { emails: ['a@example.com'] })).status).toBe(200);
    // Onboarding being on never exposes the local-only draft routes.
    expect((await post('/drafts', { kind: 'policies' })).status).toBe(404);
  });
  it('GET /onboarding reports whether writes are on, plus domains, groups and the Desktop URL', async () => {
    const off = await dispatch({ method: 'GET', path: '/onboarding', query: {}, headers: {}, viewerIp: null, claims: TEST_CLAIMS }) as { status: number; body: B };
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ writable: false, groups });
    expect(off.body.gateway.bootstrapUrl).toMatch(/\/user\/bootstrap$/);
    enableLocalEdits();
    expect((await dispatch({ method: 'GET', path: '/onboarding', query: {}, headers: {}, viewerIp: null, claims: TEST_CLAIMS }) as { body: B }).body.writable).toBe(true);
  });
});

describe('invite', () => {
  beforeEach(() => enableLocalEdits());
  it('dry run previews each email and makes no Cognito writes', async () => {
    existing = { 'old@example.com': 'CONFIRMED' };
    const r = await post('/people/invite', { emails: ['New@Example.com ', 'new@example.com', 'old@example.com', 'x@gmail-com.example', 'nope'], dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body.rows.map((x: B) => [x.email, x.outcome])).toEqual([['new@example.com', 'ready'], ['old@example.com', 'exists'], ['x@gmail-com.example', 'invalid'], ['nope', 'invalid']]);
    expect(r.body.rows[0].policy).toMatchObject({ label: expect.any(String) });
    expect(calls).toEqual([]);
  });
  it('defaults to a dry run when dryRun is missing', async () => {
    const r = await post('/people/invite', { emails: ['a@example.com'] });
    expect(r.body.dryRun).toBe(true);
    expect(calls).toEqual([]);
  });
  it('creates the user with a verified email, sends the Cognito invite, then adds groups', async () => {
    const r = await post('/people/invite', { emails: ['a@example.com'], groups: ['eng'], dryRun: false });
    expect(r.body.rows[0]).toMatchObject({ email: 'a@example.com', outcome: 'invited', username: 'user-a@example.com' });
    expect(calls.map((c) => c.cmd)).toEqual(['AdminCreateUser', 'AdminAddUserToGroup']);
    expect(calls[0].input).toMatchObject({ Username: 'a@example.com', DesiredDeliveryMediums: ['EMAIL'], UserAttributes: [{ Name: 'email', Value: 'a@example.com' }, { Name: 'email_verified', Value: 'true' }] });
    expect(calls[0].input.MessageAction).toBeUndefined();
    expect(calls[1].input).toMatchObject({ Username: 'user-a@example.com', GroupName: 'eng' });
  });
  it('a group that fails after the account exists: partial, the other steps still run, and the audit entry says so', async () => {
    failGroup = 'eng';
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => { logged.push(String(m)); });
    const r = await post('/people/invite', { emails: ['a@example.com'], groups: ['eng', 'ops'], dryRun: false });
    spy.mockRestore();
    expect(r.body.rows[0]).toMatchObject({ email: 'a@example.com', outcome: 'partial', username: 'user-a@example.com' });
    expect(r.body.rows[0].message).toMatch(/Added to ops\..*not added to eng \(group write failed\).*People list/);
    expect(calls.map((c) => c.cmd)).toEqual(['AdminCreateUser', 'AdminAddUserToGroup', 'AdminAddUserToGroup']);
    const invite = logged.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e?.evt === 'console.invite');
    expect(invite).toMatchObject({ email: 'a@example.com', groups: ['ops'], partial: true, groupsNotAdded: ['eng'] });
  });
  it('stops starting invites when the batch runs out of time, and says which were not sent', async () => {
    const now = vi.spyOn(Date, 'now');
    let t = 1_000_000;
    now.mockImplementation(() => t);
    slowCreate = () => { t += INVITE_BUDGET_MS + 1; }; // the first invite uses up the budget
    const r = await post('/people/invite', { emails: ['a@example.com', 'b@example.com', 'c@example.com'], dryRun: false });
    now.mockRestore();
    expect(r.body.rows.map((x: B) => [x.email, x.outcome])).toEqual([['a@example.com', 'invited'], ['b@example.com', 'not_sent'], ['c@example.com', 'not_sent']]);
    expect(calls.filter((c) => c.cmd === 'AdminCreateUser')).toHaveLength(1);
  });
  it('rejects unknown groups, empty lists and more than 25 at once', async () => {
    expect((await post('/people/invite', { emails: ['a@example.com'], groups: ['nosuch'], dryRun: false })).status).toBe(400);
    expect((await post('/people/invite', { emails: [] })).status).toBe(400);
    expect((await post('/people/invite', { emails: Array.from({ length: 26 }, (_, i) => `u${i}@example.com`) })).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe('resend', () => {
  beforeEach(() => enableLocalEdits());
  it('resends only to people who haven\'t set a password yet', async () => {
    existing = { 'p@example.com': 'FORCE_CHANGE_PASSWORD', 'q@example.com': 'CONFIRMED' };
    const r = await post('/people/user-p@example.com/resend');
    expect(r.status).toBe(200);
    // Email-as-username pools reject the internal username here ("Username should be an email"), so RESEND uses the email.
    expect(calls).toEqual([{ cmd: 'AdminCreateUser', input: expect.objectContaining({ Username: 'p@example.com', MessageAction: 'RESEND' }) }]);
    expect((await post('/people/user-q@example.com/resend')).status).toBe(409);
    expect((await post('/people/user-zz@example.com/resend')).status).toBe(404);
  });
});
