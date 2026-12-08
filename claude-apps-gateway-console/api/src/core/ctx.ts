import { AsyncLocalStorage } from 'node:async_hooks';
import { Aws } from './aws.js';
import { loadSettings, type Settings } from './env.js';

export interface Ctx { aws: Aws; s: Settings }

let ctx: Ctx | null = null;
export function getCtx(): Ctx {
  if (!ctx) { const s = loadSettings(); ctx = { aws: new Aws(s), s }; }
  return ctx;
}

/** Test-only: replace the process-wide context (fake Aws + Settings). Production never calls this. */
export function __setCtxForTests(c: Ctx | null): void { ctx = c; }

/** A Logs Insights / PromQL query issued (or served from cache) while handling one request. */
export interface RecordedQuery { kind: 'insights' | 'promql'; text: string; source: string }

/** Something this request needed that was still being read when it had to answer: a long Logs Insights query
 *  (core/logs.ts), or the directory's very first read (core/directory.ts). `what`: "30 days of audit logs". */
export interface PendingQuery { startedAt: string; what: string; range?: string }

// Request-scoped so concurrent dev-server requests never mix their queries.
const als = new AsyncLocalStorage<{ queries: RecordedQuery[]; pending: PendingQuery[] }>();

export function runWithQueries<T>(fn: () => Promise<T>): Promise<T> { return als.run({ queries: [], pending: [] }, fn); }

/** No-op outside a request scope. Deduplicated by query text. */
export function recordQuery(q: RecordedQuery): void {
  const store = als.getStore();
  if (!store || store.queries.some((x) => x.text === q.text)) return;
  store.queries.push(q);
}

export function takeQueries(): RecordedQuery[] | null { return als.getStore()?.queries ?? null; }
// PromQL answers CloudWatch cut at its 500-series maximum (core/promql.ts), for the response to say so.
const capped = new WeakMap<object, Set<string>>();
export function markCapped(expr: string): void { const s = als.getStore(); if (s) (capped.get(s) ?? capped.set(s, new Set()).get(s)!).add(expr); }
export function takeCapped(): string[] { const s = als.getStore(); return s ? [...(capped.get(s) ?? [])] : []; }
/** Marked even when the route catches the error (an optional section), so the answer is "still running", not a gap. */
export function markPending(p: PendingQuery): void { als.getStore()?.pending.push(p); }
export function takePending(): PendingQuery[] { return als.getStore()?.pending ?? []; }
