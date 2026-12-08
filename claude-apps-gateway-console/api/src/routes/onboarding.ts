// Onboarding: invite people into the gateway's Cognito pool so they can sign in to Claude Desktop through the
// gateway and receive their policy's configuration.
//
//   GET  /onboarding                 what an invite needs: allowed domains, groups, how mail is sent, Desktop URL
//   POST /people/invite              { emails, groups, consoleAccess, monthlyCapUsd, dryRun } → per-email preview or result
//                                    monthlyCapUsd: omitted = the console's default cap for new people; null = none
//   POST /people/:username/resend    re-send the invitation to someone who hasn't signed in yet
//
// Console access: `consoleAccess: 'viewer'` gives the NEW people in this invite view-only console access (the viewer
// group). The console's groups are refused in `groups`, admin is never on offer (it's set at deploy), and people who
// are already in the pool keep their access; change theirs from the People list or their page (routes/access.ts).
//
// Writes run on the local dev server in edit mode, or in the deployed Lambda only when the stack sets
// CONSOLE_ONBOARDING=on (see router.ts). Every write is scoped to this one pool and logged with the admin's email.
import {
  AdminAddUserToGroupCommand, AdminCreateUserCommand, DescribeUserPoolCommand, ListGroupsCommand, ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { getCtx } from '../core/ctx.js';
import { cached, invalidate, TTL } from '../core/cache.js';
import { HttpError, bad, ok, onboardingWrites, route, type Req, type Route } from '../core/http.js';
import { loadConfig } from '../core/config.js';
import { groupMatchMode, resolvePolicy, tokenGroupsFor } from './users.js';
import { setMonthlyCaps, toCents } from './caps.js';
import { getConsoleSettings } from '../core/console-settings.js';
import { refreshPeople } from '../core/directory.js';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const EMAIL = /^[^\s@<>"',;]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export const MAX_INVITES = 25;
/** API Gateway ends a request at 29 s. A batch stops starting new invites after this long, so it always answers with
 *  what it did; the rest come back as not_sent. */
export const INVITE_BUDGET_MS = 20_000;

async function groupNames(): Promise<string[]> {
  const { aws, s } = getCtx();
  return cached('onboarding:groupNames', TTL.medium, async () => {
    const out: string[] = []; let token: string | undefined;
    do {
      const r = await aws.cognito.send(new ListGroupsCommand({ UserPoolId: s.cognitoUserPoolId, Limit: 60, NextToken: token }));
      out.push(...(r.Groups ?? []).map((g) => g.GroupName!).filter(Boolean)); token = r.NextToken;
    } while (token);
    return out.sort();
  });
}
async function poolFacts() {
  const { aws, s } = getCtx();
  return cached('onboarding:pool', TTL.medium, async () => {
    const p = (await aws.cognito.send(new DescribeUserPoolCommand({ UserPoolId: s.cognitoUserPoolId }))).UserPool;
    return {
      adminCreateOnly: p?.AdminCreateUserConfig?.AllowAdminCreateUserOnly ?? null,
      inviteValidDays: p?.AdminCreateUserConfig?.UnusedAccountValidityDays ?? p?.Policies?.PasswordPolicy?.TemporaryPasswordValidityDays ?? null,
      emailSending: p?.EmailConfiguration?.EmailSendingAccount ?? 'COGNITO_DEFAULT',
      mfa: p?.MfaConfiguration ?? 'OFF',
    };
  });
}
/** Fresh lookup by email (not the cached directory), so a just-created user is never invited twice. */
async function findByEmail(email: string) {
  const { aws, s } = getCtx();
  const r = await aws.cognito.send(new ListUsersCommand({ UserPoolId: s.cognitoUserPoolId, Filter: `email = "${email.replace(/["\\]/g, '')}"`, Limit: 2 }));
  const u = r.Users?.[0];
  return u ? { username: u.Username!, status: u.UserStatus ?? 'UNKNOWN', enabled: u.Enabled !== false } : null;
}

export interface InviteRow {
  email: string;
  /** partial: the account exists but a later step (a group, Admin Center access or the cap) failed. not_sent: the batch
   *  ran out of time before this one. */
  outcome: 'ready' | 'invited' | 'partial' | 'exists' | 'invalid' | 'failed' | 'not_sent';
  message: string;
  policy: { index: number | null; label: string; desktop: boolean } | null;
  username?: string;
}

const actor = (req: Req) => String(req.claims.email ?? 'unknown');
const audit = (req: Req, evt: string, detail: Dict) => console.log(JSON.stringify({ evt, actor: actor(req), at: new Date().toISOString(), ...detail }));

export const onboardingRoutes: Route[] = [
  route('POST', '/people/invite', async (req) => {
    const { aws, s } = getCtx();
    const b = isObj(req.body) ? req.body : {};
    const raw = Array.isArray(b.emails) ? b.emails.map((x) => String(x)) : [];
    const groups = Array.isArray(b.groups) ? [...new Set(b.groups.map((x) => String(x)))] : [];
    const dryRun = b.dryRun !== false;
    const consoleAccess = b.consoleAccess === undefined || b.consoleAccess === 'none' ? 'none' : b.consoleAccess;
    if (consoleAccess !== 'none' && consoleAccess !== 'viewer') return bad("Set consoleAccess to 'none' or 'viewer'. Admin is set when the Admin Center is deployed.");
    const viewer = consoleAccess === 'viewer';
    const settings = await getConsoleSettings();
    const capIn = 'monthlyCapUsd' in b ? b.monthlyCapUsd : settings.defaultMonthlyCapUsd;
    const cap = toCents(capIn ?? null);
    if (!cap.ok) return bad(cap.message);
    const capUsd = cap.cents === null ? null : Number(cap.cents) / 100;
    const capText = capUsd === null ? '' : ` Monthly spend cap $${capUsd.toLocaleString('en-US', { maximumFractionDigits: 2 })}.`;
    const emails = [...new Set(raw.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (!emails.length) return bad('Add at least one email address.');
    if (emails.length > MAX_INVITES) return bad(`Invite at most ${MAX_INVITES} people at a time.`);
    const [cfg, known] = await Promise.all([loadConfig(aws, s), groupNames()]);
    const consoleGroups = groups.filter((g) => g === s.cognitoAdminGroup || g === s.cognitoViewerGroup);
    if (consoleGroups.length) return bad(`Invitations can't grant Admin Center access (${consoleGroups.join(', ')}). Use consoleAccess: 'viewer' instead.`);
    const unknownGroups = groups.filter((g) => !known.includes(g));
    if (unknownGroups.length) return bad(`These groups don't exist in Cognito: ${unknownGroups.join(', ')}.`);
    const domains = ((cfg.oidc.allowed_email_domains as string[] | undefined) ?? []).map((d) => d.toLowerCase());
    const mode = groupMatchMode(cfg);
    const policyFor = (email: string) => {
      const i = resolvePolicy(cfg.policies, tokenGroupsFor(mode, groups), email);
      const p = i === null ? null : cfg.policies[i];
      const label = p ? (p.isCatchAll ? 'Everyone (base)' : p.name ?? `policy #${i}`) : 'No policy (gateway defaults)';
      return { index: i, label, desktop: !!p?.effective.desktop };
    };
    const rows: InviteRow[] = [];
    const started = Date.now();
    for (const email of emails) {
      if (!EMAIL.test(email)) { rows.push({ email, outcome: 'invalid', message: 'Not an email address.', policy: null }); continue; }
      const domain = email.split('@').pop()!;
      if (domains.length && !domains.includes(domain)) { rows.push({ email, outcome: 'invalid', message: `The gateway only lets ${domains.join(', ')} sign in.`, policy: null }); continue; }
      const existing = await findByEmail(email);
      if (existing) {
        const base = existing.status === 'FORCE_CHANGE_PASSWORD' ? 'Already invited and hasn\'t signed in yet. Use Resend on their page.' : 'Already in the pool.';
        rows.push({ email, outcome: 'exists', message: viewer ? `${base} Their Admin Center access isn't changed here; set it from the People list.` : base, policy: policyFor(email), username: existing.username });
        continue;
      }
      const policy = policyFor(email);
      if (dryRun) { rows.push({ email, outcome: 'ready', message: (viewer ? 'Will be invited, with view-only Admin Center access.' : 'Will be invited.') + capText, policy }); continue; }
      if (Date.now() - started > INVITE_BUDGET_MS) {
        rows.push({ email, outcome: 'not_sent', message: 'Not sent: this batch ran out of time. Invite them again; anyone already invited shows as already in the pool.', policy });
        continue;
      }
      let username: string;
      let sub: string;
      try {
        const r = await aws.cognito.send(new AdminCreateUserCommand({
          UserPoolId: s.cognitoUserPoolId, Username: email, DesiredDeliveryMediums: ['EMAIL'],
          UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
        }));
        username = r.User?.Username ?? email;
        // The gateway keys spend caps by the OIDC sub, which in Cognito is the user's sub attribute.
        sub = r.User?.Attributes?.find((a) => a.Name === 'sub')?.Value ?? username;
      } catch (e) {
        const err = e as Error;
        rows.push({ email, outcome: 'failed', message: err.name === 'LimitExceededException' ? 'Cognito\'s email sending limit was reached. Try again later, or set up Amazon SES for the pool.' : err.message, policy });
        audit(req, 'console.invite.failed', { email, error: err.name });
        continue;
      }
      // The person exists from here on, whatever fails next: every later step runs, and the row and the audit entry say
      // which ones didn't, so the admin can finish them from the People list (inviting again says "already in the pool").
      const problems: string[] = [];
      const added: string[] = [];
      const notAdded: string[] = [];
      for (const g of groups) {
        try { await aws.cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: username, GroupName: g })); added.push(g); }
        catch (e) { notAdded.push(g); problems.push(`not added to ${g} (${(e as Error).message || (e as Error).name})`); }
      }
      let message = added.length ? `Invitation sent. Added to ${added.join(', ')}.` : 'Invitation sent.';
      let viewerSet = false;
      if (viewer) {
        try {
          await aws.cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: username, GroupName: s.cognitoViewerGroup }));
          message += ' View-only Admin Center access.';
          viewerSet = true;
        } catch (e) {
          problems.push(`Admin Center access wasn't set (${(e as Error).name === 'ResourceNotFoundException' ? `the ${s.cognitoViewerGroup} group doesn't exist yet` : (e as Error).message})`);
        }
      }
      let capSet = false;
      if (cap.cents !== null) {
        try {
          const [c] = await setMonthlyCaps([sub], cap.cents);
          if (c.ok) { message += capText; capSet = true; } else problems.push(`the spend cap wasn't set (${c.message})`);
        } catch (e) { problems.push(`the spend cap wasn't set (${(e as Error).message})`); }
      }
      audit(req, 'console.invite', { email, username, groups: added, consoleAccess: viewerSet ? 'viewer' : 'none', ...(problems.length ? { partial: true, groupsNotAdded: notAdded, consoleAccessNotSet: viewer && !viewerSet, capNotSet: cap.cents !== null && !capSet } : {}) });
      if (viewerSet) audit(req, 'console.access', { username, email, from: 'none', to: 'viewer' });
      if (capSet) audit(req, 'console.cap', { period: 'monthly', capUsd, users: [sub], via: 'invite' });
      if (problems.length) {
        const list = problems.join('; ');
        rows.push({ email, outcome: 'partial', message: `${message} But ${list}. Finish it from the People list.`, policy, username });
      } else rows.push({ email, outcome: 'invited', message, policy, username });
    }
    // The people just invited go into the shared directory copy, so People lists them on its next read.
    if (!dryRun) { await refreshPeople(rows.filter((r) => (r.outcome === 'invited' || r.outcome === 'partial') && r.username).map((r) => r.username!)).catch(() => {}); invalidate('onboarding:groupNames'); }
    return ok({ dryRun, groups, consoleAccess, monthlyCapUsd: capUsd, rows, groupMatch: mode });
  }),

  route('POST', '/people/:username/resend', async (req, p) => {
    const { aws, s } = getCtx();
    const all = await aws.cognito.send(new ListUsersCommand({ UserPoolId: s.cognitoUserPoolId, Filter: `username = "${p.username.replace(/["\\]/g, '')}"`, Limit: 1 }));
    const u = all.Users?.[0];
    if (!u) throw new HttpError(404, 'user_not_found');
    if (u.UserStatus !== 'FORCE_CHANGE_PASSWORD') return { status: 409, body: { error: 'already_signed_in', message: 'This person has already set a password, so there is no invitation to resend.' } };
    // In a pool that signs in by email, AdminCreateUser (RESEND included) takes the email, not the internal username.
    const email = u.Attributes?.find((a) => a.Name === 'email')?.Value;
    await aws.cognito.send(new AdminCreateUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: email ?? u.Username!, MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'] }));
    audit(req, 'console.invite.resend', { username: u.Username });
    await refreshPeople([u.Username!]).catch(() => {});
    return ok({ resent: true, username: u.Username });
  }),
];

/** Read side: everything the invite form needs. Served by the normal read-only router. */
export const onboardingReadRoutes: Route[] = [
  route('GET', '/onboarding', async (req) => {
    const { aws, s } = getCtx();
    const [cfg, groups, pool] = await Promise.all([loadConfig(aws, s), groupNames().catch(() => null), poolFacts().catch(() => null)]);
    const publicUrl = cfg.listen.public_url ?? s.gatewayPublicUrl;
    return ok({
      // Writes need the deploy to allow them AND the caller to be the admin (viewers see the form read-only).
      writable: onboardingWrites() && req.access?.role === 'admin',
      consoleGroups: [s.cognitoAdminGroup, s.cognitoViewerGroup],
      defaultMonthlyCapUsd: (await getConsoleSettings()).defaultMonthlyCapUsd,
      capsEnforced: cfg.admin.enabled,
      maxInvites: MAX_INVITES,
      allowedEmailDomains: (cfg.oidc.allowed_email_domains as string[] | undefined) ?? [],
      groups, groupMatch: groupMatchMode(cfg), pool,
      gateway: { publicUrl, bootstrapUrl: `${String(publicUrl).replace(/\/$/, '')}/user/bootstrap` },
      basePolicyServesDesktop: !!cfg.policies.find((p) => p.isCatchAll)?.effective.desktop,
    });
  }),
];
