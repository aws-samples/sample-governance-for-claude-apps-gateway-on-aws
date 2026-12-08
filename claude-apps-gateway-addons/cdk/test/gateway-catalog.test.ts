import { gatewayCatalog, targetKind } from '../lib/gateway-catalog';

// The live gateway's shape (2026-10-27): one Bedrock upstream, four catalog models, built-ins off.
const LIVE = `upstreams:
  - { provider: bedrock, name: bedrock, region: us-east-1, auth: {} }
auto_include_builtin_models: false
models:
  - { id: claude-opus-5-5, label: Claude Opus 5.5, upstream_model: { bedrock: us.anthropic.claude-opus-5-5 } }
  - { id: claude-opus-5, label: Claude Opus 5, upstream_model: { bedrock: us.anthropic.claude-opus-5 } }
  - { id: claude-fable-5, label: Claude Fable 5, upstream_model: { bedrock: us.anthropic.claude-fable-5 } }
  - { id: claude-haiku-4-5, label: Claude Haiku 4.5, upstream_model: { bedrock: us.anthropic.claude-haiku-4-5-20251001-v1:0 } }
`;

describe('gatewayCatalog', () => {
  test('reads every (model, Bedrock upstream) target of the live config', () => {
    const c = gatewayCatalog(LIVE);
    expect(c.bedrock.map((t) => [t.model, t.region, t.target])).toEqual([
      ['claude-opus-5-5', 'us-east-1', 'us.anthropic.claude-opus-5-5'],
      ['claude-opus-5', 'us-east-1', 'us.anthropic.claude-opus-5'],
      ['claude-fable-5', 'us-east-1', 'us.anthropic.claude-fable-5'],
      ['claude-haiku-4-5', 'us-east-1', 'us.anthropic.claude-haiku-4-5-20251001-v1:0'],
    ]);
    expect(c).toMatchObject({ autoIncludeBuiltins: false, unmapped: [], notBedrock: [] });
  });
  test('built-in models count as served unless auto_include_builtin_models is false', () => {
    expect(gatewayCatalog(LIVE.replace('auto_include_builtin_models: false\n', '')).autoIncludeBuiltins).toBe(true);
    expect(gatewayCatalog(LIVE.replace(': false', ': true')).autoIncludeBuiltins).toBe(true);
  });
  test('a model without upstream_model is unmapped (the Bedrock model isn\'t known), one on another provider is not-bedrock', () => {
    const c = gatewayCatalog(`upstreams:
  - { provider: bedrock, name: east, region: us-east-1 }
  - { provider: anthropic, name: api }
  - { provider: bedrock, name: west, region: us-west-2 }
auto_include_builtin_models: false
models:
  - { id: a }
  - { id: b, upstream_model: { api: claude-x } }
  - { id: c, upstream_model: { api: claude-y, west: us.anthropic.claude-y, east: anthropic.claude-y-v1:0 } }
`);
    expect(c.unmapped).toEqual(['a']);
    expect(c.notBedrock).toEqual(['b']);
    expect(c.bedrock.map((t) => [t.upstream, t.region, t.target])).toEqual([['west', 'us-west-2', 'us.anthropic.claude-y'], ['east', 'us-east-1', 'anthropic.claude-y-v1:0']]);
  });
  test('an unnamed upstream is keyed by its provider', () => {
    const c = gatewayCatalog('upstreams:\n  - { provider: bedrock, region: eu-west-1 }\nauto_include_builtin_models: false\nmodels:\n  - { id: m, upstream_model: { bedrock: eu.anthropic.claude-m } }\n');
    expect(c.bedrock).toEqual([{ model: 'm', upstream: 'bedrock', region: 'eu-west-1', target: 'eu.anthropic.claude-m' }]);
  });
  test('refuses text that isn\'t a gateway config', () => {
    expect(() => gatewayCatalog('just a string')).toThrow(/no top-level mapping/);
    expect(() => gatewayCatalog('listen: {}\n')).toThrow(/no models: list/);
  });
});

describe('targetKind', () => {
  test('foundation models are used as is; profiles are resolved; anything else isn\'t Claude', () => {
    expect(targetKind('anthropic.claude-haiku-4-5-20251001-v1:0')).toEqual({ kind: 'foundation', model: 'anthropic.claude-haiku-4-5-20251001-v1:0' });
    expect(targetKind('arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-5')).toEqual({ kind: 'foundation', model: 'anthropic.claude-opus-5' });
    for (const p of ['us.anthropic.claude-opus-5-5', 'global.anthropic.claude-opus-4-6-v1', 'us-gov.anthropic.claude-x', 'apac.anthropic.claude-y',
      'arn:aws:bedrock:us-east-1:111111111111:inference-profile/us.anthropic.claude-opus-5', 'arn:aws:bedrock:us-east-1:111111111111:application-inference-profile/abc123def456']) {
      expect(targetKind(p)).toEqual({ kind: 'profile' });
    }
    expect(targetKind('meta.llama3-70b-instruct-v1:0')).toEqual({ kind: 'other' });
    expect(targetKind('arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-pro-v1:0')).toEqual({ kind: 'other' });
  });
});
