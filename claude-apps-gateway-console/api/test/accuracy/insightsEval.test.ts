// Unit tests for the Insights evaluator itself (one construct per test) over a hand-built 8-line log, plus the
// guarantee that every Insights query the routes emitted while fixtures were recorded parses.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { evaluate } from '../harness/insightsEval.js';
import { nearestRank } from '../harness/percentile.js';
import type { AuditLine } from '../harness/logGen.js';
import { RESPONSES_DIR } from '../harness/fixtures.js';

const F = 'fields @timestamp, ts, evt, request_id, sub, email, path, model, upstream, status, ms, client_ip, reason, result, sha256, policy_index, ttl_hours';
const line = (iso: string, e: Omit<AuditLine, 'ts' | '@timestamp'>): AuditLine => ({ ts: iso, '@timestamp': iso.replace('T', ' ').replace('Z', ''), ...e });
const U1 = 'sub-1', U2 = 'sub-2';
const LOG: AuditLine[] = [
  line('2026-10-01T02:03:04.000Z', { evt: 'inference', sub: U1, email: 'a@x.test', path: '/v1/messages', model: 'claude-opus-5-5', upstream: 'bedrock', status: 200, ms: 1200.5 }),
  line('2026-10-01T02:07:00.000Z', { evt: 'inference', sub: U1, email: 'a@x.test', path: '/v1/messages', model: 'claude-opus-5', upstream: 'bedrock', status: 200, ms: 800 }),
  line('2026-10-01T02:12:30.000Z', { evt: 'inference', sub: U2, email: 'b@x.test', path: '/v1/messages', status: 400, ms: 3 }),
  line('2026-10-01T03:00:00.000Z', { evt: 'inference', sub: U2, email: 'b@x.test', path: '/v1/messages', model: 'claude-opus-5-5', upstream: 'bedrock', status: 502, ms: 20000 }),
  line('2026-10-01T03:30:00.000Z', { evt: 'inference', sub: U2, email: 'b2@x.test', path: '/v1/messages/count_tokens', model: 'claude-opus-5-5', upstream: 'bedrock', status: 501, ms: 4 }),
  line('2026-10-01T04:00:00.000Z', { evt: 'auth.denied', path: '/api/hello', reason: 'missing_token', client_ip: '10.0.0.1' }),
  line('2026-10-01T04:05:00.000Z', { evt: 'session.mint', sub: U1, email: 'a@x.test', result: 'success', ttl_hours: 1 }),
  line('2026-10-02T00:00:00.000Z', { evt: 'inference', sub: U1, email: 'a@x.test', path: '/v1/messages', model: 'claude-opus-5-5', upstream: 'bedrock', status: 200, ms: 0 }),
];
const FROM = new Date('2026-10-01T00:00:00Z'), TO = new Date('2026-10-03T00:00:00Z');
const run = (q: string, from = FROM, to = TO) => evaluate(q, LOG, from, to);
const one = (q: string) => { const r = run(q); expect(r).toHaveLength(1); return r[0]; };

describe('insightsEval: filter', () => {
  it('= on strings and numbers', () => {
    expect(run(`${F} | filter evt = "inference"`)).toHaveLength(6);
    expect(run(`${F} | filter status = 200`)).toHaveLength(3);
    expect(run(`${F} | filter path="/v1/messages"`)).toHaveLength(5);
  });
  it('!= does not match absent fields', () => {
    expect(run(`${F} | filter status != 200`)).toHaveLength(3); // 400, 502, 501 — auth.denied/session.mint have no status
  });
  it('< and >= numeric', () => {
    expect(run(`${F} | filter status < 400`)).toHaveLength(3);
    expect(run(`${F} | filter status >= 400`)).toHaveLength(3);
    expect(run(`${F} | filter ms > 0`)).toHaveLength(5);
  });
  it('in list', () => {
    expect(run(`${F} | filter evt in ["auth.denied","session.mint"]`)).toHaveLength(2);
  });
  it('ispresent', () => {
    expect(run(`${F} | filter ispresent(sub)`)).toHaveLength(7);
    expect(run(`${F} | filter ispresent(upstream)`)).toHaveLength(5);
  });
  it('like /re/ on a field and on @message', () => {
    expect(run(`${F} | filter email like /b/`)).toHaveLength(3);
    expect(run(`${F} | filter client_ip like /10.0.0/`)).toHaveLength(1);
    expect(run('fields @message | filter @message like /missing_token/')).toEqual([{ '@timestamp': '2026-10-01 04:00:00.000', '@message': JSON.stringify(LOG[5]) }]);
  });
  it('and / or / parentheses', () => {
    expect(run(`${F} | filter evt = "inference" and path = "/v1/messages" and status >= 400`)).toHaveLength(2);
    expect(run(`${F} | filter sub = "${U2}" and ((evt = "inference" and path = "/v1/messages" and status >= 400) or evt = "spend.blocked")`)).toHaveLength(2);
    expect(run(`${F} | filter evt = "auth.denied" or evt = "session.mint"`)).toHaveLength(2);
  });
  it('time window is inclusive on both ends', () => {
    expect(run(`${F} | filter ispresent(evt)`, new Date('2026-10-01T02:07:00Z'), new Date('2026-10-01T03:00:00Z'))).toHaveLength(3);
  });
});

describe('insightsEval: stats', () => {
  it('sum(condition) counts matching rows; sum(field) adds numeric values', () => {
    const r = one(`${F} | stats sum(evt="inference" and path="/v1/messages") as requests, sum(evt="inference" and path="/v1/messages" and status>=400) as errors, sum(ttl_hours) as hours`);
    expect(r).toEqual({ requests: '5', errors: '2', hours: '1' });
  });
  it('count() and count_distinct()', () => {
    expect(one(`${F} | stats count() as n, count_distinct(sub) as users`)).toEqual({ n: '8', users: '2' });
  });
  it('pct() is nearest-rank over numeric present values', () => {
    const ms = [1200.5, 800, 3, 20000, 4, 0];
    const r = one(`${F} | filter evt = "inference" | stats pct(ms,50) as p50, pct(ms,95) as p95, count() as n`);
    expect(+r.p50).toBe(nearestRank(ms, 50)); expect(+r.p95).toBe(nearestRank(ms, 95)); expect(r.n).toBe('6');
    const ok = one(`${F} | filter evt = "inference" and path = "/v1/messages" and status < 400 and ms > 0 | stats pct(ms,50) as p50`);
    expect(ok.p50).toBe('800'); // {800, 1200.5}: ceil(0.5·2) = rank 1 → 800
  });
  it('max(@timestamp) keeps the Insights timestamp format; min/max numeric', () => {
    expect(one(`${F} | stats max(@timestamp) as lastSeen, min(ms) as lo, max(ms) as hi`)).toEqual({ lastSeen: '2026-10-02 00:00:00.000', lo: '0', hi: '20000' });
  });
  it('latest(f) takes the value from the newest row that has the field', () => {
    const rows = run(`${F} | filter ispresent(sub) | stats latest(email) as email, max(@timestamp) as lastSeen by sub`);
    expect(rows.find((r) => r.sub === U2)).toEqual({ sub: U2, email: 'b2@x.test', lastSeen: '2026-10-01 03:30:00.000' });
    expect(rows.find((r) => r.sub === U1)?.email).toBe('a@x.test');
  });
  it('bin(1h) labels are UTC floors in YYYY-MM-DD HH:MM:SS.000 and only non-empty buckets appear', () => {
    const rows = run(`${F} | filter evt = "inference" | stats count() as n by bin(1h) as t | sort t asc`);
    expect(rows).toEqual([{ t: '2026-10-01 02:00:00.000', n: '3' }, { t: '2026-10-01 03:00:00.000', n: '2' }, { t: '2026-10-02 00:00:00.000', n: '1' }]);
  });
  it('bin(5m)', () => {
    const rows = run(`${F} | filter sub = "${U1}" and evt = "inference" | stats count() as n by bin(5m) as t | sort t asc`);
    expect(rows.map((r) => r.t)).toEqual(['2026-10-01 02:00:00.000', '2026-10-01 02:05:00.000', '2026-10-02 00:00:00.000']);
  });
  it('by two fields omits group fields that are absent on the row', () => {
    const rows = run(`${F} | filter evt = "inference" and path = "/v1/messages" | stats sum(status<400) as ok, sum(status>=400) as errors by model | sort ok desc`);
    expect(rows[0]).toEqual({ model: 'claude-opus-5-5', ok: '2', errors: '1' });
    expect(rows).toContainEqual({ ok: '0', errors: '1' }); // the rejected (model-less) 400
    const facets = run(`${F} | filter ispresent(evt) | stats count() as n by evt, status`);
    expect(facets).toContainEqual({ evt: 'auth.denied', n: '1' });
    expect(facets).toContainEqual({ evt: 'inference', status: '200', n: '3' });
  });
  it('sort desc is numeric-aware and limit truncates', () => {
    const rows = run(`${F} | filter ispresent(evt) | stats count() as n by evt | sort n desc`);
    expect(rows.map((r) => r.evt)).toEqual(['inference', 'auth.denied', 'session.mint']);
    expect(run(`${F} | filter ispresent(evt) | sort @timestamp desc | limit 2`).map((r) => r['@timestamp'])).toEqual(['2026-10-02 00:00:00.000', '2026-10-01 04:05:00.000']);
    const byMs = run(`${F} | filter ispresent(ms) | sort ms desc | limit 3`).map((r) => r.ms);
    expect(byMs).toEqual(['20000', '1200.5', '800']); // 20000 > 1200.5 numerically (lexically it would lose)
  });
  it('ungrouped stats over an empty window still yields one zero row', () => {
    expect(run(`${F} | stats count() as n, sum(status>=400) as e`, new Date('2027-01-01T00:00:00Z'), new Date('2027-01-02T00:00:00Z'))).toEqual([{ n: '0', e: '0' }]);
  });
  it('non-stats output projects listed fields as strings, absent fields omitted', () => {
    const [r] = run(`${F} | filter evt = "auth.denied"`);
    expect(r).toEqual({ '@timestamp': '2026-10-01 04:00:00.000', ts: '2026-10-01T04:00:00.000Z', evt: 'auth.denied', path: '/api/hello', reason: 'missing_token', client_ip: '10.0.0.1' });
  });
});

describe('insightsEval: unsupported constructs throw with the query text', () => {
  it('stats avg()', () => {
    const q = `${F} | stats avg(ms) as a`;
    expect(() => run(q)).toThrow(/Unsupported Insights construct: stats avg\(\)/);
    expect(() => run(q)).toThrow(q);
  });
  it('unknown stage and bad operator', () => {
    expect(() => run(`${F} | parse @message "*" as x`)).toThrow(/Unsupported Insights construct/);
    expect(() => run(`${F} | filter status =~ 200`)).toThrow(/Unsupported Insights construct/);
  });
});

describe('every recorded route query parses', () => {
  const queries = new Set<string>();
  for (const f of readdirSync(RESPONSES_DIR)) {
    const body = JSON.parse(readFileSync(path.join(RESPONSES_DIR, f), 'utf8')) as { queries?: Array<{ kind: string; text: string }> };
    for (const q of Array.isArray(body) ? [] : body.queries ?? []) if (q.kind === 'insights') queries.add(q.text);
  }
  it('collected a meaningful set of distinct Insights queries from fixtures', () => { expect(queries.size).toBeGreaterThanOrEqual(25); });
  it.each([...queries].map((q) => [q.length > 120 ? q.slice(0, 117) + '…' : q, q]))('%s', (_label, q) => {
    expect(() => evaluate(q, [], FROM, TO)).not.toThrow();
    expect(() => evaluate(q, LOG, FROM, TO)).not.toThrow();
  });
  it('meterNotes query returns [] when no line mentions the meter', () => {
    expect(evaluate('fields @message | filter @message like /spend meter has no exact rates/ | sort @timestamp desc | limit 50', LOG, FROM, TO)).toEqual([]);
  });
});
