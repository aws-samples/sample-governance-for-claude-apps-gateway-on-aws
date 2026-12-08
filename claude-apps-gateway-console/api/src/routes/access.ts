// Console access (who can open the console, and how).
//
//   GET /me                                    the caller's role, plus who the admin is
//   PUT /people/:username/console-access       { access: 'none' | 'viewer' }   admin only (the router refuses viewers)
//
// The admin can grant and remove VIEW access only. Admin itself is set when the stack is deployed
// (CONSOLE_ADMIN_EMAIL); this route refuses to change the admin, and never adds anyone to the admin group.
// Every change is logged as console.access with the admin's email.
import { AdminAddUserToGroupCommand, AdminListGroupsForUserCommand, AdminRemoveUserFromGroupCommand, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { getCtx } from '../core/ctx.js';
import { invalidate } from '../core/cache.js';
import { HttpError, bad, ok, route, type Route } from '../core/http.js';
import { accessCachePrefix, roleFor } from '../core/access.js';
import { refreshPeople } from '../core/directory.js';
import { quotaEnabled } from '../core/quota/store.js';

export const accessReadRoutes: Route[] = [
  route('GET', '/me', async (req) => {
    const { s } = getCtx();
    const a = req.access!;
    return ok({
      email: a.email, role: a.role, strayAdmin: !!a.strayAdmin,
      adminEmail: s.consoleAdminEmail ?? null, adminGroup: s.cognitoAdminGroup, viewerGroup: s.cognitoViewerGroup,
      // Spend cap requests are served (the web app shows My spend, Requests and the bell).
      ...(quotaEnabled() ? { quotaRequests: true } : {}),
    });
  }),
];

export const accessWriteRoutes: Route[] = [
  route('PUT', '/people/:username/console-access', async (req, p) => {
    const { aws, s } = getCtx();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { access?: unknown };
    const want = body.access;
    if (want !== 'none' && want !== 'viewer') return bad("Set access to 'none' or 'viewer'. Admin is set when the Admin Center is deployed.");
    const found = await aws.cognito.send(new ListUsersCommand({ UserPoolId: s.cognitoUserPoolId, Filter: `username = "${p.username.replace(/["\\]/g, '')}"`, Limit: 1 }));
    const u = found.Users?.[0];
    if (!u) throw new HttpError(404, 'user_not_found');
    const username = u.Username!;
    const email = u.Attributes?.find((x) => x.Name === 'email')?.Value?.toLowerCase() ?? null;
    const groups = ((await aws.cognito.send(new AdminListGroupsForUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: username }))).Groups ?? []).map((g) => g.GroupName!);
    const before = roleFor(groups, email);
    if (before.role === 'admin') return { status: 409, body: { error: 'is_admin', message: 'This is the admin. Admin is set when the Admin Center is deployed (CONSOLE_ADMIN_EMAIL).' } };

    const add = async (g: string) => aws.cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: username, GroupName: g }));
    const remove = async (g: string) => aws.cognito.send(new AdminRemoveUserFromGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: username, GroupName: g }));
    try {
      if (want === 'viewer' && !groups.includes(s.cognitoViewerGroup)) await add(s.cognitoViewerGroup);
      if (want === 'none') {
        if (groups.includes(s.cognitoViewerGroup)) await remove(s.cognitoViewerGroup);
        // Someone in the admin group who isn't the configured admin only ever had view access; removing is allowed.
        if (before.strayAdmin) await remove(s.cognitoAdminGroup);
      }
    } catch (e) {
      const err = e as Error;
      if (err.name === 'ResourceNotFoundException') return { status: 409, body: { error: 'group_missing', message: `The ${s.cognitoViewerGroup} group doesn't exist in Cognito yet. Deploy the Admin Center stack to create it.` } };
      throw e;
    }
    console.log(JSON.stringify({ evt: 'console.access', actor: req.access?.email ?? 'unknown', at: new Date().toISOString(), username, email, from: before.role ?? 'none', to: want }));
    await refreshPeople([username]).catch(() => {});
    invalidate(accessCachePrefix(username));
    return ok({ username, email, access: want === 'viewer' ? 'viewer' : null });
  }),
];
