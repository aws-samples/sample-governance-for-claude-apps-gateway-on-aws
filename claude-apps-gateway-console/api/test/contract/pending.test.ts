// Long audit-log queries across requests (core/logs.ts, core/query-registry.ts). At 5,000 people a 30-day query
// took ~28 s, past what one request may take (29 s in all), so 30-day Logs, Health, Security and Overview timed out
// (scale test 2026-11-04). Now a request waits up to 20 s, answers 202 "still running", and the next request picks
// up the same CloudWatch query, on this instance or another.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { makeFakeS3 } from '../harness/fakeS3.js';
import { get } from '../harness/call.js';
import { FIXED_NOW } from '../harness/settings.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { __clearQueryRegistryForTests } from '../../src/core/query-registry.js';
import { PENDING_WAIT_MS, REUSE_MS } from '../../src/core/logs.js';

const SIGNIN = 'device.authorize';
let starts = 0; let state: 'Running' | 'Complete' | 'Failed' = 'Running';
/** The sign-in query (one query, /monitoring/signin) runs until `state` says otherwise; everything else is recorded. */
const logs = (match: (q: string) => boolean) => ({
  'logs.StartQueryCommand': (i: unknown) => { if (match(String((i as { queryString: string }).queryString))) starts++; return undefined; },
  'logs.GetQueryResultsCommand': (_i: unknown, ctx: { queryString?: string }) => (ctx.queryString && match(ctx.queryString) && state !== 'Complete' ? { status: state } : undefined),
});
const isSignin = (q: string) => q.includes(SIGNIN);
/** Let the fake clock run until `p` settles (the query is polled every 600 ms). */
const run = async <T,>(p: Promise<T>) => { let done = false; p.then(() => { done = true; }, () => { done = true; }); for (let i = 0; !done && i < 400; i++) await vi.advanceTimersByTimeAsync(250); return p; };

beforeEach(() => { starts = 0; state = 'Running'; vi.useRealTimers(); vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date'] }); });

describe('a 30-day query longer than a request', () => {
  it('answers 202 "still running" after the wait, then the next request gets the same query\'s results', async () => {
    installHarness({ awsOverrides: logs(isSignin) });
    const t0 = Date.now();
    const r1 = await run(get('/monitoring/signin', { range: '30d' }));
    expect(r1.status).toBe(202);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(PENDING_WAIT_MS);
    expect(Date.now() - t0).toBeLessThan(PENDING_WAIT_MS + 2000); // inside the API's 29 s
    expect(r1.body).toMatchObject({ error: 'InsightsPending', pending: true, range: '30 days', retryAfterMs: 3000 });
    expect(String((r1.body as { message: string }).message)).toMatch(/^Still reading 30 days of audit logs \(started 2\d s ago\)/);
    expect(r1.headers).toMatchObject({ 'retry-after': '3' });
    state = 'Complete';
    const r2 = await run(get('/monitoring/signin', { range: '30d' }));
    expect(r2.status).toBe(200);
    expect(r2.body).toHaveProperty('steps');
    expect(starts).toBe(1);
  });
  it('another API instance (empty memory) finds the running query in the bucket instead of starting it again', async () => {
    const s3 = makeFakeS3('dir-bucket');
    installHarness({ awsOverrides: { ...logs(isSignin), ...s3.overrides }, settings: { directoryS3Uri: 's3://dir-bucket/', directoryStore: undefined } });
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(202);
    expect([...s3.keys.keys()].filter((k) => k.startsWith('queries/'))).toHaveLength(1);
    __clearCacheForTests(); __clearQueryRegistryForTests(); // another instance
    state = 'Complete';
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(200);
    expect(starts).toBe(1);
  });
  it('a route that catches the error for an optional section still answers "still running", not a page with a gap', async () => {
    // Overview's p50 is optional (.catch(() => [])); its 30-day query running long must not read as "no latency".
    const p50 = (q: string) => q.includes('status < 400 and ms > 0 | stats pct(ms,50) as p50');
    installHarness({ awsOverrides: logs(p50) });
    const r = await run(get('/overview', { range: '30d' }));
    expect(r.status).toBe(202);
    expect(starts).toBe(1);
  });
  it('Overview\'s "30 days before that" is picked up by the next ask too, though its bounds moved with the clock', async () => {
    // Scale test: its exact bounds changed with every request, so each ask started it again and it never finished.
    const kpi = (q: string) => q.includes('as sessions') && q.includes('as bootstraps');
    installHarness({ awsOverrides: logs(kpi) });
    expect((await run(get('/overview', { range: '30d' }))).status).toBe(202);
    const first = starts; // this range's and the one before it
    expect(first).toBe(2);
    state = 'Complete';
    expect((await run(get('/overview', { range: '30d' }))).status).toBe(200); // ~23 s later on the fake clock
    expect(starts).toBe(first);
  });
  it('a query CloudWatch fails is forgotten: the next request starts a new one', async () => {
    installHarness({ awsOverrides: logs(isSignin) });
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(202);
    state = 'Failed';
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(502);
    state = 'Complete';
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(200);
    expect(starts).toBe(2);
  });
  it('a recorded query CloudWatch no longer knows is started afresh, not a 5-minute error', async () => {
    let forget = false;
    const base = logs(isSignin);
    installHarness({ awsOverrides: { ...base, 'logs.GetQueryResultsCommand': (i: unknown, ctx: { queryString?: string }) => {
      if (forget && (i as { queryId: string }).queryId === 'q1') throw Object.assign(new Error('Query does not exist'), { name: 'ResourceNotFoundException' });
      return base['logs.GetQueryResultsCommand'](i, ctx);
    } } });
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(202);
    forget = true; state = 'Complete';
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(200);
    expect(starts).toBe(2);
  });
  it(`a query older than ${REUSE_MS / 60_000} minutes isn't reused: the view starts a fresh one`, async () => {
    installHarness({ awsOverrides: logs(isSignin) });
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(202);
    vi.setSystemTime(Date.now() + REUSE_MS + 1000);
    state = 'Complete';
    expect((await run(get('/monitoring/signin', { range: '30d' }))).status).toBe(200);
    expect(starts).toBe(2);
  });
  it('a shorter window is unchanged: still running after 25 s is a "timed out" answer, nothing recorded', async () => {
    installHarness({ awsOverrides: logs(isSignin) });
    const r = await run(get('/monitoring/signin', { range: '6h' }));
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ error: 'InsightsTimeout' });
  });
});
