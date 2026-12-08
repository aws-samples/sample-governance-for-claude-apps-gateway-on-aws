// Models page + catalog editing redesign: one catalog draft at a time, the test call's
// fresh option and admins-only rule, and the combined price lookup the catalog editor uses. Existing response shapes
// are unchanged; the new behaviour rides on status codes and query params, plus one new route (/models/prices).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { installHarness, type HarnessOptions } from '../harness/setup.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';
type B = Record<string, any>;
const VIEWER = { email: 'viewer@localhost', 'cognito:groups': ['console-viewers'] };
const call = async (method: string, p: string, opts: { body?: unknown; session?: string; query?: Record<string, string>; claims?: Record<string, unknown> } = {}) => {
  const headers: Req['headers'] = {};
  if (opts.session !== undefined) headers['x-console-session'] = opts.session;
  return (await dispatch({ method, path: p, query: opts.query ?? {}, headers, viewerIp: null, claims: opts.claims ?? TEST_CLAIMS, body: opts.body })) as { status: number; body: B };
};
const priceList = (f: string) => (JSON.parse(readFileSync(path.join(FIXTURES_DIR, 'pricelist', f), 'utf8')) as { PriceList: string[] }).PriceList;

let dir = '';
async function setup(aws: HarnessOptions['awsOverrides'] = {}) {
  dir = await mkdtemp(path.join(os.tmpdir(), 'console-models-'));
  const configFile = path.join(dir, 'gateway.yaml');
  await writeFile(configFile, await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8'));
  installHarness({ settings: { configFile, localDir: path.join(dir, '.local'), gatewayVersion: '2.1.274' }, awsOverrides: aws });
  enableLocalEdits();
}
afterEach(async () => { disableLocalEditsForTests(); if (dir) await rm(dir, { recursive: true, force: true }); dir = ''; });

describe('POST /drafts kind catalog: one catalog draft at a time', () => {
  beforeEach(() => setup());
  it('returns the open catalog draft (200, same body) instead of creating a second', async () => {
    const first = await call('POST', '/drafts', { body: { kind: 'catalog', title: 'Model catalog changes' }, session: 'a' });
    expect(first.status).toBe(201);
    const again = await call('POST', '/drafts', { body: { kind: 'catalog', title: 'Model catalog changes' }, session: 'b' });
    expect(again.status).toBe(200);
    expect(again.body.draft.id).toBe(first.body.draft.id);
    expect(Object.keys(again.body).sort()).toEqual(Object.keys(first.body).sort());
    // Another session asked: the draft is still held by the first one.
    expect(again.body.mine).toBe(false);
    expect(again.body.held).toMatchObject({ session: 'a' });
    const list = await call('GET', '/drafts', { query: { kind: 'catalog' } });
    expect(list.body.drafts).toHaveLength(1);
  });
  it('a create that carries catalog content is refused (409) while one is open; policy drafts are unaffected', async () => {
    const first = await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 'a' });
    const r = await call('POST', '/drafts', { body: { kind: 'catalog', models: [] }, session: 'a' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'catalog_draft_open', detail: { id: first.body.draft.id } });
    expect((await call('POST', '/drafts', { body: { kind: 'policies' }, session: 'a' })).status).toBe(201);
    expect((await call('POST', '/drafts', { body: { kind: 'policies' }, session: 'a' })).status).toBe(201);
  });
  it('after the draft is discarded, Edit catalog starts a new one', async () => {
    const first = await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 'a' });
    expect((await call('DELETE', `/drafts/${first.body.draft.id}`, { session: 'a' })).status).toBe(200);
    const next = await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 'a' });
    expect(next.status).toBe(201);
    expect(next.body.draft.id).not.toBe(first.body.draft.id);
  });
});

describe('test call: ?fresh=1 and admins only', () => {
  let calls = 0;
  beforeEach(async () => {
    calls = 0;
    await setup({ 'bedrockRuntime.ConverseCommand': () => { calls += 1; return { stopReason: 'max_tokens', output: { message: { role: 'assistant', content: [{ text: 'po' }] } } }; } });
  });
  it('a repeat within 10 minutes returns the cached result; ?fresh=1 makes a new call', async () => {
    const a = await call('GET', '/models/claude-opus-5-5/probe');
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ id: 'claude-opus-5-5', ok: true });
    await call('GET', '/models/claude-opus-5-5/probe');
    expect(calls).toBe(1);
    const f = await call('GET', '/models/claude-opus-5-5/probe', { query: { fresh: '1' } });
    expect(f.status).toBe(200);
    expect(calls).toBe(2);
    // Same keys either way (no response shape change).
    expect(Object.keys(f.body).sort()).toEqual(Object.keys(a.body).sort());
    await call('GET', '/models/probe', { query: { profile: 'us.anthropic.claude-sonnet-5-5' } });
    await call('GET', '/models/probe', { query: { profile: 'us.anthropic.claude-sonnet-5-5', fresh: '1' } });
    expect(calls).toBe(4);
  });
  it('Bedrock\'s error comes back word for word', async () => {
    await setup({ 'bedrockRuntime.ConverseCommand': () => { const e = new Error('Operation not allowed'); e.name = 'ValidationException'; throw e; } });
    const r = await call('GET', '/models/claude-opus-5-5/probe', { query: { fresh: '1' } });
    expect(r.body).toMatchObject({ ok: false, error: 'ValidationException: Operation not allowed' });
  });
  it('viewers get 403 on both probe routes and nothing is sent to Bedrock', async () => {
    const a = await call('GET', '/models/claude-opus-5-5/probe', { claims: VIEWER });
    expect(a.status).toBe(403);
    expect(a.body).toMatchObject({ error: 'view_only' });
    expect((await call('GET', '/models/probe', { query: { profile: 'us.anthropic.claude-sonnet-5-5' }, claims: VIEWER })).status).toBe(403);
    expect(calls).toBe(0);
    // Reading the catalog stays open to viewers.
    expect((await call('GET', '/models/routing', { claims: VIEWER })).status).toBe(200);
  });
});

describe('GET /models/prices: one combined lookup', () => {
  beforeEach(() => setup({
    'pricing.GetProductsCommand': (input) => {
      const f = (input as { Filters: Array<{ Field: string; Value: string }> }).Filters.find((x) => x.Field === 'servicename')!.Value;
      if (f.startsWith('Claude Sonnet 5.5')) return { PriceList: priceList('claude-sonnet-5-5.us-east-1.json') };
      if (f.startsWith('Claude Haiku 4.5')) return { PriceList: priceList('claude-haiku-4-5.us-east-1.json') };
      return { PriceList: [] };
    },
  }));
  it('answers every pair in order, each entry exactly what /models/price returns for it', async () => {
    const pairs = ['us.anthropic.claude-sonnet-5-5|bedrock', 'global.anthropic.claude-haiku-4-5-20251001-v1:0|bedrock', 'us.anthropic.claude-opus-5|bedrock'];
    const r = await call('GET', '/models/prices', { query: { pairs: pairs.join(',') } });
    expect(r.status).toBe(200);
    expect(r.body.prices.map((p: B) => [p.profile, p.status])).toEqual([
      ['us.anthropic.claude-sonnet-5-5', 'found'], ['global.anthropic.claude-haiku-4-5-20251001-v1:0', 'found'], ['us.anthropic.claude-opus-5', 'not_listed'],
    ]);
    const one = await call('GET', '/models/price', { query: { profile: 'us.anthropic.claude-sonnet-5-5', upstream: 'bedrock' } });
    expect(r.body.prices[0]).toEqual(one.body);
  });
  it('a bad pair answers for itself; no pairs or too many is a 400', async () => {
    const r = await call('GET', '/models/prices', { query: { pairs: 'not a profile|bedrock,us.anthropic.claude-sonnet-5-5|nope' } });
    expect(r.status).toBe(200);
    expect(r.body.prices).toEqual([
      expect.objectContaining({ profile: 'not a profile', status: 'unsupported' }),
      expect.objectContaining({ profile: 'us.anthropic.claude-sonnet-5-5', upstream: 'nope', status: 'unsupported', message: 'No upstream named nope.' }),
    ]);
    expect((await call('GET', '/models/prices')).status).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => `us.anthropic.m-${i}|bedrock`).join(',');
    expect((await call('GET', '/models/prices', { query: { pairs: many } })).status).toBe(400);
  });
});
