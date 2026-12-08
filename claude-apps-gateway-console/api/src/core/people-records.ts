// Offboarding records: what the console keeps about a person it suspends or removes, so history stays labelled after
// the Cognito user is gone (spend, logs and metrics all join on `sub`, and Cognito is the only place the email lives).
// One JSON file per person in the versioned config bucket (console/people/<sub>.json), so every change keeps history;
// on the local dev server, in <console>/.local/people/<sub>.json.
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getCtx } from './ctx.js';
import { cached, invalidate, TTL } from './cache.js';
import type { Access } from '../shared/access.js';

export const PREFIX = 'console/people/';
export const REASONS = ['left_company', 'role_change', 'security', 'other'] as const;
export type Reason = (typeof REASONS)[number];
export type PersonState = 'suspended' | 'active' | 'removed' | 'invite_revoked';
export type Action = 'suspended' | 'restored' | 'removed' | 'invite_revoked';

/** One change the console made while offboarding; `ok: false` steps are what an admin has to finish by hand. */
export interface Step { step: string; ok: boolean; message: string }
export interface HistoryEntry { action: Action; at: string; by: string; reason: Reason | null; note: string | null; steps: Step[] }
export interface PersonRecord {
  sub: string;
  username: string;
  email: string | null;
  state: PersonState;
  /** Directory groups and console role when the person was first suspended (what Restore puts back). */
  groups: string[];
  consoleRole: 'viewer' | null;
  /** The person's OWN monthly cap before suspension, in cents; null = none of their own; 'unknown' = couldn't read it. */
  priorMonthlyCapCents: string | null | 'unknown';
  invitedAt: string | null;
  /** Gateway meter at the moment of the latest suspension (month to date). null = spend tracking unavailable. */
  spendAtOffboard: { period: string; spendUsd: number; capUsd: number | null; capSource: string | null; at: string } | null;
  history: HistoryEntry[];
  updatedAt: string;
}

const SUB_RE = /^[A-Za-z0-9-]{6,64}$/;
function where(): { bucket: string } | { dir: string } | null {
  const { s } = getCtx();
  const m = s.configS3Uri ? /^s3:\/\/([^/]+)\//.exec(s.configS3Uri) : null;
  if (m) return { bucket: m[1] };
  if (s.localDir) return { dir: path.join(s.localDir, 'people') };
  return null;
}

export async function getRecord(sub: string): Promise<PersonRecord | null> {
  if (!SUB_RE.test(sub)) return null;
  const { aws } = getCtx();
  const w = where();
  try {
    if (w && 'bucket' in w) {
      const r = await aws.s3.send(new GetObjectCommand({ Bucket: w.bucket, Key: `${PREFIX}${sub}.json` }));
      return JSON.parse(await r.Body!.transformToString()) as PersonRecord;
    }
    if (w && 'dir' in w) return JSON.parse(await readFile(path.join(w.dir, `${sub}.json`), 'utf8')) as PersonRecord;
  } catch (e) {
    const name = (e as Error & { code?: string }).name;
    if (name === 'NoSuchKey' || (e as { code?: string }).code === 'ENOENT') return null;
    throw e;
  }
  return null;
}

export async function putRecord(r: PersonRecord): Promise<void> {
  if (!SUB_RE.test(r.sub)) throw new Error('Unknown person id.');
  const { aws } = getCtx();
  const w = where();
  if (!w) throw new Error('No place to keep offboarding records (set CONFIG_S3_URI, or run the dev server in edit mode).');
  const body = JSON.stringify(r, null, 2);
  if ('bucket' in w) await aws.s3.send(new PutObjectCommand({ Bucket: w.bucket, Key: `${PREFIX}${r.sub}.json`, Body: body, ContentType: 'application/json' }));
  else { await mkdir(w.dir, { recursive: true }); await writeFile(path.join(w.dir, `${r.sub}.json`), body); }
  invalidate('people:records');
}

/** Every record (one per person ever offboarded). Short cache; writes invalidate it. */
export async function listRecords(): Promise<PersonRecord[]> {
  return cached('people:records', TTL.short, async () => {
    const { aws } = getCtx();
    const w = where();
    if (!w) return [];
    const subs: string[] = [];
    if ('bucket' in w) {
      let token: string | undefined;
      do {
        const r = await aws.s3.send(new ListObjectsV2Command({ Bucket: w.bucket, Prefix: PREFIX, ContinuationToken: token }));
        for (const o of r.Contents ?? []) { const m = /^console\/people\/([A-Za-z0-9-]{6,64})\.json$/.exec(o.Key ?? ''); if (m) subs.push(m[1]); }
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
    } else {
      try { for (const f of await readdir(w.dir)) { const m = /^([A-Za-z0-9-]{6,64})\.json$/.exec(f); if (m) subs.push(m[1]); } } catch { /* none yet */ }
    }
    const out = await Promise.all(subs.map((s) => getRecord(s).catch(() => null)));
    return out.filter((r): r is PersonRecord => !!r);
  });
}

/** The latest entry for an action, for "Suspended <date> by <who>" lines. */
export const latest = (r: PersonRecord, action: Action) => [...r.history].reverse().find((h) => h.action === action) ?? null;

export interface AccessInput {
  /** The directory entry; null = not in the directory (removed, or the directory couldn't be read). */
  user: { enabled: boolean; status: string } | null;
  record: PersonRecord | null;
  /** Caps enforced on this gateway (admin: block on). */
  capsEnforced: boolean;
  /** Their OWN monthly cap in cents (null = none); undefined = the caps couldn't be read. */
  ownMonthlyCents: string | null | undefined;
}
/** The one rule behind every Suspended label and count (see shared/access.ts). */
export function deriveAccess({ user, record, capsEnforced, ownMonthlyCents }: AccessInput): Access {
  const recSuspended = record?.state === 'suspended';
  if (!user) {
    if (record?.state === 'removed' || record?.state === 'invite_revoked') return 'removed';
    return recSuspended ? 'suspended' : 'unknown';
  }
  if (user.enabled) {
    if (recSuspended) return 'drift';
    return user.status === 'FORCE_CHANGE_PASSWORD' ? 'invited' : 'active';
  }
  // Sign-in turned off outside the console: requests are blocked only if their own cap is $0 already.
  if (!recSuspended) return capsEnforced && ownMonthlyCents != null && Number(ownMonthlyCents) === 0 ? 'suspended' : 'signin_off';
  if (!capsEnforced) return 'suspended';
  if (ownMonthlyCents === undefined) {
    // Caps unreadable: trust the record: a failed cap step on the latest suspension means it isn't finished.
    const last = latest(record!, 'suspended');
    return last?.steps.some((s) => s.step === 'cap' && !s.ok) ? 'suspend_incomplete' : 'suspended';
  }
  return ownMonthlyCents !== null && Number(ownMonthlyCents) === 0 ? 'suspended' : 'suspend_incomplete';
}

/** What the People list and person page show about a record. */
export function summary(r: PersonRecord) {
  const last = r.history.at(-1) ?? null;
  const sus = latest(r, 'suspended');
  const gone = latest(r, 'removed') ?? latest(r, 'invite_revoked');
  return {
    state: r.state, reason: last?.reason ?? null, note: last?.note ?? null,
    suspendedAt: sus?.at ?? null, suspendedBy: sus?.by ?? null,
    removedAt: gone?.at ?? null, removedBy: gone?.by ?? null,
    unfinished: (last?.steps ?? []).filter((s) => !s.ok),
  };
}
