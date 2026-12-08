// Groups: the Cognito groups policies and caps can match, who is in each, which policy
// each selects, and its caps. Console groups (console access) and `<pool>_<IdP>` groups (federation) aren't listed
// and can't be changed here. Writes are admin only and live in Cognito / the admin API (no gateway deploy):
//
//   POST /groups                     { name, description?, members?: [username] }   create, then add people
//   POST /groups/:name/members       { add?: [username], remove?: [username] }       per-person results
//   POST /groups/:name/delete        { confirm: <name> }                              delete the group, then its caps
//
// Reads: GET /groups, GET /groups/:name/preview?add=&remove= (who moves to which policy and cap),
// GET /groups/:name/impact (what deleting it does). Every write logs console.group.
import { AdminAddUserToGroupCommand, AdminRemoveUserFromGroupCommand, CreateGroupCommand, DeleteGroupCommand, type GroupType } from '@aws-sdk/client-cognito-identity-provider';
import { getCtx } from '../core/ctx.js';
import { invalidate, TTL } from '../core/cache.js';
import { bad, HttpError, ok, onboardingWrites, q1, route, type Req, type Route } from '../core/http.js';
import { loadConfig } from '../core/config.js';
import { insightsOrNull, AUDIT_FIELDS } from '../core/logs.js';
import { adminSend, AdminUnavailable, cents } from '../core/admin.js';
import { directory, groupMatchMode, resolvePolicy, tokenGroupsFor, type GroupMatch } from './users.js';
import { directorySnapshot, patchGroupCreated, patchGroupDeleted, patchMembership } from '../core/directory.js';
import { accessIndex, allLimits, type AccessOf } from './quotas.js';
import { cantSignIn } from '../shared/access.js';
import { policyLabel } from '../shared/policyEdit.js';
import { capResolver, type Cap } from '../shared/caps.js';

type Cfg = Awaited<ReturnType<typeof loadConfig>>;
type Person = Awaited<ReturnType<typeof directory>>[number];
export const MAX_MEMBERS_PER_CALL = 200;
/** Cognito's GroupName rule: 1–128 letters, marks, symbols, numbers or punctuation (no spaces). */
const GROUP_RE = /^[\p{L}\p{M}\p{S}\p{N}\p{P}]{1,128}$/u;
const USERNAME_RE = /^[\p{L}\p{M}\p{S}\p{N}\p{P}]{1,128}$/u;
const actor = (req: Req) => req.access?.email ?? String(req.claims.email ?? 'unknown');
const audit = (req: Req, detail: Record<string, unknown>) => console.log(JSON.stringify({ evt: 'console.group', actor: actor(req), at: new Date().toISOString(), ...detail }));

/** Why a group can't be managed here, or null. */
export function reservedReason(name: string): string | null {
  const { s } = getCtx();
  if (name === s.cognitoAdminGroup || name === s.cognitoViewerGroup) return `${name} is reserved for Admin Center access; manage it from People.`;
  if (name.startsWith(`${s.cognitoUserPoolId}_`)) return `${name} is created by Cognito for a federated identity provider.`;
  return null;
}

/** Every group, from the directory snapshot (read with it, and patched by this page's writes). */
async function allGroups(): Promise<GroupType[]> {
  return (await directorySnapshot()).groups.map((g) => ({ GroupName: g.name, Description: g.description ?? undefined, CreationDate: g.created ? new Date(g.created) : undefined }));
}

const label = (cfg: Cfg, i: number | null) => (i === null ? 'No policy (gateway defaults)' : policyLabel(cfg.policies[i]));
/** Which policy a group's members get: the first policy naming the group, unless an earlier one wins first. */
export function groupPolicy(cfg: Cfg, mode: GroupMatch, group: string, members: Person[]) {
  const at = cfg.policies.findIndex((p) => p.match.groups?.includes(group));
  if (at < 0) {
    const fallsTo = resolvePolicy(cfg.policies, [group], members[0]?.email ?? null);
    return { state: 'none' as const, index: null, label: null, fallsTo: { index: fallsTo, label: label(cfg, fallsTo) } };
  }
  const idx = cfg.policies[at].index;
  // Resolve each member with their real groups; with no members, a hypothetical member with only this group.
  const got = (members.length ? members.map((m) => resolvePolicy(cfg.policies, tokenGroupsFor(mode === 'unknown' ? 'directory' : mode, m.groups), m.email)) : [resolvePolicy(cfg.policies, [group], cfg.policies[at].match.email_domain ? `x@${cfg.policies[at].match.email_domain.replace(/^@/, '')}` : null)]);
  const earlier = got.filter((g): g is number => g !== null && g < idx);
  if (earlier.length && earlier.length === got.length) return { state: 'shadowed' as const, index: idx, label: label(cfg, idx), shadowedBy: { index: earlier[0], label: label(cfg, earlier[0]) } };
  return { state: 'selects' as const, index: idx, label: label(cfg, idx), ...(earlier.length ? { partlyShadowed: earlier.length } : {}) };
}

async function capsOrNull(): Promise<{ caps: Cap[] | null; message?: string }> {
  try { return { caps: (await allLimits()).map((l) => ({ id: l.id, scope: l.scope, period: l.period, amountUsd: cents(l.amount) })) }; }
  catch (e) { return { caps: null, message: (e as Error).message }; }
}

/** The groups claim, and whether a member has actually been served a group policy (computed on view). */
async function claimState(cfg: Cfg, mode: GroupMatch) {
  if (mode === 'none') return { state: 'not_set' as const, claim: cfg.oidc.groups_claim ?? null };
  if (mode === 'unknown') return { state: 'unknown' as const, claim: cfg.oidc.groups_claim ?? null, issuer: String(cfg.oidc.issuer ?? '') };
  const groupPolicies = cfg.policies.filter((p) => p.match.groups?.length).map((p) => p.index);
  if (!groupPolicies.length) return { state: 'waiting' as const, claim: cfg.oidc.groups_claim, reason: 'No group policy yet.' };
  const { aws, s } = getCtx();
  const to = new Date(Math.ceil(Date.now() / 3600e3) * 3600e3), from = new Date(to.getTime() - 30 * 86400e3);
  // Optional for the page: 8 s, and a failure is remembered for 5 minutes (a 30-day query can take longer than a
  // request may at thousands of people; it used to add its full 25 s to every Groups load).
  const rows = await insightsOrNull(aws, s.logGroup, `${AUDIT_FIELDS} | filter evt in ["desktop_bootstrap.serve","managed.serve"] and policy_index in [${groupPolicies.join(',')}] | stats count() as n, max(@timestamp) as last`, from, to, { ttl: TTL.long, deadlineMs: 8_000 });
  if (rows === null) return { state: 'waiting' as const, claim: cfg.oidc.groups_claim, reason: 'the 30-day check of the gateway logs didn\'t finish in time; it runs again in a few minutes' };
  const n = Number(rows[0]?.n ?? 0);
  return n > 0 ? { state: 'confirmed' as const, claim: cfg.oidc.groups_claim, lastServed: rows[0]?.last ?? null } : { state: 'waiting' as const, claim: cfg.oidc.groups_claim };
}

async function context() {
  const { aws, s } = getCtx();
  const [cfg, people, accessOf] = await Promise.all([loadConfig(aws, s), directory(), accessIndex()]);
  const mode = groupMatchMode(cfg);
  return { cfg, people, mode, accessOf };
}

/** Where a person lands (policy + monthly cap) if their groups become `groups`. */
function landing(cfg: Cfg, mode: GroupMatch, p: Person, groups: string[], caps: Cap[] | null) {
  const policy = resolvePolicy(cfg.policies, tokenGroupsFor(mode, groups), p.email);
  const cap = caps ? monthlyResolver(caps, cfg.admin.groupLimitMode === 'max' ? 'max' : 'min')({ sub: p.sub, groups }) : null;
  return { policy: { index: policy, label: label(cfg, policy) }, monthlyCap: cap };
}
// One index per caps list (a request's, never changed after it's read): a group's move preview resolves everyone
// twice (before and after), 1,900 people × 3,629 caps for engineering in the scale test.
const resolvers = new WeakMap<Cap[], Partial<Record<'min' | 'max', ReturnType<typeof capResolver>>>>();
function monthlyResolver(caps: Cap[], mode: 'min' | 'max') {
  const m = resolvers.get(caps) ?? resolvers.set(caps, {}).get(caps)!;
  return (m[mode] ??= capResolver(caps, 'monthly', mode));
}
function moveRow(cfg: Cfg, mode: GroupMatch, p: Person, after: string[], caps: Cap[] | null, accessOf: AccessOf) {
  const access = accessOf(p.sub);
  return { username: p.username, sub: p.sub, email: p.email, access, suspended: cantSignIn(access), from: landing(cfg, mode, p, p.groups, caps), to: landing(cfg, mode, p, after, caps) };
}

function needGroup(name: string) {
  if (!GROUP_RE.test(name)) throw new HttpError(400, 'bad_group', 'Group names are 1–128 letters, digits or punctuation, with no spaces.');
  const r = reservedReason(name);
  if (r) throw new HttpError(403, 'reserved_group', r);
}
const usernames = (v: unknown): string[] => {
  const list = Array.isArray(v) ? [...new Set(v.map(String))] : [];
  if (list.some((u) => !USERNAME_RE.test(u))) throw new HttpError(400, 'bad_username', 'Unknown person.');
  return list;
};
const cognitoMessage = (e: unknown) => {
  const err = e as Error;
  if (err.name === 'UserNotFoundException') return 'This person isn\'t in the user pool.';
  if (err.name === 'ResourceNotFoundException') return 'The group no longer exists.';
  if (/AccessDenied|not authorized/i.test(err.message)) return 'The Admin Center\'s IAM role isn\'t allowed to change Cognito groups.';
  return `${err.name}: ${err.message}`;
};

export const groupReadRoutes: Route[] = [
  route('GET', '/groups', async (req) => {
    // All at once: the caps list and the claim check used to wait for everyone's access (~14 s cold at 5,000 people).
    const { aws, s } = getCtx(); const cfg0 = await loadConfig(aws, s);
    const [{ cfg, people, mode, accessOf }, { caps, message: capsMessage }, claim] = await Promise.all([context(), capsOrNull(), claimState(cfg0, groupMatchMode(cfg0))]);
    // Another IdP's claim: Cognito membership isn't what the gateway sees, so list the names policies and caps use.
    const managedElsewhere = mode === 'unknown';
    const names = managedElsewhere
      ? [...new Set([...cfg.policies.flatMap((p) => p.match.groups ?? []), ...(caps ?? []).filter((c) => c.scope.type === 'rbac_group').map((c) => c.scope.rbac_group_id!)])].map((n) => ({ GroupName: n } as GroupType))
      : (await allGroups()).filter((g) => !reservedReason(g.GroupName!));
    const groups = names.map((g) => {
      const name = g.GroupName!;
      const members = managedElsewhere ? [] : people.filter((p) => p.groups.includes(name));
      return {
        name, description: g.Description ?? null, created: g.CreationDate?.toISOString() ?? null,
        members: managedElsewhere ? null : members.map((m) => ({ username: m.username, sub: m.sub, email: m.email, status: m.status, enabled: m.enabled, access: accessOf(m.sub), suspended: cantSignIn(accessOf(m.sub)) })),
        policy: groupPolicy(cfg, mode, name, members),
        caps: caps ? caps.filter((c) => c.scope.type === 'rbac_group' && c.scope.rbac_group_id === name).map((c) => ({ id: c.id, period: c.period, amountUsd: c.amountUsd })) : null,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    const dir = await directorySnapshot();
    return ok({ groups, claim, groupMatch: mode, managedElsewhere, writable: onboardingWrites() && req.access?.role === 'admin', capsAvailable: !!caps, capsMessage: capsMessage ?? null, groupLimitMode: cfg.admin.groupLimitMode ?? 'min',
      directory: { readAt: dir.builtAt, failedGroups: dir.failedGroups },
      consoleGroups: [getCtx().s.cognitoAdminGroup, getCtx().s.cognitoViewerGroup] });
  }),
  // Who moves where if these people join or leave the group.
  route('GET', '/groups/:name/preview', async (req, p) => {
    const { cfg, people, mode, accessOf } = await context();
    const { caps } = await capsOrNull();
    const list = (k: string) => (q1(req.query, k) ?? '').split(',').filter(Boolean);
    const add = list('add'), remove = list('remove');
    const rows = [
      ...add.map((u) => people.find((x) => x.username === u)).filter((x): x is Person => !!x).map((x) => ({ ...moveRow(cfg, mode, x, [...new Set([...x.groups, p.name])], caps, accessOf), change: 'add' as const, already: x.groups.includes(p.name) })),
      ...remove.map((u) => people.find((x) => x.username === u)).filter((x): x is Person => !!x).map((x) => ({ ...moveRow(cfg, mode, x, x.groups.filter((g) => g !== p.name), caps, accessOf), change: 'remove' as const, already: !x.groups.includes(p.name) })),
    ];
    return ok({ group: p.name, rows, groupMatch: mode });
  }),
  // What deleting the group does.
  route('GET', '/groups/:name/impact', async (_req, p) => {
    const { cfg, people, mode, accessOf } = await context();
    const { caps } = await capsOrNull();
    const members = people.filter((x) => x.groups.includes(p.name));
    const without = people.map((x) => ({ ...x, groups: x.groups.filter((g) => g !== p.name) }));
    // Group policies that nobody would match afterwards (every group they name is then empty).
    const orphaned = cfg.policies.filter((pol) => pol.match.groups?.includes(p.name) && !pol.match.groups.some((g) => g !== p.name && without.some((x) => x.groups.includes(g)))).map((pol) => ({ index: pol.index, label: policyLabel(pol) }));
    return ok({
      group: p.name, moves: members.map((x) => moveRow(cfg, mode, x, x.groups.filter((g) => g !== p.name), caps, accessOf)),
      policiesMatchingNobody: orphaned,
      caps: caps ? caps.filter((c) => c.scope.type === 'rbac_group' && c.scope.rbac_group_id === p.name).map((c) => ({ id: c.id, period: c.period, amountUsd: c.amountUsd })) : null,
    });
  }),
];

export interface MemberResult { username: string; change: 'add' | 'remove'; ok: boolean; message: string }
async function changeMembers(group: string, add: string[], remove: string[]): Promise<MemberResult[]> {
  const { aws, s } = getCtx();
  const out: MemberResult[] = [];
  for (const [change, list] of [['add', add], ['remove', remove]] as const) for (const username of list) {
    try {
      await aws.cognito.send(change === 'add'
        ? new AdminAddUserToGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: username, GroupName: group })
        : new AdminRemoveUserFromGroupCommand({ UserPoolId: s.cognitoUserPoolId, Username: username, GroupName: group }));
      out.push({ username, change, ok: true, message: change === 'add' ? 'Added.' : 'Removed.' });
    } catch (e) { out.push({ username, change, ok: false, message: cognitoMessage(e) }); }
  }
  // The shared directory copy gets the changes that landed, so every instance shows them on its next read.
  await patchMembership(group, out.filter((r) => r.ok && r.change === 'add').map((r) => r.username), out.filter((r) => r.ok && r.change === 'remove').map((r) => r.username)).catch(() => {});
  invalidate('cognito:'); invalidate('access:');
  return out;
}
async function refuseManagedElsewhere() {
  const { aws, s } = getCtx();
  if (groupMatchMode(await loadConfig(aws, s)) === 'unknown') throw new HttpError(409, 'managed_elsewhere', 'Groups come from your identity provider, so membership is managed there.');
}

export const groupWriteRoutes: Route[] = [
  route('POST', '/groups', async (req) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { name?: unknown; description?: unknown; members?: unknown };
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    needGroup(name);
    await refuseManagedElsewhere();
    const description = typeof b.description === 'string' && b.description.trim() ? b.description.trim().slice(0, 2048) : undefined;
    const members = usernames(b.members);
    if (members.length > MAX_MEMBERS_PER_CALL) return bad(`Add at most ${MAX_MEMBERS_PER_CALL} people at a time.`);
    const { aws, s } = getCtx();
    try { await aws.cognito.send(new CreateGroupCommand({ UserPoolId: s.cognitoUserPoolId, GroupName: name, Description: description })); }
    catch (e) {
      const err = e as Error;
      if (err.name === 'GroupExistsException') return { status: 409, body: { error: 'exists', field: 'name', message: `A group named ${name} already exists.` } };
      if (err.name === 'LimitExceededException') return { status: 409, body: { error: 'limit', field: 'name', message: 'The user pool has reached its group limit.' } };
      if (/AccessDenied|not authorized/i.test(err.message)) return { status: 403, body: { error: 'denied', field: 'name', message: 'The Admin Center\'s IAM role isn\'t allowed to create Cognito groups.' } };
      throw e;
    }
    await patchGroupCreated({ name, description: description ?? null, created: new Date().toISOString() }).catch(() => {});
    invalidate('cognito:');
    const results = members.length ? await changeMembers(name, members, []) : [];
    audit(req, { action: 'create', group: name, description: description ?? null, users: members, failed: results.filter((r) => !r.ok).map((r) => r.username) });
    return { status: 201, body: { created: name, results, lands: 'Live in Cognito. Members get the group at their next gateway session.' } };
  }),
  route('POST', '/groups/:name/members', async (req, p) => {
    needGroup(p.name);
    await refuseManagedElsewhere();
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { add?: unknown; remove?: unknown };
    const add = usernames(b.add), remove = usernames(b.remove);
    if (!add.length && !remove.length) return bad('Pick at least one person.');
    if (add.length + remove.length > MAX_MEMBERS_PER_CALL) return bad(`Change at most ${MAX_MEMBERS_PER_CALL} people at a time.`);
    const results = await changeMembers(p.name, add, remove);
    audit(req, { action: 'members', group: p.name, added: add, removed: remove, failed: results.filter((r) => !r.ok).map((r) => r.username) });
    return ok({ group: p.name, results, lands: 'Live in Cognito. People feel it at their next gateway session.' });
  }),
  route('POST', '/groups/:name/delete', async (req, p) => {
    needGroup(p.name);
    await refuseManagedElsewhere();
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { confirm?: unknown };
    if (b.confirm !== p.name) return bad('Type the group name to confirm.');
    const { aws, s } = getCtx();
    const { caps } = await capsOrNull();
    const mine = (caps ?? []).filter((c) => c.scope.type === 'rbac_group' && c.scope.rbac_group_id === p.name);
    try { await aws.cognito.send(new DeleteGroupCommand({ UserPoolId: s.cognitoUserPoolId, GroupName: p.name })); }
    catch (e) { const m = cognitoMessage(e); return { status: (e as Error).name === 'ResourceNotFoundException' ? 404 : 502, body: { error: 'delete_failed', message: m } }; }
    await patchGroupDeleted(p.name).catch(() => {});
    invalidate('cognito:'); invalidate('access:');
    // The group is gone first, so a cap that fails to delete is reported (and can be removed from Spend limits).
    const capResults: Array<{ id: string; period: string; ok: boolean; message: string }> = [];
    for (const c of mine) {
      try { await adminSend(aws, s, 'DELETE', `/v1/organizations/spend_limits/${encodeURIComponent(c.id!)}`); capResults.push({ id: c.id!, period: c.period, ok: true, message: 'Cap removed.' }); }
      catch (e) { capResults.push({ id: c.id!, period: c.period, ok: false, message: e instanceof AdminUnavailable ? e.message : (e as Error).message }); }
    }
    invalidate('admin:');
    audit(req, { action: 'delete', group: p.name, caps: capResults.map((c) => `${c.period}:${c.ok ? 'removed' : 'failed'}`), capsUnknown: caps === null });
    return ok({ deleted: p.name, caps: capResults, capsUnknown: caps === null });
  }),
];
