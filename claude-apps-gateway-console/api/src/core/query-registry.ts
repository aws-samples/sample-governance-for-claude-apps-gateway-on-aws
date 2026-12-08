// Long Logs Insights queries that outlive one request (core/logs.ts): which CloudWatch query is answering a view, so
// the next request for that view, on any API instance, asks for its results instead of starting it again. Only the
// query id and its window are kept, never results (CloudWatch keeps those). Stored next to the directory copy
// (queries/<hash>.json in DIRECTORY_S3_URI, expired by a lifecycle rule) or, without that bucket, in this process.
import { createHash } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getCtx } from './ctx.js';

export interface QueryEntry { queryId: string; startedAt: number; from: number; to: number }

const memory = new Map<string, QueryEntry>();
/** Test-only. */
export function __clearQueryRegistryForTests(): void { memory.clear(); }

function bucket(): { bucket: string; prefix: string } | null {
  const { s } = getCtx();
  const m = s.directoryS3Uri && s.directoryStore !== 'memory' ? /^s3:\/\/([^/]+)\/?(.*)$/.exec(s.directoryS3Uri) : null;
  return m ? { bucket: m[1], prefix: m[2] && !m[2].endsWith('/') ? `${m[2]}/` : m[2] } : null;
}
const objectKey = (key: string) => `queries/${createHash('sha256').update(key).digest('hex').slice(0, 40)}.json`;
const status = (e: unknown) => (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
const named = (e: unknown, ...names: string[]) => names.includes((e as { name?: string }).name ?? '');

/** The query answering `key`, if one was recorded. */
export async function findQuery(key: string): Promise<QueryEntry | null> {
  const b = bucket();
  if (!b) return memory.get(key) ?? null;
  try {
    const r = await getCtx().aws.s3.send(new GetObjectCommand({ Bucket: b.bucket, Key: b.prefix + objectKey(key) }));
    return JSON.parse(await r.Body!.transformToString()) as QueryEntry;
  } catch (e) { if (status(e) === 404 || named(e, 'NoSuchKey', 'NotFound')) return null; throw e; }
}

/** A query that failed in CloudWatch: mark it stale so the next request (any instance) starts a new one. */
export async function forgetQuery(key: string, entry: QueryEntry): Promise<void> {
  await saveQuery(key, { ...entry, startedAt: 0 }, true);
}

/**
 * Record `entry` for `key`. `replacing` false: only if nothing is recorded yet; if another instance got there first
 * (412), its entry is returned and used instead (the extra CloudWatch query just finishes unread).
 */
export async function saveQuery(key: string, entry: QueryEntry, replacing: boolean): Promise<QueryEntry> {
  const b = bucket();
  if (!b) { const cur = memory.get(key); if (cur && !replacing) return cur; memory.set(key, entry); return entry; }
  try {
    await getCtx().aws.s3.send(new PutObjectCommand({ Bucket: b.bucket, Key: b.prefix + objectKey(key), Body: JSON.stringify(entry), ContentType: 'application/json', ...(replacing ? {} : { IfNoneMatch: '*' }) }));
    return entry;
  } catch (e) {
    if (status(e) === 412 || named(e, 'PreconditionFailed', 'ConditionalRequestConflict')) return (await findQuery(key)) ?? entry;
    throw e;
  }
}
