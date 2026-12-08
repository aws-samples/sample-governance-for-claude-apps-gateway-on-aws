// Model catalog helpers. Price List parsing runs on responses recorded from the live AWS Price List
// (us-east-1, 2026-10-06), one per naming scheme. Writers keep untouched lines byte for byte.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { lintModels, lintPricing, modelDisplayName, parsePriceList, priceListService, profileBase, profileScope, suggestModelId, MODEL_ID_RE, type RawPriceRow } from '../../src/shared/policyEdit.js';
import { groupProfiles } from '../../src/core/catalog.js';
import { readEditable, writeAutoInclude, writePricing, carryBlocks } from '../../src/core/gatewayYaml.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';

const recorded = (f: string) => (JSON.parse(readFileSync(path.join(FIXTURES_DIR, 'pricelist', f), 'utf8')) as { PriceList: string[] }).PriceList;

describe('profiles', () => {
  it('scope, base and suggested id from the profile id', () => {
    expect(profileScope('global.anthropic.claude-sonnet-5-5')).toBe('global');
    expect(profileScope('us.anthropic.claude-sonnet-5-5')).toBe('geo');
    expect(profileScope('anthropic.claude-sonnet-5-5')).toBe('region');
    expect(profileBase('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(suggestModelId('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('claude-haiku-4-5');
    expect(suggestModelId('global.anthropic.claude-opus-4-6-v1')).toBe('claude-opus-4-6');
    expect(MODEL_ID_RE.test(suggestModelId('us.anthropic.claude-sonnet-5-5'))).toBe(true);
  });
  it('display name from the Bedrock profile name, or from the id', () => {
    expect(modelDisplayName('us.anthropic.claude-opus-5-5', 'US Anthropic Claude Opus 5.5')).toBe('Claude Opus 5.5');
    expect(modelDisplayName('global.anthropic.claude-opus-4-5-20251101-v1:0', 'GLOBAL Anthropic Claude Opus 4.5')).toBe('Claude Opus 4.5');
    expect(modelDisplayName('global.anthropic.claude-sonnet-4-20250514-v1:0', 'Global Claude Sonnet 4')).toBe('Claude Sonnet 4');
    expect(modelDisplayName('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('Claude Haiku 4.5');
    expect(priceListService('Claude Sonnet 5.5')).toBe('Claude Sonnet 5.5 (Amazon Bedrock Edition)');
  });
  it('groups Anthropic profiles by model with geo first, then global', () => {
    const g = groupProfiles([
      { id: 'global.anthropic.claude-sonnet-5-5', name: 'Global Anthropic Claude Sonnet 5.5', status: 'ACTIVE', regions: ['us-east-1'], models: [] },
      { id: 'us.anthropic.claude-sonnet-5-5', name: 'US Anthropic Claude Sonnet 5.5', status: 'ACTIVE', regions: ['us-east-1', 'us-west-2'], models: [] },
      { id: 'us.meta.llama4', name: 'US Meta Llama 4', status: 'ACTIVE', regions: [], models: [] },
    ]);
    expect(g).toEqual([{ base: 'anthropic.claude-sonnet-5-5', name: 'Claude Sonnet 5.5', variants: [
      { profileId: 'us.anthropic.claude-sonnet-5-5', scope: 'geo', status: 'ACTIVE', regions: ['us-east-1', 'us-west-2'] },
      { profileId: 'global.anthropic.claude-sonnet-5-5', scope: 'global', status: 'ACTIVE', regions: ['us-east-1'] },
    ] }]);
  });
});

describe('parsePriceList (recorded AWS Price List responses)', () => {
  it('newer naming (input_tokens_standard…): Sonnet 5.5 geo and global', () => {
    const e = recorded('claude-sonnet-5-5.us-east-1.json');
    expect(parsePriceList(e, 'geo')).toEqual({ rates: { input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 }, missing: [], publishedAt: '2026-09-30T00:19:12Z', effectiveDate: expect.any(String) });
    expect(parsePriceList(e, 'global').rates).toEqual({ input: 2, output: 10, cache_read: 0.2, cache_write: 4 });
  });
  it('older naming (InputTokenCount…): Haiku 4.5, ignoring batch, latency-optimized and reserved rows', () => {
    const e = recorded('claude-haiku-4-5.us-east-1.json');
    expect(parsePriceList(e, 'geo').rates).toEqual({ input: 1.1, output: 5.5, cache_read: 0.11, cache_write: 2.2 });
    expect(parsePriceList(e, 'global').rates).toEqual({ input: 1, output: 5, cache_read: 0.1, cache_write: 2 });
    expect(parsePriceList(e, 'region').rates).toEqual(parsePriceList(e, 'geo').rates);
  });
  it('reports the rates it could not find', () => {
    const e = recorded('claude-sonnet-5-5.us-east-1.json').filter((x) => !x.includes('cache_write_tokens_1h_standard'));
    expect(parsePriceList(e, 'geo').missing).toEqual(['cache_write']);
    expect(parsePriceList([], 'geo')).toEqual({ rates: {}, missing: ['input', 'output', 'cache_read', 'cache_write'], publishedAt: null, effectiveDate: null });
  });
});

describe('pricing lints', () => {
  const models = [{ id: 'claude-opus-5-5', upstream_model: { bedrock: 'us.anthropic.claude-opus-5-5' } }];
  const ok: RawPriceRow = { upstream: 'bedrock', model: 'claude-opus-5-5', input: 4.4, output: 22, cache_read: 0.22, cache_write: 8.8 };
  const msgs = (rows: RawPriceRow[], auto = false) => lintPricing(rows, models, ['bedrock'], auto).map((l) => `${l.severity}: ${l.message}`);
  // Each error below is one the real gateway 2.1.274 refuses to boot on (checked 2026-10-06).
  it('accepts a complete row', () => { expect(msgs([ok])).toEqual([]); });
  it('needs all four rates, each > 0 and ≤ 10000', () => {
    expect(msgs([{ ...ok, cache_write: undefined }])[0]).toMatch(/^error: .*enter all four rates.*\(cache_write\)/);
    expect(msgs([{ ...ok, input: 0 }])[0]).toMatch(/^error: .*\(input\)/);
    expect(msgs([{ ...ok, output: 10001 }])[0]).toMatch(/^error: .*\(output\)/);
  });
  it('needs a configured upstream and one row per (upstream, model)', () => {
    expect(msgs([{ ...ok, upstream: 'nope' }])[0]).toMatch(/"nope" isn't a configured upstream/);
    expect(msgs([ok, ok])).toEqual(['error: claude-opus-5-5 on bedrock has two price rows.']);
  });
  it('warns on a row for a model not in the catalog (only when built-ins are off) and on a model with no row', () => {
    expect(msgs([ok, { ...ok, model: 'x' }])).toEqual(['warning: x on bedrock: has a price row but isn\'t in the catalog.']);
    expect(msgs([ok, { ...ok, model: 'x' }], true)).toEqual([]);
    expect(msgs([])[0]).toMatch(/^warning: claude-opus-5-5 on bedrock has no price row/);
  });
  it('lintModels runs them and checks the id format', () => {
    expect(lintModels([{ id: 'Bad Id', upstream_model: { bedrock: 'x' } }], { upstreamNames: ['bedrock'], policies: [] })[0].message).toMatch(/lowercase letters/);
    expect(lintModels(models, { upstreamNames: ['bedrock'], policies: [], pricing: [{ ...ok, input: -1 }] }).map((l) => l.key)).toEqual(['pricing.bedrock|claude-opus-5-5']);
  });
});

const FILE = `# head
auto_include_builtin_models: false   # explicit catalog
# Spend meter rates
pricing:
  overrides:
    - { upstream: bedrock, model: claude-opus-5-5,  input: 4.40,  output: 22.00, cache_read: 0.22, cache_write: 8.80 }
    - { upstream: bedrock, model: claude-haiku-4-5, input: 1.10,  output: 5.50,  cache_read: 0.11, cache_write: 2.20 }

models:
  - id: claude-opus-5-5
    upstream_model:
      bedrock: us.anthropic.claude-opus-5-5
`;
describe('writePricing / writeAutoInclude', () => {
  const rows = readEditable(FILE).pricing;
  it('reads rows and the built-ins switch', () => {
    expect(rows.map((r) => r.model)).toEqual(['claude-opus-5-5', 'claude-haiku-4-5']);
    expect(rows[0]).toMatchObject({ input: 4.4, cache_write: 8.8 });
    expect(readEditable(FILE).autoInclude).toBe(false);
    expect(readEditable('models: []\n').autoInclude).toBe(true);
  });
  it('no change → identical text; an edited row is rewritten, the other keeps its aligned text', () => {
    expect(writePricing(FILE, rows)).toBe(FILE);
    const out = writePricing(FILE, [{ ...rows[0], cache_write: 9.5 }, rows[1]]);
    expect(out).toContain('cache_write: 9.50 }'); // the yaml library keeps the original two decimals
    expect(out).toContain('    - { upstream: bedrock, model: claude-haiku-4-5, input: 1.10,  output: 5.50,  cache_read: 0.11, cache_write: 2.20 }');
    expect(out.replace(/\n {4}- \{ upstream: bedrock, model: claude-opus-5-5.*\n/, '\n')).toBe(FILE.replace(/\n {4}- \{ upstream: bedrock, model: claude-opus-5-5.*\n/, '\n'));
  });
  it('a new row prints as a flow map; removing every row drops the block (an empty overrides: fails boot)', () => {
    const added = writePricing(FILE, [...rows, { upstream: 'bedrock', model: 'claude-sonnet-5-5', input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 }]);
    expect(added).toContain('    - { upstream: bedrock, model: claude-sonnet-5-5, input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 }\n\nmodels:');
    expect(writePricing(FILE, [{ ...rows[0] }, { ...rows[1], input: 1.2 }])).toContain('cache_write: 2.20 }\n\nmodels:');
    const none = writePricing(FILE, []);
    expect(none).not.toContain('pricing:');
    expect(none).toContain('# Spend meter rates');
    expect(readEditable(none).pricing).toEqual([]);
  });
  it('writeAutoInclude edits the one line and keeps its comment; absent means on', () => {
    expect(writeAutoInclude(FILE, false)).toBe(FILE);
    expect(writeAutoInclude(FILE, true)).toBe(FILE.replace('auto_include_builtin_models: false', 'auto_include_builtin_models: true'));
    expect(writeAutoInclude('models: []\n', true)).toBe('models: []\n');
    expect(writeAutoInclude('models: []\n', false)).toBe('auto_include_builtin_models: false\n\nmodels: []\n');
  });
  it('carries every touched block into the template, including a removed one', () => {
    const after = writeAutoInclude(writePricing(FILE, []), true);
    const c = carryBlocks(FILE, FILE, after, ['models', 'pricing', 'auto_include_builtin_models']);
    expect(c.ok && c.text).toBe(after);
  });
});
