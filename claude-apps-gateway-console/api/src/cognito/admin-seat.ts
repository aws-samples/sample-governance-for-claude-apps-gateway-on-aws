// CloudFormation custom resource (ClaudeConsoleStack "ConsoleAdmin"): makes the deploy's admin email the ONLY
// member of the console admin group. This is the one place anyone becomes console admin; the console itself can
// only grant view access.
//
// Create/Update:
//   1. find the person by email in the gateway's pool; if they aren't there, create them
//   2. add them to the admin group
//   3. remove every other member of the admin group (so changing the email moves admin, and stray members
//      added from the CLI don't keep admin rights)
// It fails, changing nothing, if that person exists but their sign-in is off.
// Delete: nothing. The stack's group resource is deleted with the stack; the person stays in the pool.
//
// The invitation. Someone this run makes admin who has no password yet (just created, or created earlier and never
// signed in) needs an invitation email. The console's branded email comes from its CustomMessage function, which
// scripts/deploy.sh attaches to the pool (api/scripts/cognito-branding.mjs) only AFTER this stack exists. So:
//   - the pool's CustomMessage trigger is InviteMessageFunctionArn → send the invitation now (branded)
//   - it isn't (a new pool) → create the person with the email suppressed and report InviteToken; deploy.sh then
//     attaches the trigger and re-sends, so the first email they get is the branded one
//   - no InviteMessageFunctionArn → send now, whatever the trigger (the behaviour before the property existed)
// InviteToken is a timestamp when an invitation is left to deploy.sh, else "none"; deploy.sh compares it with the
// value before the deploy, so it sends once per deferral.
import {
  AdminAddUserToGroupCommand, AdminCreateUserCommand, AdminRemoveUserFromGroupCommand, CognitoIdentityProviderClient,
  DescribeUserPoolCommand, ListUsersCommand, ListUsersInGroupCommand, type UserType,
} from '@aws-sdk/client-cognito-identity-provider';

interface Props { UserPoolId: string; GroupName: string; AdminEmail: string; InviteMessageFunctionArn?: string }
interface Event { RequestType: 'Create' | 'Update' | 'Delete'; PhysicalResourceId?: string; ResourceProperties: Props & { ServiceToken?: string } }

const cognito = new CognitoIdentityProviderClient({});
const emailOf = (u: UserType) => u.Attributes?.find((a) => a.Name === 'email')?.Value?.toLowerCase() ?? null;
const log = (evt: string, detail: Record<string, unknown>) => console.log(JSON.stringify({ evt, at: new Date().toISOString(), ...detail }));

export async function handler(event: Event) {
  const { UserPoolId, GroupName, InviteMessageFunctionArn } = event.ResourceProperties;
  const physical = `console-admin:${UserPoolId}:${GroupName}`;
  if (event.RequestType === 'Delete') return { PhysicalResourceId: event.PhysicalResourceId ?? physical };

  const email = event.ResourceProperties.AdminEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`AdminEmail "${email}" is not an email address`);

  const members: UserType[] = [];
  let token: string | undefined;
  do {
    const r = await cognito.send(new ListUsersInGroupCommand({ UserPoolId, GroupName, Limit: 60, NextToken: token }));
    members.push(...(r.Users ?? [])); token = r.NextToken;
  } while (token);

  const found = (await cognito.send(new ListUsersCommand({ UserPoolId, Filter: `email = "${email.replace(/"/g, '')}"`, Limit: 2 }))).Users?.[0];
  // A person whose sign-in is off (suspended, or disabled in Cognito) can't use the seat, and step 3 would leave nobody
  // able to sign in as admin. Fail before changing the group: the stack update rolls back and the current admins stay.
  if (found && found.Enabled === false) {
    throw new Error(`AdminEmail ${email} can't sign in: their account is disabled in the user pool. Making them the only admin would lock ` +
      'every admin out. Turn their sign-in back on (Restore in the Admin Center, or AdminEnableUser), or deploy with an admin who can sign in.');
  }
  let username = found?.Username;
  const alreadyAdmin = !!username && members.some((m) => m.Username === username);
  const needsInvite = !found || (!alreadyAdmin && found.UserStatus === 'FORCE_CHANGE_PASSWORD');
  let branded = true;
  if (needsInvite && InviteMessageFunctionArn) {
    const pool = (await cognito.send(new DescribeUserPoolCommand({ UserPoolId }))).UserPool;
    branded = pool?.LambdaConfig?.CustomMessage === InviteMessageFunctionArn;
  }

  let created = false;
  let invite: 'sent' | 'deferred' | 'none' = 'none';
  if (!found) {
    // Pools that sign in by email take the email as Username here.
    const r = await cognito.send(new AdminCreateUserCommand({
      UserPoolId, Username: email, DesiredDeliveryMediums: ['EMAIL'], ...(branded ? {} : { MessageAction: 'SUPPRESS' as const }),
      UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
    }));
    username = r.User!.Username!; created = true;
    invite = branded ? 'sent' : 'deferred';
  } else if (needsInvite) {
    // Never signed in: a fresh invitation (new temporary password). RESEND takes the email in an email-username pool.
    if (branded) await cognito.send(new AdminCreateUserCommand({ UserPoolId, Username: email, MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'] }));
    invite = branded ? 'sent' : 'deferred';
  }
  await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId, Username: username!, GroupName }));

  const removed: string[] = [];
  for (const u of members.filter((m) => m.Username !== username)) {
    await cognito.send(new AdminRemoveUserFromGroupCommand({ UserPoolId, Username: u.Username!, GroupName }));
    removed.push(emailOf(u) ?? u.Username!);
  }
  const inviteToken = invite === 'deferred' ? new Date().toISOString() : 'none';
  log('console.admin.set', { email, username, created, invite, removed, group: GroupName });
  return { PhysicalResourceId: physical, Data: { Username: username!, Created: String(created), Removed: removed.join(','), Invite: invite, InviteToken: inviteToken } };
}
