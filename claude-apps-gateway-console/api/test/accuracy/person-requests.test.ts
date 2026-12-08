// One person's requests with the tokens of each: the gateway line's upstream_request_id is the
// Bedrock invocation record's requestId (checked live 2026-12-01). Logs Insights is stubbed; the queries it gets are
// asserted as text.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedConfig } from '../../src/shared/types.js';
const calls = vi.hoisted(() => ({ queries: [] as Array<{ group: string; query: string; from: Date; to: Date }>, lines: [] as Record<string, string>[], records: [] as Record<string, string>[], recordsError: null as Error | null }));
vi.mock('../../src/core/logs.js', async (orig) => ({
  ...(await orig<typeof import('../../src/core/logs.js')>()),
  insights: async (_aws: unknown, group: string, query: string, from: Date, to: Date) => {
    calls.queries.push({ group, query, from, to });
    if (group === '/claude-gateway/gateway') return calls.lines;
    if (calls.recordsError) throw calls.recordsError;
    return calls.records;
  },
}));
const price = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../../src/core/catalog.js', async (orig) => ({
  ...(await orig<typeof import('../../src/core/catalog.js')>()),
  awsPrice: (...a: unknown[]) => price.fn(...a),
  inferenceProfiles: async () => [{ id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', name: 'US Anthropic Claude Haiku 4.5' }],
}));
import { personRequests, linesQuery, recordsQuery, profileOf, ratesFor, PENDING_MS } from '../../src/core/requests.js';

const NOW = Date.parse('2026-12-01T18:00:00Z');
const HAIKU = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const cfg = (over: Partial<NormalizedConfig> = {}) => ({ upstreams: [{ name: 'bedrock', provider: 'bedrock', region: 'us-east-1' }], pricing: null, ...over }) as unknown as NormalizedConfig;
const line = (iso: string, o: Record<string, string> = {}) => ({ '@timestamp': iso.replace('T', ' ').replace('Z', ''), request_id: `req-${iso}`, model: 'claude-haiku-4-5', upstream: 'bedrock', path: '/v1/messages', status: '200', ms: '2000', ...o });
const rec = (id: string, o: Record<string, string> = {}) => ({ requestId: id, operation: 'InvokeModelWithResponseStream', modelId: `arn:aws:bedrock:us-east-1:111111111111:inference-profile/${HAIKU}`,
  inferenceRegion: 'us-east-2', 'input.inputTokenCount': '1000', 'output.outputTokenCount': '500', 'input.cacheReadInputTokenCount': '20000', 'input.cacheWriteInputTokenCount': '4000', ...o });
const page = (over: Partial<Parameters<typeof personRequests>[0]> = {}) => personRequests({
  aws: {} as never, logGroup: '/claude-gateway/gateway', invocationLogGroup: '/claude-gateway/bedrock-invocations', region: 'us-east-1', cfg: cfg(),
  sub: 'b4d824d8-0000-7000-8000-0df8f130697e', from: new Date(NOW - 86400e3), to: new Date(NOW), before: null, limit: 2, now: NOW, ...over,
});
beforeEach(() => {
  calls.queries.length = 0; calls.lines = []; calls.records = []; calls.recordsError = null;
  price.fn.mockReset();
  price.fn.mockResolvedValue({ status: 'found', rates: { input: 1, output: 5, cache_read: 0.1, cache_write: 2 }, source: {} });
});

describe('one person\'s requests', () => {
  it('joins each line to its Bedrock record and prices it at the AWS Price List rates, cache writes at 1.25 × input', async () => {
    calls.lines = [line('2026-12-01T17:00:00.000Z', { upstream_request_id: 'b-1' })];
    calls.records = [rec('b-1')];
    const r = await page();
    expect(r.requests[0]).toMatchObject({
      upstreamRequestId: 'b-1', tokensState: 'ok', tokens: { input: 1000, output: 500, cacheRead: 20000, cacheWrite: 4000 },
      profile: HAIKU, inferenceRegion: 'us-east-2', stream: true, outputPerSecond: 250, status: 200, ms: 2000,
    });
    // 1000 × $1 + 500 × $5 + 20000 × $0.10 + 4000 × $1.25, per million tokens
    expect(r.requests[0].costUsd).toBeCloseTo((1000 + 2500 + 2000 + 5000) / 1e6, 9);
    expect(price.fn).toHaveBeenCalledWith(HAIKU, 'us-east-1', 'US Anthropic Claude Haiku 4.5');
    expect(r.tokens).toEqual({ on: true });
  });
  it('prices at the gateway.yaml pricing.overrides row when there is one', async () => {
    calls.lines = [line('2026-12-01T17:00:00.000Z', { upstream_request_id: 'b-1' })];
    calls.records = [rec('b-1')];
    const r = await page({ cfg: cfg({ pricing: { overrides: [{ upstream: 'bedrock', model: HAIKU, input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 }] } }) });
    expect(r.requests[0].costUsd).toBeCloseTo((2000 + 5000 + 4000 + 10000) / 1e6, 9);
    expect(price.fn).not.toHaveBeenCalled();
  });
  it('says pending while a record can still arrive, none after, and off without invocation logs', async () => {
    calls.lines = [line(new Date(NOW - 60_000).toISOString(), { upstream_request_id: 'b-new' }), line(new Date(NOW - PENDING_MS - 60_000).toISOString(), { upstream_request_id: 'b-old' })];
    const r = await page();
    expect(r.requests.map((x) => x.tokensState)).toEqual(['pending', 'none']);
    // refused before Bedrock: no upstream request ID at all
    calls.lines = [line(new Date(NOW - 60_000).toISOString(), { status: '429', model: 'null', upstream: 'null' })];
    expect((await page()).requests[0]).toMatchObject({ tokensState: 'none', model: null, upstream: null, status: 429 });
    calls.queries.length = 0;
    calls.lines = [line(new Date(NOW - 60_000).toISOString(), { upstream_request_id: 'b-new' })];
    const off = await page({ invocationLogGroup: undefined });
    expect(off.requests[0].tokensState).toBe('off');
    expect(off.tokens.on).toBe(false);
    expect(off.tokens.note).toMatch(/deployed with CONSOLE_INVOCATION_LOGS=false/);
    expect(calls.queries.filter((q) => q.group !== '/claude-gateway/gateway')).toHaveLength(0);
  });
  // The account's setting now: someone else's (kept by the deploy) or off.
  it('says why there are no tokens when the account logs elsewhere or not at all, and still shows older records', async () => {
    calls.lines = [line(new Date(NOW - 60_000).toISOString(), { upstream_request_id: 'b-new' }), line('2026-12-01T17:00:00.000Z', { upstream_request_id: 'b-1' })];
    calls.records = [rec('b-1')];
    const other = await page({ logging: { state: 'other', to: 'S3 bucket org-bedrock-logs' } });
    expect(other.tokens).toEqual({ on: false, note: expect.stringMatching(/^Bedrock model invocation logging in us-east-1 already went to S3 bucket org-bedrock-logs .*left as it is/) });
    expect(other.requests.map((x) => x.tokensState)).toEqual(['off', 'ok']);
    const off = await page({ logging: { state: 'off' } });
    expect(off.tokens).toEqual({ on: false, note: expect.stringMatching(/is off in us-east-1.*Deploy the Admin Center again/) });
    expect(off.requests.map((x) => x.tokensState)).toEqual(['off', 'ok']);
    // ours, or unknown (the read failed): as before
    for (const state of ['ours', 'unknown'] as const) {
      const r = await page({ logging: { state } });
      expect(r.tokens).toEqual({ on: true });
      expect(r.requests.map((x) => x.tokensState)).toEqual(['pending', 'ok']);
    }
  });
  it('reads the account\'s setting once, through the Bedrock control plane', async () => {
    const { loggingNow } = await import('../../src/core/requests.js');
    const { __clearCacheForTests } = await import('../../src/core/cache.js');
    __clearCacheForTests();
    const send = vi.fn(async () => ({ loggingConfig: { cloudWatchConfig: { logGroupName: '/claude-gateway/bedrock-invocations', roleArn: 'r' } } }));
    const aws = { bedrock: { send } } as never;
    expect(await loggingNow(aws, '/claude-gateway/bedrock-invocations')).toEqual({ state: 'ours' });
    expect(await loggingNow(aws, '/claude-gateway/bedrock-invocations')).toEqual({ state: 'ours' });
    expect(send).toHaveBeenCalledTimes(1);
    __clearCacheForTests();
    send.mockResolvedValueOnce({ loggingConfig: { s3Config: { bucketName: 'org-bedrock-logs' } } } as never);
    expect(await loggingNow(aws, '/claude-gateway/bedrock-invocations')).toEqual({ state: 'other', to: 'S3 bucket org-bedrock-logs' });
    __clearCacheForTests();
    send.mockResolvedValueOnce({} as never);
    expect(await loggingNow(aws, '/claude-gateway/bedrock-invocations')).toEqual({ state: 'off' });
    __clearCacheForTests();
    send.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }) as never);
    expect(await loggingNow(aws, '/claude-gateway/bedrock-invocations')).toEqual({ state: 'unknown' });
    __clearCacheForTests();
  });
  it('a failed records query lists the requests without tokens and says why', async () => {
    calls.lines = [line('2026-12-01T17:00:00.000Z', { upstream_request_id: 'b-1' })];
    calls.recordsError = new Error('AccessDeniedException: not authorized');
    const r = await page();
    expect(r.requests[0]).toMatchObject({ tokensState: 'off', tokens: null, costUsd: null });
    expect(r.tokens.note).toMatch(/Couldn't read the Bedrock invocation logs: AccessDenied/);
  });
  it('pages newest first: one more line than the page says there is an older page, from where this one ended', async () => {
    calls.lines = [line('2026-12-01T17:00:03.000Z'), line('2026-12-01T17:00:02.000Z'), line('2026-12-01T17:00:01.000Z')];
    const r = await page();
    expect(r.requests).toHaveLength(2);
    expect(r.next).toBe(String(Date.parse('2026-12-01T17:00:02.000Z')));
    const before = Number(r.next);
    calls.lines = [line('2026-12-01T17:00:01.000Z')];
    const older = await page({ before });
    expect(older.next).toBeNull();
    const q = calls.queries.at(-1)!;
    expect(q.query).toContain(`toMillis(@timestamp) < ${before}`);
    expect(q.to.getTime()).toBe(before + 1000);
  });
  it('only queries upstream request IDs of the gateway\'s form, and only this person\'s inference lines', async () => {
    calls.lines = [line('2026-12-01T17:00:00.000Z', { upstream_request_id: 'ok-1' }), line('2026-12-01T16:00:00.000Z', { upstream_request_id: 'bad"] | filter 1=1 | fields x ["' })];
    await page();
    const recQ = calls.queries.find((q) => q.group === '/claude-gateway/bedrock-invocations')!;
    expect(recQ.query).toContain('requestId in ["ok-1"]');
    expect(recQ.query).not.toContain('bad');
    // the record window: 11 minutes before the oldest line (a response runs up to 10) to 2 after the newest
    expect(recQ.from.getTime()).toBe(Date.parse('2026-12-01T16:00:00.000Z') - 11 * 60_000);
    expect(recQ.to.getTime()).toBe(Date.parse('2026-12-01T17:00:00.000Z') + 2 * 60_000);
    expect(linesQuery('a"b', 50, null)).toBe('fields @timestamp, ts, request_id, upstream_request_id, model, upstream, path, status, ms | filter sub = "ab" and evt = "inference" | sort @timestamp desc | limit 51');
  });
  it('says when an upstream calls Bedrock in a Region invocation logging doesn\'t cover', async () => {
    calls.lines = [];
    const r = await page({ cfg: cfg({ upstreams: [{ name: 'bedrock', provider: 'bedrock', region: 'us-east-1' }, { name: 'west', provider: 'bedrock', region: 'us-west-2' }] }) });
    expect(r.tokens.note).toBe('Invocation logging is on in us-east-1 only; calls the gateway sends to Bedrock in us-west-2 have no tokens here.');
  });
  it('reads the served model out of the record\'s ARN', () => {
    expect(profileOf(`arn:aws:bedrock:us-east-1:1:inference-profile/${HAIKU}`)).toBe(HAIKU);
    expect(profileOf('arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-haiku-20240307-v1:0')).toBe('anthropic.claude-3-haiku-20240307-v1:0');
    expect(profileOf(undefined)).toBeNull();
    expect(recordsQuery(['a', 'b'])).toMatch(/filter requestId in \["a","b"\] \| limit 2$/);
  });
  it('never guesses a cache read rate: no cost when the request read the cache and no source gives one', async () => {
    calls.lines = [line('2026-12-01T17:00:00.000Z', { upstream_request_id: 'b-1' }), line('2026-12-01T16:59:00.000Z', { upstream_request_id: 'b-2' })];
    calls.records = [rec('b-1'), rec('b-2', { 'input.cacheReadInputTokenCount': '0' })];
    price.fn.mockResolvedValue({ status: 'not_listed', rates: { input: 1, output: 5 }, missing: ['cache_read', 'cache_write'], source: {} });
    const r = await page();
    expect(r.requests[0].costUsd).toBeNull();
    expect(r.requests[1].costUsd).toBeCloseTo((1000 + 2500 + 5000) / 1e6, 9);
  });
  it('no rates: no cost (another provider, or the Price List unreachable)', async () => {
    expect(await ratesFor(cfg({ upstreams: [{ name: 'anthropic', provider: 'anthropic' }] }), 'us-east-1', 'anthropic', 'claude-haiku-4-5', 'claude-haiku-4-5')).toBeNull();
    price.fn.mockResolvedValue({ status: 'unreachable', message: 'no', source: {} });
    expect(await ratesFor(cfg(), 'us-east-1', 'bedrock', HAIKU, 'claude-haiku-4-5')).toBeNull();
  });
});
