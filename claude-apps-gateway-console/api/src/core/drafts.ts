// Draft stores: files for local edit mode (<localDir>/drafts/<id>.json), the config bucket for managed edit
// mode (console/drafts/<id>.json with conditional writes, holds in console/drafts/<id>.hold.json).
//
// A draft holds the whole proposed list (policies or model catalog) plus the published list it started from,
// so review can diff it and rebase can merge it three ways when someone else publishes first. Writes carry the
// version they were based on (409 if it moved) and the editing session (423 if another tab holds the draft).
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import type { RawModel, RawPolicy, RawPriceRow, RawTelemetry } from '../shared/policyEdit.js';
import type { InsightValues } from '../shared/insights.js';
import { HttpError } from './http.js';

/** insights: the Platform › Insights switches (shared/insights.ts), applied to telemetry and the Everyone policy. */
export type DraftKind = 'policies' | 'catalog' | 'telemetry' | 'insights';
export type DraftOrigin = 'edit' | 'new' | 'delete' | 'reorder' | 'restore' | 'duplicate' | 'import' | 'catalog' | 'telemetry' | 'insights';
export interface Holder { session: string; email: string; at: string }
export interface Draft {
  id: string;
  kind: DraftKind;
  title: string;
  origin: DraftOrigin;
  /** Identity (in `basePolicies`) of the policy this draft is about, for edit/delete drafts. */
  focus: string | null;
  author: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** sha256 of the config file the draft is based on. Differs from the file's current hash → stale. */
  baseSha: string;
  basePolicies: RawPolicy[];
  baseModels: RawModel[];
  policies: RawPolicy[];
  /** ids[i]: identity of policies[i] in basePolicies (its matchKey there), or `new:<uuid>` for an added policy. */
  ids: string[];
  models: RawModel[];
  /** Gateway-wide telemetry block (telemetry drafts). Older drafts predate these fields. */
  baseTelemetry?: RawTelemetry;
  telemetry?: RawTelemetry;
  /** Catalog drafts: pricing.overrides rows and auto_include_builtin_models. Older drafts predate these fields. */
  basePricing?: RawPriceRow[];
  pricing?: RawPriceRow[];
  baseAutoInclude?: boolean;
  autoInclude?: boolean;
  /** Insights drafts: the switches asked for. `telemetry` and `policies` are derived from these and the base. */
  insights?: Partial<InsightValues>;
  holder: Holder | null;
}

/** A session that hasn't sent a heartbeat for this long no longer holds the draft. */
export const HOLD_MS = 45_000;
export const isHeld = (h: Holder | null, now = Date.now()) => !!h && now - Date.parse(h.at) < HOLD_MS;

const ID = /^[a-z0-9-]{8,64}$/;
const dir = (root: string) => path.join(root, 'drafts');
const file = (root: string, id: string) => {
  if (!ID.test(id)) throw new HttpError(400, 'bad_draft_id');
  return path.join(dir(root), `${id}.json`);
};

// One write at a time per draft, so read-check-write is atomic within this process.
const locks = new Map<string, Promise<unknown>>();
export function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(id, next.catch(() => undefined));
  return next;
}

export async function listDrafts(root: string): Promise<Draft[]> {
  await mkdir(dir(root), { recursive: true });
  const names = (await readdir(dir(root))).filter((n) => n.endsWith('.json'));
  const out: Draft[] = [];
  for (const n of names) { try { out.push(JSON.parse(await readFile(path.join(dir(root), n), 'utf8'))); } catch { /* skip unreadable */ } }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
export async function getDraft(root: string, id: string): Promise<Draft> {
  try { return JSON.parse(await readFile(file(root, id), 'utf8')) as Draft; }
  catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(404, 'draft_not_found'); }
}
export async function saveDraft(root: string, d: Draft): Promise<void> {
  await mkdir(dir(root), { recursive: true });
  const f = file(root, d.id), tmp = `${f}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(d, null, 2));
  await rename(tmp, f);
}
export async function deleteDraft(root: string, id: string): Promise<void> { await rm(file(root, id), { force: true }); }
export const newId = () => randomUUID();

/* ---------- stores: files (local edit mode) or the config bucket (managed edit mode) ---------- */

export interface DraftStore {
  list(): Promise<Draft[]>;
  get(id: string): Promise<Draft>;
  /** Saves the draft's content. Managed: conditional on the object read (409 version_conflict if it moved). */
  save(d: Draft): Promise<void>;
  /** Sets and persists who holds the draft. Managed: a separate small object, so presence doesn't version the draft. */
  hold(d: Draft, h: Holder | null): Promise<void>;
  remove(d: Draft): Promise<void>;
}

export function fileStore(root: string): DraftStore {
  return {
    list: () => listDrafts(root),
    get: (id) => getDraft(root, id),
    save: (d) => saveDraft(root, d),
    hold: async (d, h) => { if (JSON.stringify(d.holder) === JSON.stringify(h)) return; d.holder = h; await saveDraft(root, d); },
    remove: (d) => deleteDraft(root, d.id),
  };
}

/** A hold younger than this isn't rewritten on heartbeat (15 s), so a held draft costs one hold write per ~30 s. */
export const HOLD_REFRESH_MS = 20_000;
export const DRAFT_PREFIX = 'console/drafts/';
const s3Status = (e: unknown) => (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
const s3Name = (e: unknown) => (e as { name?: string }).name ?? '';
const notFoundErr = (e: unknown) => s3Status(e) === 404 || /NoSuchKey|NotFound/.test(s3Name(e));
/** S3 refuses a conditional write with 412 (condition false) or 409 (a concurrent conditional write won). */
export const preconditionFailed = (e: unknown) => s3Status(e) === 412 || s3Status(e) === 409 || /PreconditionFailed|ConditionalRequestConflict/.test(s3Name(e));

export interface S3Like { send(cmd: unknown): Promise<unknown> }
export function s3Store(s3: S3Like, bucket: string): DraftStore {
  // The ETag each draft object had when read (or last written), for If-Match; and the hold as stored.
  const etags = new WeakMap<Draft, string>();
  const holds = new WeakMap<Draft, Holder | null>();
  const key = (id: string) => { if (!ID.test(id)) throw new HttpError(400, 'bad_draft_id'); return `${DRAFT_PREFIX}${id}.json`; };
  const holdKey = (id: string) => `${DRAFT_PREFIX}${id}.hold.json`;
  const read = async (Key: string): Promise<{ text: string; etag: string } | null> => {
    try {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key })) as { Body?: { transformToString(e?: string): Promise<string> }; ETag?: string };
      return { text: (await r.Body?.transformToString('utf-8')) ?? '', etag: r.ETag ?? '' };
    } catch (e) { if (notFoundErr(e)) return null; throw e; }
  };
  const readHold = async (id: string): Promise<Holder | null> => {
    const r = await read(holdKey(id)); if (!r) return null;
    try { const h = JSON.parse(r.text) as Holder | null; return h && typeof h.session === 'string' ? h : null; } catch { return null; }
  };
  const load = async (id: string): Promise<Draft | null> => {
    const r = await read(key(id)); if (!r) return null;
    const d = JSON.parse(r.text) as Draft;
    d.holder = await readHold(id);
    etags.set(d, r.etag); holds.set(d, d.holder);
    return d;
  };
  return {
    async list() {
      const out: Draft[] = [];
      let token: string | undefined;
      do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: DRAFT_PREFIX, ContinuationToken: token })) as { Contents?: Array<{ Key?: string }>; IsTruncated?: boolean; NextContinuationToken?: string };
        for (const o of r.Contents ?? []) {
          const m = /^console\/drafts\/([a-z0-9-]{8,64})\.json$/.exec(o.Key ?? '');
          if (!m) continue;
          try { const d = await load(m[1]); if (d) out.push(d); } catch { /* skip unreadable */ }
        }
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async get(id) { const d = await load(id); if (!d) throw new HttpError(404, 'draft_not_found'); return d; },
    async save(d) {
      const etag = etags.get(d);
      try {
        const r = await s3.send(new PutObjectCommand({
          // The holder lives in its own object; undefined drops it from the JSON.
          Bucket: bucket, Key: key(d.id), Body: JSON.stringify({ ...d, holder: undefined }, null, 2), ContentType: 'application/json',
          ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
        })) as { ETag?: string };
        if (r.ETag) etags.set(d, r.ETag);
      } catch (e) {
        if (preconditionFailed(e)) throw new HttpError(409, 'version_conflict', { message: 'The draft changed since it was read. Reload it.' });
        throw e;
      }
    },
    async hold(d, h) {
      const prev = holds.get(d) ?? null;
      // Same session, recently written: keep the stored hold (its time is what other sessions see).
      if (prev && h && prev.session === h.session && Date.parse(h.at) - Date.parse(prev.at) < HOLD_REFRESH_MS) { d.holder = prev; return; }
      d.holder = h;
      if (!prev && !h) return;
      if (h) await s3.send(new PutObjectCommand({ Bucket: bucket, Key: holdKey(d.id), Body: JSON.stringify(h), ContentType: 'application/json' }));
      else await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: holdKey(d.id) }));
      holds.set(d, h);
    },
    async remove(d) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: holdKey(d.id) })).catch(() => undefined);
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key(d.id) }));
    },
  };
}

/* ---------- redaction: secrets stay on the server (core/secrets.ts) ---------- */
export { REDACTED, redactPolicies, restoreRedacted } from './secrets.js';
