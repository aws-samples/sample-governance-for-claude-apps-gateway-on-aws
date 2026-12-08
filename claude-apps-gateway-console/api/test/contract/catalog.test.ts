// End to end, in-process: Discover, readiness, AWS Price List rates, and catalog drafts that carry
// pricing.overrides and auto_include_builtin_models through review, rebase and publish.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { readEditable } from '../../src/core/gatewayYaml.js';
import { __setGatewayCheckForTests } from '../../src/core/gatewayCheck.js';
import { installHarness, type HarnessOptions } from '../harness/setup.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';
import { __clearCacheForTests } from '../../src/core/cache.js';

type B = Record<string, any>;
const call = async (method: string, p: string, opts: { body?: unknown; session?: string; version?: number; query?: Record<string, string> } = {}) => {
  const headers: Req['headers'] = {};
  if (opts.session !== undefined) headers['x-console-session'] = opts.session;
  if (opts.version !== undefined) headers['if-match'] = String(opts.version);
  return (await dispatch({ method, path: p, query: opts.query ?? {}, headers, viewerIp: null, claims: TEST_CLAIMS, body: opts.body })) as { status: number; body: B };
};
const priceList = (f: string) => (JSON.parse(readFileSync(path.join(FIXTURES_DIR, 'pricelist', f), 'utf8')) as { PriceList: string[] }).PriceList;
const PRICING = `
# Spend meter rates (test)
pricing:
  overrides:
    - { upstream: bedrock, model: claude-opus-5-5, input: 4.40, output: 22.00, cache_read: 0.22, cache_write: 8.80 }
`;
let dir = '', configFile = '', templateFile = '';
async function setup(aws: HarnessOptions['awsOverrides'] = {}) {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = await mkdtemp(path.join(os.tmpdir(), 'console-catalog-'));
  configFile = path.join(dir, 'gateway.yaml'); templateFile = path.join(dir, 'gateway.yaml.template');
  // The fixture has no pricing block; add one above models: so publish has rows to keep, edit and carry.
  const text = (await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8')).replace(/\nmodels:/, `${PRICING}\nmodels:`);
  await writeFile(configFile, text);
  await writeFile(templateFile, text.replace(/public_url: .*/, 'public_url: @@PUBLIC_URL@@'));
  installHarness({ settings: { configFile, templateFile, localDir: path.join(dir, '.local'), gatewayVersion: '2.1.274' }, awsOverrides: aws });
  enableLocalEdits();
  __setGatewayCheckForTests({ target: async () => ({ image: 'acct.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-abc', env: {} }), runner: async () => ({ exited: false, logs: 'info managed settings: configured', ms: 5 }) });
}
afterEach(async () => { disableLocalEditsForTests(); __setGatewayCheckForTests(null); await rm(dir, { recursive: true, force: true }); });

describe('Discover, readiness and price (fake Bedrock / IAM / Price List)', () => {
  beforeEach(() => setup({
    'pricing.GetProductsCommand': (input) => {
      const f = (input as { Filters: Array<{ Field: string; Value: string }> }).Filters.find((x) => x.Field === 'servicename')!.Value;
      if (f.startsWith('Claude Sonnet 5.5')) return { PriceList: priceList('claude-sonnet-5-5.us-east-1.json') };
      if (f.startsWith('Claude Haiku 4.5')) return { PriceList: priceList('claude-haiku-4-5.us-east-1.json') };
      return { PriceList: [] };
    },
    'bedrock.GetAccountDataRetentionCommand': () => ({ mode: 'default' }),
  }));
  it('groups the recorded profiles by model with geo and global variants', async () => {
    const r = await call('GET', '/models/discover');
    expect(r.body.available).toBe(true);
    const sonnet = r.body.models.find((m: B) => m.base === 'anthropic.claude-sonnet-5-5');
    expect(sonnet).toMatchObject({ name: 'Claude Sonnet 5.5', variants: [{ profileId: 'us.anthropic.claude-sonnet-5-5', scope: 'geo' }, { profileId: 'global.anthropic.claude-sonnet-5-5', scope: 'global' }] });
  });
  it('Discover reports Bedrock unreachable instead of failing', async () => {
    await setup({ 'bedrock.ListInferenceProfilesCommand': () => { const e = new Error('connect timeout'); e.name = 'TimeoutError'; throw e; } });
    const r = await call('GET', '/models/discover');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ available: false, reason: 'TimeoutError: connect timeout', models: [] });
  });
  it('prices geo and global profiles from the Price List, and says when a model is not listed', async () => {
    const geo = await call('GET', '/models/price', { query: { profile: 'us.anthropic.claude-sonnet-5-5', upstream: 'bedrock' } });
    expect(geo.body).toMatchObject({ status: 'found', rates: { input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 }, source: { service: 'Claude Sonnet 5.5 (Amazon Bedrock Edition)', region: 'us-east-1', scope: 'geo', tier: 'Standard', publishedAt: '2026-09-30T00:19:12Z' } });
    const glob = await call('GET', '/models/price', { query: { profile: 'global.anthropic.claude-haiku-4-5-20251001-v1:0', upstream: 'bedrock' } });
    expect(glob.body).toMatchObject({ status: 'found', rates: { input: 1, output: 5, cache_read: 0.1, cache_write: 2 } });
    const none = await call('GET', '/models/price', { query: { profile: 'us.anthropic.claude-opus-5', upstream: 'bedrock' } });
    expect(none.body).toMatchObject({ status: 'not_listed', missing: ['input', 'output', 'cache_read', 'cache_write'] });
    expect((await call('GET', '/models/price', { query: { profile: 'not a profile' } })).status).toBe(400);
  });
  it('the Price List unreachable or denied comes back as unreachable with the reason', async () => {
    await setup({ 'pricing.GetProductsCommand': () => { const e = new Error('no'); e.name = 'AccessDeniedException'; throw e; } });
    const r = await call('GET', '/models/price', { query: { profile: 'us.anthropic.claude-sonnet-5-5', upstream: 'bedrock' } });
    expect(r.body).toMatchObject({ status: 'unreachable', message: expect.stringMatching(/needs pricing:GetProducts/) });
  });
  it('readiness: profile active, task role simulated, retention mode with the fix', async () => {
    await setup({
      'bedrock.GetAccountDataRetentionCommand': () => ({ mode: 'default' }),
      'iam.SimulatePrincipalPolicyCommand': (i) => ({ EvaluationResults: [{ EvalActionName: 'bedrock:InvokeModelWithResponseStream', EvalResourceName: (i as { ResourceArns: string[] }).ResourceArns[0], EvalDecision: 'allowed' }] }),
      'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => ({ guardrailsConfig: [] }),
    });
    const r = await call('GET', '/models/readiness', { query: { profile: 'us.anthropic.claude-fable-5-1', upstream: 'bedrock' } });
    // No guardrail enforced in the account: nothing to cover, so no guardrail row.
    expect(r.body.checks.map((c: B) => [c.id, c.state, c.blocking])).toEqual([['profile', 'ok', false], ['iam', 'ok', false], ['retention', 'fail', false]]);
    expect(r.body.checks[2].fix).toMatch(/aws_review/);
    const missing = await call('GET', '/models/readiness', { query: { profile: 'us.anthropic.claude-nope', upstream: 'bedrock' } });
    expect(missing.body.checks[0]).toMatchObject({ id: 'profile', state: 'fail', blocking: true });
  });
  it('readiness: an enforced guardrail that doesn\'t list the model is a warning with the add-on deploy as the fix', async () => {
    const enforced = (models: string[]) => ({ guardrailsConfig: [{ configId: 'c', guardrailArn: 'arn:aws:bedrock:us-east-1:111122223333:guardrail/gr1', guardrailId: 'gr1', guardrailVersion: '3', owner: 'ACCOUNT', modelEnforcement: { includedModels: models, excludedModels: [] } }] });
    const iam = (i: unknown) => ({ EvaluationResults: [{ EvalActionName: 'bedrock:InvokeModelWithResponseStream', EvalResourceName: (i as { ResourceArns: string[] }).ResourceArns[0], EvalDecision: 'allowed' }] });
    await setup({ 'bedrock.GetAccountDataRetentionCommand': () => ({ mode: 'aws_review' }), 'iam.SimulatePrincipalPolicyCommand': iam,
      'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => enforced(['anthropic.claude-opus-5-5']) });
    const off = await call('GET', '/models/readiness', { query: { profile: 'us.anthropic.claude-fable-5-1', upstream: 'bedrock' } });
    const g = off.body.checks.find((c: B) => c.id === 'guardrail');
    expect(g).toMatchObject({ state: 'fail', blocking: false, text: expect.stringMatching(/gr1 v3\) doesn't list anthropic\.claude-fable-5-1/), fix: expect.stringMatching(/scripts\/deploy\.sh guardrail deploy/) });
    // Listed (the profile's foundation model, from the recorded profiles), and "every model" lists: covered.
    for (const models of [['anthropic.claude-fable-5-1', 'anthropic.claude-opus-5-5'], [], ['ALL']]) {
      __clearCacheForTests(); // the enforced list is cached; each case is a fresh read
      await setup({ 'bedrock.GetAccountDataRetentionCommand': () => ({ mode: 'aws_review' }), 'iam.SimulatePrincipalPolicyCommand': iam, 'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => enforced(models) });
      const on = await call('GET', '/models/readiness', { query: { profile: 'us.anthropic.claude-fable-5-1', upstream: 'bedrock' } });
      expect([models, on.body.checks.find((c: B) => c.id === 'guardrail')]).toMatchObject([models, { state: 'ok', blocking: false }]);
    }
    // Unreadable: unknown, never a pass.
    __clearCacheForTests();
    await setup({ 'bedrock.GetAccountDataRetentionCommand': () => ({ mode: 'aws_review' }), 'iam.SimulatePrincipalPolicyCommand': iam,
      'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => { const e = new Error('denied'); e.name = 'AccessDeniedException'; throw e; } });
    const unk = await call('GET', '/models/readiness', { query: { profile: 'us.anthropic.claude-fable-5-1', upstream: 'bedrock' } });
    expect(unk.body.checks.find((c: B) => c.id === 'guardrail')).toMatchObject({ state: 'unknown', blocking: false });
  });
  it('retention unreadable shows as unknown with the missing permission', async () => {
    await setup({ 'bedrock.GetAccountDataRetentionCommand': () => { const e = new Error('denied'); e.name = 'AccessDeniedException'; throw e; } });
    const r = await call('GET', '/models/readiness', { query: { profile: 'us.anthropic.claude-fable-5-1', upstream: 'bedrock' } });
    expect(r.body.checks.find((c: B) => c.id === 'retention')).toMatchObject({ state: 'unknown', text: expect.stringMatching(/bedrock:GetAccountDataRetention/) });
  });
});

describe('catalog drafts carry pricing and the built-ins switch', () => {
  beforeEach(() => setup());
  const sonnet = { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', upstream_model: { bedrock: 'us.anthropic.claude-sonnet-5-5' } };
  const sonnetRow = { upstream: 'bedrock', model: 'claude-sonnet-5-5', input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 };
  it('starts from the published rows, lists price and switch changes, and publishes them into both files', async () => {
    const d = (await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 's' })).body.draft;
    expect(d.pricing).toEqual([{ upstream: 'bedrock', model: 'claude-opus-5-5', input: 4.4, output: 22, cache_read: 0.22, cache_write: 8.8 }]);
    expect(d.autoInclude).toBe(false);
    const r = await call('PUT', `/drafts/${d.id}`, { body: { models: [...d.models, sonnet], pricing: [...d.pricing, sonnetRow], autoInclude: true }, session: 's', version: 1 });
    expect(r.body.errors).toBe(0);
    expect(r.body.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ policy: 'claude-sonnet-5-5', kind: 'added' }),
      expect.objectContaining({ policy: 'Price · claude-sonnet-5-5 on bedrock', kind: 'added', key: 'pricing' }),
      expect.objectContaining({ policy: 'Built-in models', kind: 'changed', before: false, after: true }),
    ]));
    await call('POST', `/drafts/${d.id}/check`, { session: 's' });
    const pub = await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: 2 });
    expect(pub.status).toBe(200);
    expect(pub.body.files.template.written).toBe(true);
    for (const f of [configFile, templateFile]) {
      const e = readEditable(await readFile(f, 'utf8'));
      expect(e.pricing.map((x) => x.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
      expect(e.autoInclude).toBe(true);
      expect(e.models.map((m) => m.id)).toContain('claude-sonnet-5-5');
    }
    // The untouched row kept its exact text.
    expect(await readFile(configFile, 'utf8')).toContain('    - { upstream: bedrock, model: claude-opus-5-5, input: 4.40, output: 22.00, cache_read: 0.22, cache_write: 8.80 }');
  });
  it('review shows a price change in what Claude Code receives (modelPricing)', async () => {
    const d = (await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 's' })).body.draft;
    await call('PUT', `/drafts/${d.id}`, { body: { pricing: [{ ...d.pricing[0], input: 5 }] }, session: 's', version: 1 });
    const diff = (await call('GET', `/drafts/${d.id}/diff`)).body;
    const code = diff.clients.map((c: B) => c.code).filter((x: B) => x.added || x.removed);
    expect(code.length).toBeGreaterThan(0);
    const lines = code[0].lines.filter((l: B) => l.t !== ' ').map((l: B) => `${l.t}${l.l.trim()}`);
    expect(lines).toEqual(expect.arrayContaining(['-"input": 4.4,', '+"input": 5,']));
    // Desktop doesn't receive prices.
    expect(diff.clients.every((c: B) => !c.desktop.added && !c.desktop.removed)).toBe(true);
  });
  it('a bad rate blocks publish', async () => {
    const d = (await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 's' })).body.draft;
    const r = await call('PUT', `/drafts/${d.id}`, { body: { pricing: [{ ...d.pricing[0], input: 0 }] }, session: 's', version: 1 });
    expect(r.body.lints.find((l: B) => l.key === 'pricing.bedrock|claude-opus-5-5')).toMatchObject({ severity: 'error' });
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: 2 })).status).toBe(422);
    expect((await call('PUT', `/drafts/${d.id}`, { body: { pricing: [{ upstream: 'bedrock' }] }, session: 's', version: 2 })).status).toBe(400);
  });
  it('rebase merges untouched rows and asks about a row both sides changed', async () => {
    // One catalog draft at a time, so "someone else published" is a policy-free edit of gateway.yaml made after b started.
    const b = (await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 'b' })).body.draft;
    const text = await readFile(configFile, 'utf8');
    await writeFile(configFile, text.replace('cache_write: 8.80 }', 'cache_write: 9 }'));
    await call('PUT', `/drafts/${b.id}`, { body: { pricing: [{ ...b.pricing[0], cache_write: 10 }], autoInclude: true }, session: 'b', version: 1 });
    const r1 = await call('POST', `/drafts/${b.id}/rebase`, { session: 'b' });
    expect(r1.body.rebased).toBe(false);
    expect(r1.body.conflicts.map((c: B) => c.key)).toEqual(['price:bedrock|claude-opus-5-5']);
    const r2 = await call('POST', `/drafts/${b.id}/rebase`, { session: 'b', body: { resolutions: { 'price:bedrock|claude-opus-5-5': 'mine' } } });
    expect(r2.body.rebased).toBe(true);
    expect(r2.body.draft.pricing[0].cache_write).toBe(10);
    expect(r2.body.draft.autoInclude).toBe(true);
  });
  it('GET /models lists the saved rows for the pricing view', async () => {
    const r = await call('GET', '/models');
    expect(r.body.pricing).toEqual([{ upstream: 'bedrock', model: 'claude-opus-5-5', input: 4.4, output: 22, cache_read: 0.22, cache_write: 8.8 }]);
  });
});
