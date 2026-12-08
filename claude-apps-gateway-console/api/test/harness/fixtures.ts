// Fixture file layout + (de)serialisation shared by the recorder (test/scripts/record-fixtures.ts) and
// the fakes (fakeAws.ts, fakeFetch.ts). Nothing here touches the network.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Row } from '../../src/core/logs.js';

export const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
export const RESPONSES_DIR = path.join(FIXTURES_DIR, 'responses');
export const AWS_DIR = path.join(FIXTURES_DIR, 'aws');

/** Recorded SDK outputs per client: `{ "<CommandName>:<JSON input>": output }`. Outputs may be `{ __error }`. */
export type RecordedClient = Record<string, unknown>;
export type RecordedAws = Record<string, RecordedClient>;
/** Logs Insights results keyed by the exact query string (start/end ignored). */
export type RecordedInsights = Record<string, Row[]>;
/** fetch() responses keyed by normalised URL. */
export type RecordedFetch = Record<string, { status: number; body: string }>;

export interface FixtureMeta {
  recordedAt: string;
  now: number;
  params: Record<string, string>;
  settingsUsed: Record<string, string | undefined>;
  statuses: Record<string, number>;
  sha256: Record<string, string>;
  /** Exact request issued per slug so tests can replay it. */
  requests: Record<string, { path: string; query: Record<string, string> }>;
}

/** Fixture lookup key for an SDK command. */
export const awsKey = (commandName: string, input: unknown) => `${commandName}:${JSON.stringify(input ?? {})}`;

/** Normalise an outgoing URL the way the cache key does: `time=` → 30 s slot. */
export function normaliseUrl(u: string): string {
  const url = new URL(u);
  const t = url.searchParams.get('time');
  if (t !== null && /^\d+$/.test(t)) url.searchParams.set('time', String(Math.floor(Number(t) / 30)));
  return url.toString();
}

/**
 * Make an SDK output JSON-safe for the fixture file: Dates → `{ __date }`, drop `$metadata`, drop
 * stream bodies (the recorder stores S3 bodies separately as `{ body }`). A JSON replacer cannot do
 * this because JSON.stringify calls Date.toJSON() before the replacer runs.
 */
export function toRecordable(v: unknown): unknown {
  if (v instanceof Date) return { __date: v.toISOString() };
  if (Array.isArray(v)) return v.map(toRecordable);
  if (v && typeof v === 'object') {
    if (typeof (v as { transformToString?: unknown }).transformToString === 'function') return undefined; // streams are handled by the caller
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (k === '$metadata') continue; out[k] = toRecordable(x); }
    return out;
  }
  if (typeof v === 'bigint') return Number(v);
  return v;
}

/** Inverse of toRecordable: `{ __date }` → Date, `{ body }` of S3 GetObject → `{ Body }`. */
export function revive(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.__date === 'string' && Object.keys(o).length === 1) return new Date(o.__date);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = revive(x);
    return out;
  }
  return v;
}

export class FixtureMiss extends Error { constructor(msg: string) { super(`FixtureMiss ${msg}`); this.name = 'FixtureMiss'; } }

function readJson<T>(p: string): T { return JSON.parse(readFileSync(p, 'utf8')) as T; }

export function loadRecordedAws(): RecordedAws {
  const out: RecordedAws = {};
  if (!existsSync(AWS_DIR)) return out;
  for (const f of readdirSync(AWS_DIR)) {
    if (!f.endsWith('.json') || f === 'insights.json') continue;
    out[f.slice(0, -5)] = readJson<RecordedClient>(path.join(AWS_DIR, f));
  }
  return out;
}
export function loadRecordedInsights(): RecordedInsights {
  const p = path.join(AWS_DIR, 'insights.json');
  return existsSync(p) ? readJson<RecordedInsights>(p) : {};
}
export function loadRecordedFetch(): RecordedFetch {
  const p = path.join(FIXTURES_DIR, 'fetch.json');
  return existsSync(p) ? readJson<RecordedFetch>(p) : {};
}
export function loadMeta(): FixtureMeta { return readJson<FixtureMeta>(path.join(FIXTURES_DIR, '_meta.json')); }
export function loadShapes(): Record<string, string[]> { return readJson<Record<string, string[]>>(path.join(FIXTURES_DIR, 'shapes.json')); }
export function loadResponse(slug: string): unknown { return readJson<unknown>(path.join(RESPONSES_DIR, `${slug}.json`)); }
