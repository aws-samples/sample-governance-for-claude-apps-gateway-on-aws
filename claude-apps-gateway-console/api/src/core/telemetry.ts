// Everyone's telemetry, exactly, whatever the fleet size. CloudWatch's PromQL answers at most 500 series per query and
// scans at most 100,000 series (and 300M samples, 20 s) per 24 h window of a query (docs "PromQL limits and
// restrictions", read 2026-11-05). A per-person list for 5,000 people is 5,000+ series, so one query used to return
// the first 500 people and drop the rest; totals summed from it were short.
//
// Parts: a query that comes back cut (500 series) or too big (422) is asked again in four parts by the person's sub,
// and a part that is still too big in four again, until every part fits. Parts are disjoint and cover everyone, so
// summing their answers is exact for any `sum by (…)` query. Cognito subs look like 94e824f8-9081-7007-…: the
// characters at 1, 3, 5 and 7 are always 4, 8, 4, 8 (every live sub, 2026-11-05), so parts split on the random
// characters at 0, 2, 4 and 6, up to MAX_PARTS parts. Subs of any other shape, and series with no sub, are one further
// part ("rest"), which can't be split. Which parts a query needed is remembered per instance, so the next ask starts
// there.
//
// Days: a UTC day that ended FINAL_AFTER_MS ago no longer changes, so its answer is kept (telemetry/v1/<family>/<day>
// in the directory bucket: per-series day totals, and hourly values for days a range starts part-way through). Seven
// days come from one query_range per part (step 1 h, [1h] windows: equal to seven 24 h instant queries, checked live
// 2026-11-05). A range is answered from kept days plus one instant query per part for the hours that aren't final yet.
// A day not kept yet is read inside the request for up to FILL_BUDGET_MS, then the request answers "still reading"
// (202) and the page asks again; the scheduled refresher (directory-refresh.ts) keeps the last KEEP_DAYS days ready.
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { getCtx, markCapped, markPending, recordQuery } from './ctx.js';
import { cached, invalidate, TTL } from './cache.js';
import { instantRaw, rangeRaw, PromError, SUB, type Answer, type Matrix, type Vector } from './promql.js';

/* ---------- parts ---------- */
const HEX = '0123456789abcdef';
/** The characters of a Cognito sub that vary (the others are fixed; see the header). */
export const RANDOM_POSITIONS = [0, 2, 4, 6];
/** Which subs a part covers: `classes[i]` = the hex characters allowed at RANDOM_POSITIONS[i]. */
export type Part = { kind: 'all' } | { kind: 'hex'; classes: string[] } | { kind: 'rest' };
const ALL: Part = { kind: 'all' };
const full = () => RANDOM_POSITIONS.map(() => HEX);
const hexRegex = (classes: string[]) => {
  let re = '';
  for (let i = 0, p = 0; i <= RANDOM_POSITIONS[RANDOM_POSITIONS.length - 1]; i++) re += i === RANDOM_POSITIONS[p] ? `[${classes[p++]}]` : '.';
  return re + '.*';
};
/** The label matcher (with its leading comma) that limits a selector to the part; '' for everyone. */
export function matcherOf(p: Part): string {
  if (p.kind === 'all') return '';
  if (p.kind === 'rest') return `,"${SUB}"!~"${hexRegex(full())}"`;
  return `,"${SUB}"=~"${hexRegex(p.classes)}"`;
}
/** Four parts that together cover `p` (five for everyone: four hex quarters and the rest); null when it can't split. */
export function split(p: Part): Part[] | null {
  if (p.kind === 'rest') return null;
  const classes = p.kind === 'all' ? full() : p.classes;
  const i = classes.findIndex((c) => c.length > 1);
  if (i < 0) return null;
  const q = classes[i].length / 4;
  const kids: Part[] = [0, 1, 2, 3].map((k) => ({ kind: 'hex', classes: classes.map((c, j) => (j === i ? c.slice(k * q, (k + 1) * q) : c)) }));
  return p.kind === 'all' ? [...kids, { kind: 'rest' }] : kids;
}

/** Parts each query family needed last time, by family and query kind. */
const partsMemo = new Map<string, Part[]>();
/** Test-only. */
export function __resetTelemetryForTests(): void { partsMemo.clear(); dayMemory.clear(); stored.clear(); }

/** Most parts one query is asked in (1,024 parts of up to 500 series each). Past this, an answer that is still cut is
 *  kept as it is and the page says some people may be missing. */
export const MAX_PARTS = 1024;
export interface PartsAnswer<T> { rows: T[][]; capped: boolean; parts: number; calls: number }
/** Ask `ask` for everyone, in as many parts as it takes for each answer to fit. Throws what isn't a size problem. */
export async function inParts<T>(memoKey: string, ask: (matcher: string) => Promise<Answer<T>>): Promise<PartsAnswer<T>> {
  let todo = partsMemo.get(memoKey) ?? [ALL];
  const leaves: Part[] = [], rows: T[][] = [];
  let capped = false, calls = 0;
  while (todo.length) {
    const got = await Promise.all(todo.map(async (p) => {
      calls++;
      try { return { p, a: await ask(matcherOf(p)) }; }
      catch (e) { if (e instanceof PromError && e.status === 422) return { p, e }; throw e; }
    }));
    todo = [];
    for (const g of got) {
      if (g.e || g.a!.capped) {
        const kids = leaves.length + todo.length + got.length < MAX_PARTS ? split(g.p) : null;
        if (kids) { todo.push(...kids); continue; }
        if (g.e) throw g.e;
        capped = true;
      }
      leaves.push(g.p); rows.push(g.a!.rows);
    }
  }
  partsMemo.set(memoKey, leaves);
  return { rows, capped, parts: leaves.length, calls };
}

/* ---------- families ---------- */
/** One `sum by (…)` query shape. `expr(matcher, window)`: the matcher goes inside the selector's braces. */
export interface Family { name: string; expr: (matcher: string, window: string) => string; /** keep finished days in S3 (lists); else memory (one person) */ keep: boolean }
export const family = (name: string, expr: Family['expr'], keep = true): Family => ({ name, expr, keep });
/** Changes when the query text changes, so a kept day is never read for a different query. */
const famId = (f: Family) => `${f.name}-${createHash('sha256').update(f.expr('<part>', '<w>')).digest('hex').slice(0, 10)}`;
const keyOf = (m: Record<string, string>) => Object.keys(m).sort().map((k) => `${k}\u0000${m[k]}`).join('\u0001');

/** Instant sum over (at − window, at], summed across parts. */
async function instantSum(f: Family, windowMin: number, at: Date) {
  const { s } = getCtx();
  const a = await inParts<Vector>(`${famId(f)}|instant`, (m) => instantRaw(s, f.expr(m, `${windowMin}m`), at));
  const out = new Map<string, { metric: Record<string, string>; v: number }>();
  for (const part of a.rows) for (const r of part) {
    const k = keyOf(r.metric); const cur = out.get(k) ?? out.set(k, { metric: r.metric, v: 0 }).get(k)!;
    cur.v += Number(r.value[1]) || 0;
  }
  return { rows: [...out.values()], capped: a.capped };
}

/* ---------- days ---------- */
const H = 3600e3, D = 86400e3;
/** A UTC day this long past its end is taken as final and kept. Claude Code exports metrics every 60 s by default;
 *  the rest is room for a client that was briefly offline. Anything arriving later than this isn't counted. */
export const FINAL_AFTER_MS = 2 * H;
/** Days kept ready by the refresher: a 30-day range and the 30 days before it (Cost compares them). */
export const KEEP_DAYS = 61;
/** Days per query_range (CloudWatch's longest range per request is 7 days). */
const RUN_DAYS = 7;
/** How long one request reads days that aren't kept yet before answering "still reading". */
export const FILL_BUDGET_MS = 12_000;
const dayName = (t: number) => new Date(t).toISOString().slice(0, 10);

interface DayRow { m: Record<string, string>; v: number; /** 1–24: the latest hour (ending then) with a value */ last: number }
interface Day { rows: DayRow[]; capped: boolean }
interface DayHours { rows: Array<{ m: Record<string, string>; h: Array<[number, number]> }>; capped: boolean }

/** Kept days: the directory bucket, or this process (local dev, tests). */
const stored = new Map<string, Buffer>();
function bucket(): { bucket: string; prefix: string } | null {
  const { s } = getCtx();
  const m = s.directoryS3Uri && s.directoryStore !== 'memory' ? /^s3:\/\/([^/]+)\/?(.*)$/.exec(s.directoryS3Uri) : null;
  return m ? { bucket: m[1], prefix: m[2] && !m[2].endsWith('/') ? `${m[2]}/` : m[2] } : null;
}
const objKey = (f: Family, day: string, kind: 'day' | 'hours') => `telemetry/v1/${famId(f)}/${day}${kind === 'hours' ? '.hours' : ''}.json.gz`;
const status = (e: unknown) => (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
const named = (e: unknown, ...n: string[]) => n.includes((e as { name?: string }).name ?? '');

/** Dictionary-encoded so a day of 5,000 people stays small: label names once, label values once. */
function encode(rows: Array<{ m: Record<string, string>; tail: number[] }>, capped: boolean): Buffer {
  const names = [...new Set(rows.flatMap((r) => Object.keys(r.m)))].sort();
  const dict: string[] = [], at = new Map<string, number>();
  const idx = (v: string) => at.get(v) ?? (at.set(v, dict.push(v) - 1), dict.length - 1);
  const out = rows.map((r) => [...names.map((n) => (r.m[n] === undefined ? -1 : idx(r.m[n]))), ...r.tail]);
  return gzipSync(JSON.stringify({ v: 1, capped, names, dict, rows: out }));
}
function decode(buf: Buffer): { capped: boolean; rows: Array<{ m: Record<string, string>; tail: number[] }> } {
  const j = JSON.parse(gunzipSync(buf).toString('utf8')) as { capped: boolean; names: string[]; dict: string[]; rows: number[][] };
  return {
    capped: j.capped,
    rows: j.rows.map((r) => {
      const m: Record<string, string> = {};
      j.names.forEach((n, i) => { if (r[i] >= 0) m[n] = j.dict[r[i]]; });
      return { m, tail: r.slice(j.names.length) };
    }),
  };
}

async function readObj(key: string): Promise<Buffer | null> {
  const b = bucket();
  if (!b) return stored.get(key) ?? null;
  try {
    const r = await getCtx().aws.s3.send(new GetObjectCommand({ Bucket: b.bucket, Key: b.prefix + key }));
    return Buffer.from(await r.Body!.transformToByteArray());
  } catch (e) { if (status(e) === 404 || named(e, 'NoSuchKey', 'NotFound')) return null; throw e; }
}
/** Days are immutable, so a second writer (another instance, the refresher) finding one already there is fine. */
async function writeObj(key: string, body: Buffer): Promise<void> {
  const b = bucket();
  if (!b) { if (!stored.has(key)) stored.set(key, body); return; }
  try {
    await getCtx().aws.s3.send(new PutObjectCommand({ Bucket: b.bucket, Key: b.prefix + key, Body: body, ContentType: 'application/json', ContentEncoding: 'gzip', IfNoneMatch: '*' }));
  } catch (e) { if (!(status(e) === 412 || named(e, 'PreconditionFailed', 'ConditionalRequestConflict'))) throw e; }
}
/** Which of `days` are kept for `f`: one list call (30 s per instance) instead of a read per day. */
async function keptDays(f: Family): Promise<Set<string>> {
  const b = bucket();
  const prefix = `telemetry/v1/${famId(f)}/`;
  if (!b) return new Set([...stored.keys()].filter((k) => k.startsWith(prefix) && !k.endsWith('.hours.json.gz')).map((k) => k.slice(prefix.length, prefix.length + 10)));
  return cached(`tel:kept:${prefix}`, 30_000, async () => {
    const out = new Set<string>();
    let token: string | undefined;
    do {
      const r = await getCtx().aws.s3.send(new ListObjectsV2Command({ Bucket: b.bucket, Prefix: b.prefix + prefix, ContinuationToken: token }));
      for (const o of r.Contents ?? []) { const k = o.Key!.slice((b.prefix + prefix).length); if (!k.endsWith('.hours.json.gz')) out.add(k.slice(0, 10)); }
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out;
  });
}

/** Parsed days this instance has read (they never change). Bounded: oldest read dropped first. */
const dayMemory = new Map<string, Promise<unknown>>();
const DAY_MEMORY_MAX = 800;
function remember<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = dayMemory.get(key);
  if (hit) return hit as Promise<T>;
  // a day that isn't kept yet may be by the next read: only what was found is remembered
  const p = load().then((v) => { if (v === null) dayMemory.delete(key); return v; }, (e) => { dayMemory.delete(key); throw e; });
  dayMemory.set(key, p);
  if (dayMemory.size > DAY_MEMORY_MAX) dayMemory.delete(dayMemory.keys().next().value!);
  return p;
}
const pairs = (tail: number[]) => Array.from({ length: tail.length / 2 }, (_, i) => [tail[2 * i], tail[2 * i + 1]] as [number, number]);
/** A kept day's totals, or null when it isn't kept. Families that aren't kept (one person) only live in memory. */
const readDay = (f: Family, day: string): Promise<Day | null> => (f.keep
  ? remember(`${famId(f)}:${day}:day`, async () => {
    const b = await readObj(objKey(f, day, 'day'));
    if (!b) return null;
    const d = decode(b);
    return { capped: d.capped, rows: d.rows.map((r) => ({ m: r.m, v: r.tail[0], last: r.tail[1] })) };
  })
  : ((dayMemory.get(`${famId(f)}:${day}:day`) as Promise<Day> | undefined) ?? Promise.resolve(null)));
const readHours = (f: Family, day: string): Promise<DayHours | null> => (f.keep
  ? remember(`${famId(f)}:${day}:hours`, async () => {
    const b = await readObj(objKey(f, day, 'hours'));
    if (!b) return null;
    const d = decode(b);
    return { capped: d.capped, rows: d.rows.map((r) => ({ m: r.m, h: pairs(r.tail) })) };
  })
  : ((dayMemory.get(`${famId(f)}:${day}:hours`) as Promise<DayHours> | undefined) ?? Promise.resolve(null)));

type RunDays = Map<string, { day: Day; hours: DayHours }>;
/**
 * Read days [first, first + n) (UTC midnights, n ≤ 7) with one query_range per part, and keep each day. Hourly points
 * at first + k·1h cover (t − 1h, t]: point k belongs to day ⌊(k − 1) / 24⌋, hour ((k − 1) mod 24) + 1.
 */
async function readRun(f: Family, first: number, n: number): Promise<{ calls: number; days: RunDays }> {
  const { s } = getCtx();
  const a = await inParts<Matrix>(`${famId(f)}|range`, (m) => rangeRaw(s, f.expr(m, '1h'), new Date(first + H), new Date(first + n * D), 3600));
  const byDay = Array.from({ length: n }, () => new Map<string, { m: Record<string, string>; h: Map<number, number> }>());
  for (const part of a.rows) for (const sr of part) {
    const k = keyOf(sr.metric);
    for (const [t, v] of sr.values ?? []) {
      const val = Number(v) || 0;
      if (!val) continue;
      const step = Math.round((t * 1000 - first) / H); // 1 … 24n
      const d = Math.floor((step - 1) / 24), hour = ((step - 1) % 24) + 1;
      if (d < 0 || d >= n) continue;
      const row = byDay[d].get(k) ?? byDay[d].set(k, { m: sr.metric, h: new Map() }).get(k)!;
      row.h.set(hour, (row.h.get(hour) ?? 0) + val);
    }
  }
  const days: RunDays = new Map();
  await Promise.all(byDay.map(async (rows, d) => {
    const day = dayName(first + d * D);
    const list = [...rows.values()];
    const parsed = {
      day: { capped: a.capped, rows: list.map((r) => ({ m: r.m, v: [...r.h.values()].reduce((x, y) => x + y, 0), last: Math.max(0, ...r.h.keys()) })) },
      hours: { capped: a.capped, rows: list.map((r) => ({ m: r.m, h: [...r.h.entries()].sort((x, y) => x[0] - y[0]) })) },
    };
    days.set(day, parsed);
    if (f.keep) {
      // hours first: a reader that sees the day kept can always read its hours
      await writeObj(objKey(f, day, 'hours'), encode(parsed.hours.rows.map((r) => ({ m: r.m, tail: r.h.flat() })), a.capped));
      await writeObj(objKey(f, day, 'day'), encode(parsed.day.rows.map((r) => ({ m: r.m, tail: [r.v, r.last] })), a.capped));
    }
    dayMemory.set(`${famId(f)}:${day}:day`, Promise.resolve(parsed.day));
    dayMemory.set(`${famId(f)}:${day}:hours`, Promise.resolve(parsed.hours));
  }));
  while (dayMemory.size > DAY_MEMORY_MAX) dayMemory.delete(dayMemory.keys().next().value!);
  return { calls: a.calls, days };
}

/** Runs of ≤ RUN_DAYS consecutive days (midnights, sorted), newest first. */
function runsOf(days: number[]): Array<{ first: number; n: number }> {
  const sorted = [...days].sort((a, b) => a - b), runs: Array<{ first: number; n: number }> = [];
  for (const d of sorted) {
    const last = runs[runs.length - 1];
    if (last && d === last.first + last.n * D && last.n < RUN_DAYS) last.n++;
    else runs.push({ first: d, n: 1 });
  }
  return runs.reverse();
}

/** Days not kept yet among `days` (midnights). */
async function missing(f: Family, days: number[]): Promise<number[]> {
  if (!f.keep) return days.filter((d) => !dayMemory.has(`${famId(f)}:${dayName(d)}:day`));
  const kept = await keptDays(f);
  return days.filter((d) => !kept.has(dayName(d)));
}

/**
 * Read the missing days among `days`, newest first, starting no new run after `until`. `done`: all there. `days`: what
 * this call read (so a caller never depends on the memory copy surviving until it reads it).
 */
export async function fillDays(f: Family, days: number[], until: number, opts: { force?: boolean } = {}): Promise<{ done: boolean; read: number; calls: number; days: RunDays }> {
  const need = opts.force ? days : await missing(f, days);
  const got: RunDays = new Map();
  let read = 0, calls = 0, done = true;
  for (const run of runsOf(need)) {
    if (Date.now() > until) { done = false; break; }
    // one reader per run per instance; concurrent requests wait for the same one
    const r = await cached(`tel:run:${famId(f)}:${run.first}:${run.n}`, TTL.long, () => readRun(f, run.first, run.n));
    read += run.n; calls += r.calls;
    for (const [k, v] of r.days) got.set(k, v);
  }
  if (f.keep && read) invalidate(`tel:kept:telemetry/v1/${famId(f)}/`);
  return { done, read, calls, days: got };
}

/** Telemetry for a range is still being read (the router answers 202; the page asks again). */
export class TelemetryPending extends Error { constructor(what: string) { super(`Still reading ${what}.`); this.name = 'TelemetryPending'; } }

/* ---------- ranges ---------- */
export interface TotalRow { metric: Record<string, string>; v: number; /** end of the latest hour (or piece) with a value */ lastSeen: Date | null }

/**
 * Per-series totals over (from, to], everyone included. `from` is taken to the hour before it (≤ 1 h more at the far
 * end, as the 24 h slices before); `to` to the minute before it (so an answer can be reused for a minute).
 */
export interface Piece { start: Date; end: Date; rows: TotalRow[] }
export async function rangeTotals(f: Family, from: Date, to: Date, opts: { what?: string } = {}): Promise<{ rows: TotalRow[]; capped: boolean; /** the range by UTC day (the first and last may be part of one), same figures */ pieces: Piece[] }> {
  recordQuery({ kind: 'promql', text: f.expr('', '<window>'), source: 'CloudWatch PromQL; asked in parts by @resource.enduser.sub when one answer would pass 500 series' + (f.keep ? '; finished UTC days kept in S3' : '') });
  const now = Date.now();
  const a0 = Math.floor(from.getTime() / H) * H, b0 = Math.floor(Math.min(to.getTime(), now) / 60e3) * 60e3;
  const finalEdge = Math.floor((now - FINAL_AFTER_MS) / D) * D;
  const pieces: Array<{ day: number; a: number; b: number; final: boolean }> = [];
  for (let a = a0; a < b0;) { const day = Math.floor(a / D) * D; const b = Math.min(day + D, b0); pieces.push({ day, a, b, final: day + D <= finalEdge }); a = b; }
  const finalDays = [...new Set(pieces.filter((p) => p.final).map((p) => p.day))];
  let fresh: RunDays = new Map();
  if (finalDays.length) {
    const r = await fillDays(f, finalDays, Date.now() + FILL_BUDGET_MS);
    if (!r.done) {
      const what = opts.what ?? 'telemetry';
      markPending({ startedAt: new Date(now).toISOString(), what: `${what} (${finalDays.length} days)` });
      throw new TelemetryPending(what);
    }
    fresh = r.days;
  }
  const out = new Map<string, TotalRow>();
  let capped = false;
  const into = (target: Map<string, TotalRow>, m: Record<string, string>, v: number, seen: number | null) => {
    const k = keyOf(m); const cur = target.get(k) ?? target.set(k, { metric: m, v: 0, lastSeen: null }).get(k)!;
    cur.v += v;
    if (seen !== null && (!cur.lastSeen || seen > cur.lastSeen.getTime())) cur.lastSeen = new Date(seen);
  };
  let piece = new Map<string, TotalRow>();
  const add = (m: Record<string, string>, v: number, seen: number | null) => { if (!v) return; into(out, m, v, seen); into(piece, m, v, seen); };
  const pieceRows: Piece[] = [];
  const read = () => Promise.all(pieces.map(async (p) => {
    const name = dayName(p.day);
    if (p.final && p.a === p.day && p.b === p.day + D) return { p, day: fresh.get(name)?.day ?? await readDay(f, name) };
    if (p.final) return { p, hours: fresh.get(name)?.hours ?? await readHours(f, name) };
    // not final: ask now (cached for a minute; the today piece is shared by every range that ends now)
    return { p, live: await cached(`tel:live:${famId(f)}:${p.a}:${p.b}`, TTL.medium, () => instantSum(f, Math.round((p.b - p.a) / 60e3), new Date(p.b))) };
  }));
  let results = await read();
  // A day listed as kept that couldn't be read (or a memory copy dropped meanwhile): read it again rather than leave a gap.
  const lost = [...new Set(results.filter((r) => ('day' in r && !r.day) || ('hours' in r && !r.hours)).map((r) => r.p.day))];
  if (lost.length) { fresh = new Map([...fresh, ...(await fillDays(f, lost, Infinity, { force: true })).days]); results = await read(); }
  for (const r of results) {
    const { p } = r;
    piece = new Map();
    if ('day' in r) { if (r.day) { capped ||= r.day.capped; for (const row of r.day.rows) add(row.m, row.v, row.last ? p.day + row.last * H : null); } }
    else if ('hours' in r) {
      if (r.hours) {
        capped ||= r.hours.capped;
        // hour h covers (day + (h−1)h, day + h·h]; inside the piece when it ends after a and starts before b
        for (const row of r.hours.rows) { let v = 0, last = 0; for (const [h, x] of row.h) { const end = p.day + h * H; if (end > p.a && end - H < p.b) { v += x; last = Math.max(last, h); } } add(row.m, v, last ? Math.min(p.day + last * H, p.b) : null); }
      }
    } else if (r.live) { capped ||= r.live.capped; for (const row of r.live.rows) add(row.metric, row.v, p.b); }
    pieceRows.push({ start: new Date(p.a), end: new Date(p.b), rows: [...piece.values()] });
  }
  if (capped) markCapped(f.expr('', '<window>'));
  return { rows: [...out.values()], capped, pieces: pieceRows };
}

/** The scheduled refresher: keep the last KEEP_DAYS final days ready for every family, within `budgetMs`. */
export async function warmDays(families: Family[], budgetMs: number): Promise<{ read: number; calls: number; done: boolean }> {
  const finalEdge = Math.floor((Date.now() - FINAL_AFTER_MS) / D) * D;
  const days = Array.from({ length: KEEP_DAYS }, (_, i) => finalEdge - (i + 1) * D);
  const until = Date.now() + budgetMs;
  let read = 0, calls = 0, done = true;
  for (const f of families.filter((x) => x.keep)) {
    const r = await fillDays(f, days, until);
    read += r.read; calls += r.calls; done &&= r.done;
  }
  return { read, calls, done };
}
