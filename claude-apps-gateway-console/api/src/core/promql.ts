// CloudWatch Prometheus-compatible query API (OTLP metrics store). Desktop/Cowork telemetry relayed
// by the gateway lands here as claude_code.* metrics labelled with @resource.user.email and
// @resource.enduser.sub. Requests are SigV4-signed for service "monitoring"; IAM needs
// cloudwatch:GetMetricData + cloudwatch:ListMetrics.
// Claude Code exports DELTA temporality, so totals use sum_over_time(), not increase().
import { SignatureV4 } from '@smithy/signature-v4';
import { HttpRequest } from '@smithy/protocol-http';
import { Sha256 } from '@aws-crypto/sha256-js';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { Settings } from './env.js';
import { cached, TTL } from './cache.js';
import { markCapped, recordQuery } from './ctx.js';

type Sample = [number, string];
export interface Vector { metric: Record<string, string>; value: Sample }
export interface Matrix { metric: Record<string, string>; values: Sample[] }
interface PromResp<T> { status: 'success' | 'error'; data?: { resultType: string; result: T[] }; error?: string; warnings?: string[] }

let signer: SignatureV4 | null = null;
function sign(s: Settings) {
  // Profile for local dev; the Lambda execution role (default chain) when deployed.
  const credentials = s.profile ? fromIni({ profile: s.profile }) : fromNodeProviderChain();
  signer ??= new SignatureV4({ service: 'monitoring', region: s.region, credentials, sha256: Sha256 });
  return signer;
}

/**
 * CloudWatch PromQL limits (docs: "PromQL limits and restrictions", read 2026-11-05): 30 queries running at once per
 * account (429 past that), 300 per second (422), and at most 500 series per answer (cut, with a warning, still 200).
 * A 30-day view used to start up to 31 queries at once; this instance keeps to MAX_IN_FLIGHT and retries 429/422.
 */
export const MAX_IN_FLIGHT = 8;
export const SERIES_CAP = 500;
let inFlight = 0;
const queue: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => queue.push(r));
  else inFlight++;
  try { return await fn(); }
  finally { const next = queue.shift(); if (next) next(); else inFlight--; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A query CloudWatch refused. `tooBig`: over a per-query limit (series or samples scanned per 24 h window, or the
 *  20 s execution time; all 422), which asking for a smaller part of the data fixes and asking again doesn't. */
export class PromError extends Error {
  constructor(readonly status: number, message: string, readonly tooBig: boolean) { super(`PromQL ${status}: ${message}`); this.name = 'PromError'; }
}
/** 422 is both "too many per second" (asking again helps) and "this query is too big" (it doesn't). The docs give
 *  the limits but not the messages, so: anything that names a size or time limit is "too big". */
export const tooBigMessage = (m: string) => /scann|series|samples|processed|timeout|timed out|execution/i.test(m) && !/per second|tps|rate|throttl|too many requests/i.test(m);

export interface Answer<T> { rows: T[]; capped: boolean }
async function call<T>(s: Settings, path: string, query: Record<string, string>): Promise<Answer<T>> {
  const host = `monitoring.${s.region}.amazonaws.com`;
  for (let attempt = 0; ; attempt++) {
    const { r, body } = await slot(async () => {
      const req = new HttpRequest({ method: 'GET', protocol: 'https:', hostname: host, path, query, headers: { host } });
      const signed = await sign(s).sign(req);
      const u = new URL(`https://${host}${path}`);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      const res = await fetch(u, { headers: signed.headers as Record<string, string> });
      return { r: res, body: (await res.json().catch(() => ({ status: 'error', error: `HTTP ${res.status}` }))) as PromResp<T> };
    });
    const message = body.error ?? 'query failed';
    const tooBig = r.status === 422 && tooBigMessage(message);
    if ((r.status === 429 || (r.status === 422 && !tooBig)) && attempt < 3) { await sleep(400 * 2 ** attempt + Math.random() * 200); continue; }
    if (!r.ok || body.status !== 'success') throw new PromError(r.status, message, tooBig);
    const rows = body.data?.result ?? [];
    return { rows, capped: rows.length >= SERIES_CAP || !!body.warnings?.some((w) => /truncat/i.test(w)) };
  }
}

/** Instant query, unrecorded and uncached, with whether CloudWatch cut it (core/telemetry.ts splits those). */
export function instantRaw(s: Settings, expr: string, at: Date): Promise<Answer<Vector>> {
  return call<Vector>(s, '/api/v1/query', { query: expr, time: String(Math.floor(at.getTime() / 1000)) });
}
/** Range query, unrecorded and uncached. */
export function rangeRaw(s: Settings, expr: string, from: Date, to: Date, stepSec: number): Promise<Answer<Matrix>> {
  return call<Matrix>(s, '/api/v1/query_range', { query: expr, start: String(Math.floor(from.getTime() / 1000)), end: String(Math.floor(to.getTime() / 1000)), step: String(stepSec) });
}
/** The rows, and the request told when CloudWatch cut them at its series maximum (checked on cached answers too). */
const rowsOf = <T,>(expr: string) => (a: Answer<T>) => { if (a.capped) markCapped(expr); return a.rows; };

/** Instant query evaluated at `at` (default now). */
export function promQuery(s: Settings, expr: string, at = new Date()) {
  recordQuery({ kind: 'promql', text: expr, source: 'CloudWatch PromQL (/api/v1/query)' });
  const t = Math.floor(at.getTime() / 1000);
  return cached(`promq:${expr}:${Math.floor(t / 30)}`, TTL.short, () => call<Vector>(s, '/api/v1/query', { query: expr, time: String(t) })).then(rowsOf<Vector>(expr));
}

/** Range query; stepSec ≥ 60. */
export function promRange(s: Settings, expr: string, from: Date, to: Date, stepSec: number) {
  recordQuery({ kind: 'promql', text: expr, source: 'CloudWatch PromQL (/api/v1/query_range)' });
  const a = Math.floor(from.getTime() / 1000), b = Math.floor(to.getTime() / 1000);
  return cached(`promr:${expr}:${a}:${b}:${stepSec}`, TTL.medium, () => call<Matrix>(s, '/api/v1/query_range', { query: expr, start: String(a), end: String(b), step: String(stepSec) })).then(rowsOf<Matrix>(expr));
}


export const num = (v: Sample) => Number(v[1]) || 0;
export const EMAIL = '@resource.user.email', SUB = '@resource.enduser.sub';
