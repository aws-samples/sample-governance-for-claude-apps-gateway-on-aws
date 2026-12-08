// In-memory versioned S3 bucket for managed edit mode tests: versions, ETags, user metadata and conditional
// writes (If-Match / If-None-Match → 412 PreconditionFailed, as S3 does). Plug in with installHarness({ awsOverrides: s3.overrides }).
import { createHash } from 'node:crypto';
import type { AwsOverrides } from './fakeAws.js';

type B = Record<string, any>;
export interface FakeVersion { versionId: string; body: string; /** a binary body (gzip), as written */ bytes?: Buffer; etag: string; metadata: Record<string, string>; at: Date; deleted?: boolean }
const err = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

/** versionPage: ListObjectVersions page size (S3 answers up to 1000 per call, then IsTruncated with markers). */
export function makeFakeS3(bucket: string, opts: { versionPage?: number } = {}) {
  const keys = new Map<string, FakeVersion[]>();
  let n = 0;
  const puts: Array<{ key: string; ifMatch?: string; ifNoneMatch?: string; metadata?: Record<string, string> }> = [];
  /** Runs before the next write to a key matching `test` (e.g. simulate another writer winning the race). */
  const deny = new Set<string>();
  const before: Array<{ test: (key: string) => boolean; fn: (key: string) => void }> = [];
  const current = (k: string) => { const v = keys.get(k)?.at(-1); return v && !v.deleted ? v : null; };
  const write = (k: string, body: string, metadata: Record<string, string> = {}, bytes?: Buffer) => {
    const v: FakeVersion = { versionId: `v${++n}`, body, bytes, etag: `"${createHash('md5').update(body + n).digest('hex')}"`, metadata, at: new Date(Date.now() + n) };
    keys.set(k, [...(keys.get(k) ?? []), v]);
    return v;
  };
  const check = (i: B) => { if (i.Bucket !== bucket) throw err('NoSuchBucket', 404); };
  const find = (i: B) => {
    const vs = keys.get(i.Key) ?? [];
    const v = i.VersionId ? vs.find((x) => x.versionId === i.VersionId) : current(i.Key);
    if (!v || v.deleted) throw err(i.VersionId ? 'NoSuchVersion' : 'NoSuchKey', 404);
    return v;
  };
  const overrides: AwsOverrides = {
    's3.GetObjectCommand': (i) => { check(i as B); const v = find(i as B); return { Body: { transformToString: async () => v.body, transformToByteArray: async () => new Uint8Array(v.bytes ?? Buffer.from(v.body)) }, ETag: v.etag, VersionId: v.versionId, Metadata: v.metadata }; },
    's3.HeadObjectCommand': (i) => { check(i as B); const v = find(i as B); return { ETag: v.etag, VersionId: v.versionId, Metadata: v.metadata, ContentLength: v.body.length }; },
    's3.PutObjectCommand': (i) => {
      const x = i as B; check(x);
      for (const b of before.splice(0).filter((h) => { if (h.test(x.Key)) return true; before.push(h); return false; })) b.fn(x.Key);
      puts.push({ key: x.Key, ifMatch: x.IfMatch, ifNoneMatch: x.IfNoneMatch, metadata: x.Metadata });
      if (deny.has(x.Key)) throw err('AccessDenied', 403);
      const cur = current(x.Key);
      if (x.IfNoneMatch === '*' && cur) throw err('PreconditionFailed', 412);
      if (x.IfMatch && (!cur || cur.etag !== x.IfMatch)) throw err('PreconditionFailed', 412);
      const v = Buffer.isBuffer(x.Body) ? write(x.Key, x.Body.toString('base64'), x.Metadata ?? {}, x.Body) : write(x.Key, String(x.Body), x.Metadata ?? {});
      return { ETag: v.etag, VersionId: v.versionId };
    },
    's3.DeleteObjectCommand': (i) => { const x = i as B; check(x); if (current(x.Key)) keys.get(x.Key)!.push({ versionId: `v${++n}`, body: '', etag: '', metadata: {}, at: new Date(), deleted: true }); return {}; },
    's3.ListObjectsV2Command': (i) => { const x = i as B; check(x); return { Contents: [...keys.keys()].filter((k) => k.startsWith(x.Prefix ?? '') && current(k)).sort().map((Key) => ({ Key })), IsTruncated: false }; },
    's3.ListObjectVersionsCommand': (i) => {
      const x = i as B; check(x);
      const all = [...keys.entries()].filter(([k]) => k.startsWith(x.Prefix ?? '')).flatMap(([Key, vs]) => vs.filter((v) => !v.deleted).map((v) => ({ Key, VersionId: v.versionId, IsLatest: v === current(Key), LastModified: v.at, Size: v.body.length }))).reverse();
      const from = x.KeyMarker ? all.findIndex((v) => v.Key === x.KeyMarker && v.VersionId === x.VersionIdMarker) + 1 : 0;
      const size = Math.min(x.MaxKeys ?? 1000, opts.versionPage ?? 1000);
      const Versions = all.slice(from, from + size);
      const last = Versions.at(-1);
      return from + size < all.length && last ? { Versions, IsTruncated: true, NextKeyMarker: last.Key, NextVersionIdMarker: last.VersionId } : { Versions, IsTruncated: false };
    },
  };
  return {
    overrides, puts, keys,
    put: (k: string, body: string, metadata?: Record<string, string>) => write(k, body, metadata),
    get: (k: string) => current(k),
    versions: (k: string) => (keys.get(k) ?? []).filter((v) => !v.deleted),
    beforeNextPut: (test: (key: string) => boolean, fn: (key: string) => void) => { before.push({ test, fn }); },
    deny: (k: string) => deny.add(k),
  };
}
export type FakeS3 = ReturnType<typeof makeFakeS3>;
