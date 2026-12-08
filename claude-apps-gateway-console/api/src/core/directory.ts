// The Cognito directory (everyone, with their groups), kept for the console as one snapshot that every API instance
// reads. At 5,000 people the old read (ListUsers, then one AdminListGroupsForUser per person, all at once) stopped at
// 2,000 people and, against Cognito's per-account limit of 50/s for that call, dropped most people's groups without
// saying so (scale test 2026-11-04). Here instead:
//
//   ListUsers (60 a page) + ListGroups + ListUsersInGroup per group (60 a page): ~300 calls for 5,000 people in 72
//   groups, paced under the UserList limit (30/s per account, shared with every other ListUsers caller), so ~15 s.
//
// Where: directory.json in the console stack's directory bucket (DIRECTORY_S3_URI; every instance reads one copy),
// or <localDir>/directory.json (DIRECTORY_STORE=local), or this process's memory (tests, the local dev server).
// Freshness: the scheduled refresh (EventBridge, see handler.ts) rebuilds it every few minutes. A read that finds it
// older than MAX_AGE_MS serves it anyway and starts a rebuild alongside (one per instance, under the lease
// directory.lock), so only the very first read ever waits for a build. Console writes (group members, console access,
// invite, suspend, restore, remove) patch it at once, so a page refetched after a write shows the change; a build
// that was reading Cognito meanwhile keeps the patch (mergeWrites). A group that can't be read keeps its members from
// the previous copy and is listed in `failedGroups`, so pages say membership may be out of date instead of showing
// nobody in it.
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  AdminListGroupsForUserCommand, ListGroupsCommand, ListUsersCommand, ListUsersInGroupCommand, type GroupType, type UserType,
} from '@aws-sdk/client-cognito-identity-provider';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { getCtx, markPending } from './ctx.js';
import { cached, invalidate } from './cache.js';

export interface DirPerson {
  username: string; sub: string; email: string | null; emailVerified: boolean; status: string; enabled: boolean;
  created: string | null; modified: string | null; groups: string[];
  /** Cognito's `name`, else `given_name family_name`; null without either. Absent in
   *  snapshots stored before this field (read as null). */
  name?: string | null;
}
export interface DirGroup { name: string; description: string | null; created: string | null }
export interface DirectorySnapshot {
  version: 1; builtAt: string; buildMs: number; people: DirPerson[]; groups: DirGroup[];
  /** Groups whose members couldn't be read in the last build (their members are from the copy before). */
  failedGroups: string[];
}

/** Older than this, a read rebuilds (when it wins the lease). The scheduled refresh normally keeps it younger. */
export const MAX_AGE_MS = 5 * 60_000;
/** The scheduled refresh rebuilds once the copy is this old. */
export const REFRESH_AFTER_MS = 3 * 60_000;
/** A build that holds the lease longer than this is presumed dead. */
const LEASE_MS = 60_000;
/** Cognito UserList calls (ListUsers + ListUsersInGroup) per second; the account limit is 30, other callers need room. */
export const USERLIST_RPS = 20;
const GROUPS_RPS = 10;
const CONCURRENCY = 4;
/** How long this instance trusts its in-memory copy before checking storage again. */
const MEMORY_MS = 5_000;
const KEY = 'directory.json';
const LOCK = 'directory.lock';

const attr = (u: UserType, name: string) => u.Attributes?.find((a) => a.Name === name)?.Value;
export const toPerson = (u: UserType, groups: string[]): DirPerson => ({
  username: u.Username!, sub: attr(u, 'sub') ?? u.Username!, email: attr(u, 'email') ?? null, emailVerified: attr(u, 'email_verified') === 'true',
  status: u.UserStatus ?? 'UNKNOWN', enabled: u.Enabled !== false, created: u.UserCreateDate ? new Date(u.UserCreateDate).toISOString() : null,
  modified: u.UserLastModifiedDate ? new Date(u.UserLastModifiedDate).toISOString() : null, groups: [...groups].sort(),
  name: personName(u),
});
/** The person's display name from the standard attributes, trimmed; null when there is none. */
function personName(u: UserType): string | null {
  const full = attr(u, 'name')?.trim();
  if (full) return full.slice(0, 200);
  const parts = [attr(u, 'given_name'), attr(u, 'family_name')].map((x) => x?.trim()).filter(Boolean);
  return parts.length ? parts.join(' ').slice(0, 200) : null;
}

/** At most `rps` calls a second from this build (a simple spacing gate shared by its workers). */
function pacer(rps: number) {
  let next = 0;
  return async () => { const now = Date.now(); const at = Math.max(now, next); next = at + 1000 / rps; if (at > now) await new Promise((r) => setTimeout(r, at - now)); };
}
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

/** Read everyone and every group's members from Cognito. `prev` supplies members for groups that fail to read. */
export async function buildDirectory(prev?: DirectorySnapshot | null): Promise<DirectorySnapshot> {
  const { aws, s } = getCtx();
  const t0 = Date.now();
  const userList = pacer(USERLIST_RPS), groupList = pacer(GROUPS_RPS);
  const users: UserType[] = [];
  let token: string | undefined;
  do { await userList(); const r = await aws.cognito.send(new ListUsersCommand({ UserPoolId: s.cognitoUserPoolId, Limit: 60, PaginationToken: token })); users.push(...(r.Users ?? [])); token = r.PaginationToken; } while (token);
  const groups: GroupType[] = [];
  let gt: string | undefined;
  do { await groupList(); const r = await aws.cognito.send(new ListGroupsCommand({ UserPoolId: s.cognitoUserPoolId, Limit: 60, NextToken: gt })); groups.push(...(r.Groups ?? [])); gt = r.NextToken; } while (gt);
  const member = new Map<string, Set<string>>();
  const add = (u: string, g: string) => (member.get(u) ?? member.set(u, new Set()).get(u)!).add(g);
  const failed: string[] = [];
  await pool(groups, CONCURRENCY, async (g) => {
    const name = g.GroupName!;
    const got: string[] = [];
    try {
      let nt: string | undefined;
      do { await userList(); const r = await aws.cognito.send(new ListUsersInGroupCommand({ UserPoolId: s.cognitoUserPoolId, GroupName: name, Limit: 60, NextToken: nt })); for (const u of r.Users ?? []) got.push(u.Username!); nt = r.NextToken; } while (nt);
      for (const u of got) add(u, name);
    } catch {
      failed.push(name);
      for (const p of prev?.people ?? []) if (p.groups.includes(name)) add(p.username, name);
    }
  });
  return {
    version: 1, builtAt: new Date().toISOString(), buildMs: Date.now() - t0,
    people: users.map((u) => toPerson(u, [...(member.get(u.Username!) ?? [])])),
    groups: groups.map((g) => ({ name: g.GroupName!, description: g.Description ?? null, created: g.CreationDate ? new Date(g.CreationDate).toISOString() : null })).sort((a, b) => a.name.localeCompare(b.name)),
    failedGroups: failed.sort(),
  };
}

/* ---------- storage: config bucket, local dir, or memory ---------- */
type Store = { kind: 'bucket'; bucket: string; prefix: string } | { kind: 'local'; dir: string } | { kind: 'memory' };
function store(): Store {
  const { s } = getCtx();
  const m = s.directoryS3Uri ? /^s3:\/\/([^/]+)\/?(.*)$/.exec(s.directoryS3Uri) : null;
  if (m && s.directoryStore !== 'memory') return { kind: 'bucket', bucket: m[1], prefix: m[2] && !m[2].endsWith('/') ? `${m[2]}/` : m[2] };
  if (s.directoryStore === 'local' && s.localDir) return { kind: 'local', dir: s.localDir };
  return { kind: 'memory' };
}
const notFound = (e: unknown) => { const n = (e as { name?: string; code?: string }).name ?? ''; return n === 'NoSuchKey' || n === 'NotFound' || (e as { code?: string }).code === 'ENOENT' || (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404; };
const conflict = (e: unknown) => { const n = (e as { name?: string }).name ?? ''; return n === 'PreconditionFailed' || n === 'ConditionalRequestConflict' || (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412 || (e as { code?: string }).code === 'EEXIST'; };

async function readStored(st: Exclude<Store, { kind: 'memory' }>): Promise<{ snap: DirectorySnapshot; etag: string | null } | null> {
  const { aws } = getCtx();
  try {
    if (st.kind === 'bucket') {
      const r = await aws.s3.send(new GetObjectCommand({ Bucket: st.bucket, Key: st.prefix + KEY }));
      return { snap: JSON.parse(await r.Body!.transformToString()) as DirectorySnapshot, etag: r.ETag ?? null };
    }
    const text = await readFile(path.join(st.dir, 'directory.json'), 'utf8');
    return { snap: JSON.parse(text) as DirectorySnapshot, etag: String(text.length) + ':' + (JSON.parse(text) as DirectorySnapshot).builtAt };
  } catch (e) { if (notFound(e)) return null; throw e; }
}
/** Write the snapshot; with `ifMatch`, only over that exact copy (a patch or another build in between wins). */
async function writeStored(st: Exclude<Store, { kind: 'memory' }>, snap: DirectorySnapshot, ifMatch?: string | null): Promise<boolean> {
  const { aws } = getCtx();
  const body = JSON.stringify(snap);
  try {
    if (st.kind === 'bucket') { await aws.s3.send(new PutObjectCommand({ Bucket: st.bucket, Key: st.prefix + KEY, Body: body, ContentType: 'application/json', ...(ifMatch ? { IfMatch: ifMatch } : {}) })); return true; }
    if (ifMatch) { const cur = await readStored(st); if (cur && cur.etag !== ifMatch) return false; }
    await mkdir(st.dir, { recursive: true }); await writeFile(path.join(st.dir, 'directory.json'), body); return true;
  } catch (e) { if (conflict(e)) return false; throw e; }
}
/** Take the build lease: create the lock object only if it doesn't exist; a lock older than LEASE_MS is taken over. */
async function takeLease(st: Exclude<Store, { kind: 'memory' }>): Promise<boolean> {
  const { aws } = getCtx();
  const body = JSON.stringify({ until: Date.now() + LEASE_MS });
  const create = async () => {
    if (st.kind === 'bucket') await aws.s3.send(new PutObjectCommand({ Bucket: st.bucket, Key: st.prefix + LOCK, Body: body, IfNoneMatch: '*' }));
    else { await mkdir(st.dir, { recursive: true }); await writeFile(path.join(st.dir, 'directory.lock'), body, { flag: 'wx' }); }
  };
  try { await create(); return true; } catch (e) { if (!conflict(e)) throw e; }
  // Held: take it over only if it has expired (its holder died mid-build).
  try {
    const text = st.kind === 'bucket' ? await (await aws.s3.send(new GetObjectCommand({ Bucket: st.bucket, Key: st.prefix + LOCK }))).Body!.transformToString() : await readFile(path.join(st.dir, 'directory.lock'), 'utf8');
    if (Number((JSON.parse(text) as { until?: number }).until ?? 0) > Date.now()) return false;
    await releaseLease(st);
    await create(); return true;
  } catch { return false; }
}
async function releaseLease(st: Exclude<Store, { kind: 'memory' }>): Promise<void> {
  const { aws } = getCtx();
  try { if (st.kind === 'bucket') await aws.s3.send(new DeleteObjectCommand({ Bucket: st.bucket, Key: st.prefix + LOCK })); else await unlink(path.join(st.dir, 'directory.lock')); } catch { /* gone already */ }
}

const age = (s: DirectorySnapshot) => Date.now() - Date.parse(s.builtAt);

/**
 * The fresh build, keeping what console writes changed while it read Cognito: whatever differs between `base` (the copy
 * the build started from) and `now` (the stored copy, patched since) is taken from `now`. People a write changed, added
 * or removed; groups a write created or deleted.
 */
export function mergeWrites(base: DirectorySnapshot, now: DirectorySnapshot, fresh: DirectorySnapshot): DirectorySnapshot {
  const was = new Map(base.people.map((p) => [p.username, JSON.stringify(p)]));
  const is = new Map(now.people.map((p) => [p.username, p]));
  const people = new Map(fresh.people.map((p) => [p.username, p]));
  for (const [u, p] of is) if (was.get(u) !== JSON.stringify(p)) people.set(u, p);
  for (const u of was.keys()) if (!is.has(u)) people.delete(u);
  const had = new Set(base.groups.map((g) => g.name)), has = new Map(now.groups.map((g) => [g.name, g]));
  const groups = new Map(fresh.groups.map((g) => [g.name, g]));
  for (const [n, g] of has) if (!had.has(n)) groups.set(n, g);
  const deleted = new Set([...had].filter((n) => !has.has(n)));
  for (const n of deleted) groups.delete(n);
  return {
    ...fresh,
    people: [...people.values()].map((p) => (p.groups.some((g) => deleted.has(g)) ? { ...p, groups: p.groups.filter((g) => !deleted.has(g)) } : p)),
    groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Build and store under the lease. null: someone else holds it, or the copy kept changing under it. */
async function rebuild(st: Exclude<Store, { kind: 'memory' }>, prev: { snap: DirectorySnapshot; etag: string | null } | null): Promise<DirectorySnapshot | null> {
  if (!(await takeLease(st))) return null;
  try {
    const fresh = await buildDirectory(prev?.snap);
    // Written only over the copy it started from. A console write in between (a patch) used to make the build give up,
    // so with an admin making changes the copy could go unrefreshed (scale test 2026-11-04): now the write is merged in.
    let out = fresh, etag = prev?.etag ?? undefined;
    for (let i = 0; i < 3; i++) {
      if (await writeStored(st, out, etag)) return out;
      const now = await readStored(st);
      if (!now || !prev) return null;
      out = mergeWrites(prev.snap, now.snap, fresh); etag = now.etag ?? undefined;
    }
    return null;
  } finally { await releaseLease(st); }
}

/** This instance's rebuild of a copy that read as too old, if one is running (a read starts it and doesn't wait). */
let building: Promise<void> | null = null;
/** Test-only: wait for that rebuild. */
export const __rebuildingForTests = () => building ?? Promise.resolve();
/** How long the very first read waits for the refresher's copy before answering "still reading". */
export const FIRST_READ_WAIT_MS = 20_000;
/** The directory's very first read is still running (the router answers 202; the page asks again). */
export class DirectoryPending extends Error { constructor() { super('Still reading the Cognito directory for the first time.'); this.name = 'DirectoryPending'; } }

let askedAt = 0;
/** Test-only. */
export const __resetRefresherAskForTests = () => { askedAt = 0; };
/**
 * Ask the stack's refresher (api/src/directory-refresh.ts: its own Lambda, 5 minutes instead of the API's 29 s) to
 * rebuild, without waiting for it; at most once a minute from this instance. false: there's no refresher (local dev,
 * tests) or it couldn't be asked, so the caller builds itself.
 */
async function askRefresher(reason: 'old' | 'missing'): Promise<boolean> {
  const { aws, s } = getCtx();
  if (!s.directoryRefreshFn) return false;
  if (Date.now() - askedAt < 60_000) return true;
  askedAt = Date.now();
  try {
    await aws.lambda.send(new InvokeCommand({ FunctionName: s.directoryRefreshFn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ reason })) }));
    return true;
  } catch (e) {
    askedAt = 0;
    console.log(JSON.stringify({ evt: 'console.directory.refresh_failed', from: 'ask', error: (e as Error).name, message: (e as Error).message }));
    return false;
  }
}

/** The directory (see the header for who rebuilds when). A page never waits for a rebuild once a copy exists. */
export function directorySnapshot(): Promise<DirectorySnapshot> {
  const st = store();
  if (st.kind === 'memory') return cached('cognito:dir', MAX_AGE_MS, () => buildDirectory());
  return cached('cognito:dir', MEMORY_MS, async () => {
    const cur = await readStored(st);
    if (cur && age(cur.snap) < MAX_AGE_MS) return cur.snap;
    if (cur) {
      // Older than the scheduled refresh lets it get (it missed a run): rebuild alongside. Waiting for it here added
      // the whole build (~18 s at 5,000 people) to the page, enough to go over the API's 29 s. The refresher does
      // it when the stack has one; otherwise (local dev) this instance does, in the background.
      if (await askRefresher('old')) return cur.snap;
      if (!building) {
        building = rebuild(st, cur).then((s) => { if (s) invalidate('cognito:dir'); })
          .catch((e) => console.log(JSON.stringify({ evt: 'console.directory.refresh_failed', from: 'read', error: (e as Error).name, message: (e as Error).message })))
          .finally(() => { building = null; });
      }
      return cur.snap;
    }
    // The first read ever (a new stack, before the schedule's first run). With a refresher: ask it and wait a while;
    // past that, "still reading" (202) and the page asks again, so a directory too big to read inside one request
    // still loads. Without one: build here, or wait for whoever is building (then build anyway if they died).
    if (await askRefresher('missing')) {
      const since = Date.now();
      while (Date.now() - since < FIRST_READ_WAIT_MS) {
        await new Promise((r) => setTimeout(r, 1000));
        const c = await readStored(st);
        if (c) return c.snap;
      }
      markPending({ startedAt: new Date(since).toISOString(), what: 'everyone in the Cognito directory for the first time' });
      throw new DirectoryPending();
    }
    const built = await rebuild(st, null);
    if (built) return built;
    for (let i = 0; i < 25; i++) { await new Promise((r) => setTimeout(r, 1000)); const c = await readStored(st); if (c) return c.snap; }
    return buildDirectory();
  });
}

/** The scheduled refresh: rebuild when the stored copy is REFRESH_AFTER_MS old (or `force`). */
export async function refreshDirectory(opts: { force?: boolean } = {}): Promise<{ refreshed: boolean; people?: number; groups?: number; failedGroups?: string[]; buildMs?: number; reason?: string }> {
  const st = store();
  if (st.kind === 'memory') { invalidate('cognito:dir'); const s = await directorySnapshot(); return { refreshed: true, people: s.people.length, groups: s.groups.length, failedGroups: s.failedGroups, buildMs: s.buildMs }; }
  const cur = await readStored(st);
  if (cur && !opts.force && age(cur.snap) < REFRESH_AFTER_MS) return { refreshed: false, reason: 'fresh' };
  const s = await rebuild(st, cur);
  invalidate('cognito:dir');
  return s ? { refreshed: true, people: s.people.length, groups: s.groups.length, failedGroups: s.failedGroups, buildMs: s.buildMs } : { refreshed: false, reason: 'another build holds the lease, or the copy kept changing while it was built' };
}

/* ---------- console writes keep it current ---------- */
/** Apply a change to the stored copy (read, change, write only over that copy; retried if another write won). */
export async function patchDirectory(change: (s: DirectorySnapshot) => void): Promise<void> {
  const st = store();
  invalidate('cognito:dir');
  if (st.kind === 'memory') return; // the next read rebuilds from Cognito
  for (let i = 0; i < 5; i++) {
    const cur = await readStored(st).catch(() => null);
    if (!cur) return; // nothing stored yet: the first read builds it from Cognito, change included
    change(cur.snap);
    if (await writeStored(st, cur.snap, cur.etag).catch(() => false)) { invalidate('cognito:dir'); return; }
  }
  invalidate('cognito:dir');
}
/** Group membership changed through the console. */
export const patchMembership = (group: string, add: string[], remove: string[]) => patchDirectory((s) => {
  for (const p of s.people) {
    if (add.includes(p.username) && !p.groups.includes(group)) p.groups = [...p.groups, group].sort();
    if (remove.includes(p.username)) p.groups = p.groups.filter((g) => g !== group);
  }
});
export const patchGroupCreated = (g: DirGroup) => patchDirectory((s) => { if (!s.groups.some((x) => x.name === g.name)) s.groups = [...s.groups, g].sort((a, b) => a.name.localeCompare(b.name)); });
export const patchGroupDeleted = (name: string) => patchDirectory((s) => { s.groups = s.groups.filter((g) => g.name !== name); for (const p of s.people) p.groups = p.groups.filter((g) => g !== name); });
/** Re-read these people from Cognito (invite, suspend, restore, remove, console access) and put them in the copy. */
export async function refreshPeople(usernames: string[]): Promise<void> {
  const { aws, s } = getCtx();
  const read = await Promise.all([...new Set(usernames)].map(async (username) => {
    try {
      const u = (await aws.cognito.send(new ListUsersCommand({ UserPoolId: s.cognitoUserPoolId, Filter: `username = "${username.replace(/["\\]/g, '')}"`, Limit: 1 }))).Users?.[0];
      if (!u) return { username, person: null };
      const groups: string[] = []; let nt: string | undefined;
      do { const r = await aws.cognito.send(new AdminListGroupsForUserCommand({ UserPoolId: s.cognitoUserPoolId, Username: u.Username!, Limit: 60, NextToken: nt })); groups.push(...(r.Groups ?? []).map((g) => g.GroupName!)); nt = r.NextToken; } while (nt);
      return { username, person: toPerson(u, groups) };
    } catch { return { username, person: undefined }; } // couldn't read: leave them as they are
  }));
  await patchDirectory((snap) => {
    for (const r of read) {
      if (r.person === undefined) continue;
      const i = snap.people.findIndex((p) => p.username === r.username);
      if (r.person === null) { if (i >= 0) snap.people.splice(i, 1); }
      else if (i >= 0) snap.people[i] = r.person; else snap.people.push(r.person);
    }
  });
}
