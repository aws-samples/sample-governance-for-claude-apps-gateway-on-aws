// Console roles. Three tiers, all in the gateway's Cognito pool:
//   admin   member of the admin group AND the admin email set at deploy (CONSOLE_ADMIN_EMAIL): everything,
//           including granting and removing view access. Only the deploy can make someone admin.
//   viewer  member of the viewer group (granted from the console by the admin): every page, read-only.
//   none    everyone else, e.g. people who only use Claude Desktop: the console API refuses them.
//
// The deployed Lambda reads group membership live from Cognito (cached for a minute) instead of trusting the
// groups baked into the ID token, so removing someone's access takes effect within a minute, not at the end of
// their one-hour token. Local dev and tests use the claims as given.
import { AdminListGroupsForUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import { getCtx } from './ctx.js';
import { cached, TTL } from './cache.js';
import { quotaEnabled } from './quota/store.js';

// `member`: anyone else in the pool, when quota requests are on. They reach only the /me/*
// routes (router.ts): their own cap and spend, their requests, their notifications. roleFor() stays admin | viewer | null
// because the People views label console access with it; resolveAccess adds member for the request check.
export type Role = 'admin' | 'viewer' | 'member';
export interface Access {
  role: Role | null;
  email: string | null;
  username: string | null;
  /** Set when the caller is in the admin group but isn't the configured admin (treated as a viewer). */
  strayAdmin?: boolean;
}

export function claimGroups(claims: Record<string, unknown>): string[] {
  const g = claims['cognito:groups'];
  // API Gateway hands array claims to the Lambda as the string "[a b]".
  return Array.isArray(g) ? g.map(String) : typeof g === 'string' ? g.replace(/^\[|\]$/g, '').split(/[ ,]+/).filter(Boolean) : [];
}

/** Role for a set of groups + email, under the current settings. Shared by the request check and the People views. */
export function roleFor(groups: string[], email: string | null): { role: Role | null; strayAdmin: boolean } {
  const { s } = getCtx();
  const inAdmin = groups.includes(s.cognitoAdminGroup);
  const isConfigured = !s.consoleAdminEmail || (!!email && email.toLowerCase() === s.consoleAdminEmail);
  if (inAdmin && isConfigured) return { role: 'admin', strayAdmin: false };
  if (inAdmin) return { role: 'viewer', strayAdmin: true };
  return { role: groups.includes(s.cognitoViewerGroup) ? 'viewer' : null, strayAdmin: false };
}

const accessKey = (username: string) => `access:${username}`;
export const accessCachePrefix = (username?: string) => (username ? accessKey(username) : 'access:');

async function liveGroups(username: string): Promise<string[]> {
  const { aws, s } = getCtx();
  return cached(accessKey(username), TTL.medium, async () => {
    const out: string[] = []; let token: string | undefined;
    do {
      const r = await aws.cognito.send(new AdminListGroupsForUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: username, Limit: 60, NextToken: token }));
      out.push(...(r.Groups ?? []).map((g) => g.GroupName!).filter(Boolean)); token = r.NextToken;
    } while (token);
    return out;
  });
}

/** Fails closed: if Cognito can't be asked, the caller gets no role (the handler answers 503). */
export async function resolveAccess(claims: Record<string, unknown>, opts: { live: boolean }): Promise<Access> {
  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
  const username = String(claims['cognito:username'] ?? claims.sub ?? '') || null;
  const groups = opts.live ? (username ? await liveGroups(username) : []) : claimGroups(claims);
  const { role, strayAdmin } = roleFor(groups, email);
  const effective: Role | null = role ?? (quotaEnabled() && username ? 'member' : null);
  return { role: effective, email, username, ...(strayAdmin ? { strayAdmin } : {}) };
}
