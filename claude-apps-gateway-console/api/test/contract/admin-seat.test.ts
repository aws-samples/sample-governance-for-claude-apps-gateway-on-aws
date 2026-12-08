// The deploy-time admin seat (custom resource): the configured email ends up the ONLY admin-group member.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { handler } from '../../src/cognito/admin-seat.js';
type B = Record<string, any>;
type U = { Username: string; email: string; status?: string; enabled?: boolean };
let users: U[] = [];
let members: string[] = [];
let trigger: string | undefined;
const calls: Array<[string, B]> = [];
const FN = 'arn:aws:lambda:us-east-1:111111111111:function:CustomMessageFn';
beforeEach(() => {
  calls.length = 0; trigger = undefined;
  vi.spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async (cmd: any) => {
    const name = cmd.constructor.name.replace(/Command$/, ''), i = cmd.input as B;
    calls.push([name, i]);
    const asUser = (u: U) => ({ Username: u.Username, UserStatus: u.status, Enabled: u.enabled ?? true, Attributes: [{ Name: 'email', Value: u.email }] });
    switch (name) {
      case 'ListUsers': { const e = /email = "([^"]+)"/.exec(i.Filter)![1]; return { Users: users.filter((u) => u.email === e).map(asUser) }; }
      case 'AdminCreateUser':
        if (i.MessageAction === 'RESEND') return { User: { Username: users.find((u) => u.email === i.Username)!.Username } };
        users.push({ Username: `sub-${i.Username}`, email: i.Username, status: 'FORCE_CHANGE_PASSWORD' }); return { User: { Username: `sub-${i.Username}` } };
      case 'AdminAddUserToGroup': if (!members.includes(i.Username)) members.push(i.Username); return {};
      case 'ListUsersInGroup': return { Users: users.filter((u) => members.includes(u.Username)).map(asUser) };
      case 'AdminRemoveUserFromGroup': members = members.filter((m) => m !== i.Username); return {};
      case 'DescribeUserPool': return { UserPool: { Id: i.UserPoolId, LambdaConfig: trigger ? { CustomMessage: trigger } : {} } };
    }
    throw new Error(`unexpected ${name}`);
  });
});
afterEach(() => vi.restoreAllMocks());
const ev = (RequestType: 'Create' | 'Update' | 'Delete', AdminEmail = 'Owner@Example.com', fn?: string) =>
  ({ RequestType, PhysicalResourceId: 'pid', ResourceProperties: { UserPoolId: 'pool', GroupName: 'console-admins', AdminEmail, ...(fn ? { InviteMessageFunctionArn: fn } : {}) } });
const created = () => calls.filter((c) => c[0] === 'AdminCreateUser').map((c) => c[1]);
describe('admin seat', () => {
  it('adds an existing person and removes every other admin-group member', async () => {
    users = [{ Username: 'u-p', email: 'owner@example.com' }, { Username: 'u-x', email: 'x@example.com' }];
    members = ['u-x'];
    const r = await handler(ev('Create'));
    expect(members).toEqual(['u-p']);
    expect(r.Data).toMatchObject({ Username: 'u-p', Created: 'false', Removed: 'x@example.com', Invite: 'none', InviteToken: 'none' });
    expect(calls.map((c) => c[0])).not.toContain('AdminCreateUser');
  });
  it('creates and invites the admin when they are not in the pool yet', async () => {
    users = []; members = [];
    const r = await handler(ev('Create'));
    expect(created()[0]).toMatchObject({ Username: 'owner@example.com', DesiredDeliveryMediums: ['EMAIL'] });
    expect(created()[0].MessageAction).toBeUndefined();
    expect(r.Data).toMatchObject({ Created: 'true', Invite: 'sent', InviteToken: 'none' });
    expect(members).toEqual(['sub-owner@example.com']);
  });
  it('refuses an admin email whose sign-in is off, and leaves the current admins in place', async () => {
    users = [{ Username: 'u-p', email: 'owner@example.com', enabled: false }, { Username: 'u-x', email: 'x@example.com' }];
    members = ['u-x'];
    await expect(handler(ev('Update'))).rejects.toThrow(/owner@example\.com can't sign in/);
    expect(members).toEqual(['u-x']);
    expect(calls.map((c) => c[0])).toEqual(['ListUsersInGroup', 'ListUsers']);
  });
  it('moves admin when the email changes, keeping the physical id', async () => {
    users = [{ Username: 'u-p', email: 'owner@example.com' }, { Username: 'u-n', email: 'new@example.com' }];
    members = ['u-p'];
    const r = await handler(ev('Update', 'new@example.com'));
    expect(members).toEqual(['u-n']);
    expect(r.PhysicalResourceId).toBe('console-admin:pool:console-admins');
  });
  it('does nothing on delete', async () => {
    expect(await handler(ev('Delete'))).toEqual({ PhysicalResourceId: 'pid' });
    expect(calls).toEqual([]);
  });

  describe('the invitation, with the console\'s email function known', () => {
    it('on a pool without the trigger: creates the admin with the email suppressed and leaves it to deploy.sh', async () => {
      users = []; members = [];
      const r = await handler(ev('Create', 'owner@example.com', FN));
      expect(created()).toHaveLength(1);
      expect(created()[0]).toMatchObject({ Username: 'owner@example.com', MessageAction: 'SUPPRESS' });
      expect(r.Data).toMatchObject({ Created: 'true', Invite: 'deferred' });
      expect(r.Data!.InviteToken).not.toBe('none');
      expect(Number.isNaN(Date.parse(r.Data!.InviteToken))).toBe(false);
      expect(members).toEqual(['sub-owner@example.com']);
    });
    it('on a pool with the console\'s trigger: sends the (branded) invitation now', async () => {
      users = []; members = []; trigger = FN;
      const r = await handler(ev('Create', 'owner@example.com', FN));
      expect(created()[0].MessageAction).toBeUndefined();
      expect(r.Data).toMatchObject({ Created: 'true', Invite: 'sent', InviteToken: 'none' });
    });
    it('a different function on the trigger counts as not branded', async () => {
      users = []; members = []; trigger = 'arn:aws:lambda:us-east-1:111111111111:function:SomethingElse';
      const r = await handler(ev('Create', 'owner@example.com', FN));
      expect(created()[0].MessageAction).toBe('SUPPRESS');
      expect(r.Data).toMatchObject({ Invite: 'deferred' });
    });
    it('a person made admin who never signed in gets a fresh invitation (RESEND when branded)', async () => {
      users = [{ Username: 'u-n', email: 'new@example.com', status: 'FORCE_CHANGE_PASSWORD' }]; members = []; trigger = FN;
      const r = await handler(ev('Update', 'new@example.com', FN));
      expect(created()).toEqual([expect.objectContaining({ Username: 'new@example.com', MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'] })]);
      expect(r.Data).toMatchObject({ Created: 'false', Invite: 'sent' });
      expect(members).toEqual(['u-n']);
    });
    it('…and is left to deploy.sh when the pool has no trigger yet (no email from here)', async () => {
      users = [{ Username: 'u-n', email: 'new@example.com', status: 'FORCE_CHANGE_PASSWORD' }]; members = [];
      const r = await handler(ev('Create', 'new@example.com', FN));
      expect(created()).toEqual([]);
      expect(r.Data).toMatchObject({ Invite: 'deferred' });
    });
    it('the current admin is not re-invited on an unrelated update, and the pool is not read', async () => {
      users = [{ Username: 'u-p', email: 'owner@example.com', status: 'FORCE_CHANGE_PASSWORD' }]; members = ['u-p'];
      const r = await handler(ev('Update', 'owner@example.com', FN));
      expect(calls.map((c) => c[0])).not.toContain('AdminCreateUser');
      expect(calls.map((c) => c[0])).not.toContain('DescribeUserPool');
      expect(r.Data).toMatchObject({ Invite: 'none', InviteToken: 'none' });
    });
    it('someone who already has a password is never invited', async () => {
      users = [{ Username: 'u-n', email: 'new@example.com', status: 'CONFIRMED' }]; members = [];
      const r = await handler(ev('Update', 'new@example.com', FN));
      expect(created()).toEqual([]);
      expect(r.Data).toMatchObject({ Invite: 'none' });
    });
  });
});
