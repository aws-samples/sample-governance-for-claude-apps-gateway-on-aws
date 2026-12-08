// What the console predicts per gateway version, checked against behaviour observed by booting the real 2.1.274 and
// 2.1.309 binaries on the live config (2026-10-25, packaging/verify/out/upg: client_probe.py with Desktop's Cowork
// user agent, mkconfig.py variants). Each case names the observation it encodes.
import { describe, expect, it } from 'vitest';
import { normalize } from '../../src/core/config.js';
import { desktopPreview, desktopSessions, modelRulesExact, policyAllowsModel } from '../../src/core/derive.js';
import { __setGatewayCheckForTests, gatewayVersions } from '../../src/core/gatewayCheck.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { installHarness } from '../harness/setup.js';
import { lintPolicies, type LintContext, type RawPolicy } from '../../src/shared/policyEdit.js';

// The live shape: models: catalog order opus-5-5, opus-5, fable-5, haiku-4-5; a group policy above the base.
const YAML = (extraBase = '', extraGroup = '', available = '[ claude-opus-5-5, claude-opus-5, claude-fable-5, claude-haiku-4-5 ]') => `listen:
  public_url: https://gw.example.com
upstreams:
  - { provider: bedrock, name: bedrock, region: us-east-1, auth: {} }
telemetry:
  forward_to: []
auto_include_builtin_models: false
managed:
  policies:
    - match: { groups: [ gw-test ] }${extraGroup}
      desktop:
        banner: { enabled: true, text: "Testers" }
    - match: {}${extraBase}
      cli:
        availableModels: ${available}
        enforceAvailableModels: true
      desktop:
        chatTabEnabled: true
models:
  - { id: claude-opus-5-5, label: Claude Opus 5.5, upstream_model: { bedrock: us.anthropic.claude-opus-5-5 } }
  - { id: claude-opus-5, label: Claude Opus 5, upstream_model: { bedrock: us.anthropic.claude-opus-5 } }
  - { id: claude-fable-5, label: Claude Fable 5, upstream_model: { bedrock: us.anthropic.claude-fable-5 } }
  - { id: claude-haiku-4-5, label: Claude Haiku 4.5, upstream_model: { bedrock: us.anthropic.claude-haiku-4-5-20251001-v1:0 } }
`;
const names = (d: Record<string, unknown> | null) => (d?.inferenceModels as Array<{ name: string }>).map((m) => m.name);

describe('Claude Desktop sessions at /managed/settings', () => {
  it('2.1.274 serves every signed-in client (observed: 8/8 client × user pairs got the policy)', () => {
    const cfg = normalize(YAML(), 'file');
    for (const p of cfg.policies) expect(desktopSessions(p, '2.1.274')).toMatchObject({ served: true, reason: 'all_clients' });
  });
  it('2.1.309 withholds a cli policy from Desktop sessions (observed: Cowork and desktop-3p got 404 for both users)', () => {
    const cfg = normalize(YAML(), 'file');
    for (const p of cfg.policies) expect(desktopSessions(p, '2.1.309')).toMatchObject({ served: false, reason: 'withheld' });
  });
  it('serve_to_desktop on the base serves every policy (observed: byte-identical settings to 2.1.274, group inherits)', () => {
    const cfg = normalize(YAML('\n      serve_to_desktop: true'), 'file');
    for (const p of cfg.policies) expect(desktopSessions(p, '2.1.309')).toMatchObject({ served: true, reason: 'serve_to_desktop' });
  });
  it('a group policy can opt out of the base value', () => {
    const cfg = normalize(YAML('\n      serve_to_desktop: true', '\n      serve_to_desktop: false'), 'file');
    expect(desktopSessions(cfg.policies[0], '2.1.309')).toMatchObject({ served: false, reason: 'opted_out' });
    expect(desktopSessions(cfg.policies[1], '2.1.309').served).toBe(true);
  });
  it('a code: file serves the policies that have settings', () => {
    const cfg = normalize(YAML().replace(/\n      cli:\n/, '\n      code:\n'), 'file');
    expect(desktopSessions(cfg.policies[1], '2.1.309')).toMatchObject({ served: true, reason: 'code_block' });
  });
  it('an unknown version predicts the old behaviour rather than a 404', () => {
    expect(desktopSessions(normalize(YAML(), 'file').policies[1], null).served).toBe(true);
  });
});

describe('Desktop bootstrap inferenceModels', () => {
  it('2.1.309 marks 1M-capable models (observed: opus-5-5, opus-5, fable-5 supports1m; haiku-4-5 not)', () => {
    const cfg = normalize(YAML(), 'file');
    const m = desktopPreview(cfg, cfg.policies[1], '2.1.309')!.inferenceModels as Array<Record<string, unknown>>;
    expect(m).toEqual([
      { name: 'claude-opus-5-5', labelOverride: 'Claude Opus 5.5', supports1m: true },
      { name: 'claude-opus-5', labelOverride: 'Claude Opus 5', supports1m: true },
      { name: 'claude-fable-5', labelOverride: 'Claude Fable 5', supports1m: true },
      { name: 'claude-haiku-4-5', labelOverride: 'Claude Haiku 4.5' },
    ]);
  });
  it('2.1.274 sends no supports1m (observed)', () => {
    const cfg = normalize(YAML(), 'file');
    const m = desktopPreview(cfg, cfg.policies[1], '2.1.274')!.inferenceModels as Array<Record<string, unknown>>;
    expect(m.some((x) => 'supports1m' in x)).toBe(false);
  });
  it('CLAUDE_CODE_DISABLE_1M_CONTEXT in the policy env turns the marks off', () => {
    const cfg = normalize(YAML().replace('        enforceAvailableModels: true\n', '        enforceAvailableModels: true\n        env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" }\n'), 'file');
    const m = desktopPreview(cfg, cfg.policies[1], '2.1.309')!.inferenceModels as Array<Record<string, unknown>>;
    expect(m.some((x) => 'supports1m' in x)).toBe(false);
  });
  it('follows the models: catalog order, not availableModels order (observed with haiku, fable, opus-5-5)', () => {
    const cfg = normalize(YAML('', '', '[ claude-haiku-4-5, claude-fable-5, claude-opus-5-5 ]'), 'file');
    expect(names(desktopPreview(cfg, cfg.policies[1], '2.1.309'))).toEqual(['claude-opus-5-5', 'claude-fable-5', 'claude-haiku-4-5']);
    // and the console names Desktop's default from that order, Claude Code's from availableModels
    expect(cfg.models.find((m) => m.id === 'claude-opus-5-5')!.isDesktopDefaultFor).toEqual([0, 1]);
    expect(cfg.models.find((m) => m.id === 'claude-haiku-4-5')!.isDefaultFor).toEqual([0, 1]);
  });
  it('deniedModels removes a model from 2.1.299 (exact ids)', () => {
    const cfg = normalize(YAML().replace('        enforceAvailableModels: true\n', '        enforceAvailableModels: true\n        deniedModels: [ claude-opus-5 ]\n'), 'file');
    expect(names(desktopPreview(cfg, cfg.policies[1], '2.1.309'))).not.toContain('claude-opus-5');
    expect(names(desktopPreview(cfg, cfg.policies[1], '2.1.274'))).toContain('claude-opus-5');
    expect(policyAllowsModel({ deniedModels: ['claude-opus-5'] }, 'claude-opus-5', '2.1.309')).toBe(false);
  });
  it('flags the list as approximate when rules use aliases or a match mode the console does not evaluate', () => {
    const cfg = normalize(YAML(), 'file');
    expect(modelRulesExact(cfg, cfg.policies[1].effective.cli)).toBe(true);
    expect(modelRulesExact(cfg, { availableModels: ['opus'] })).toBe(false);
    expect(modelRulesExact(cfg, { availableModels: ['claude-opus-5-5'], availableModelsMatch: 'exact' })).toBe(false);
  });
});

describe('lint against the version a draft ships on', () => {
  const ctx = (v: string): LintContext => ({ modelIds: ['claude-opus-5-5', 'claude-haiku-4-5'], gatewayVersion: v, tracesDestination: false, upstreamNames: ['bedrock'], bedrockUpstream: true });
  const base = (extra?: Record<string, unknown>, cli: Record<string, unknown> = {}): RawPolicy => ({ match: {}, cli: { availableModels: ['claude-opus-5-5'], ...cli }, desktop: { chatTabEnabled: true }, ...(extra ? { extra } : {}) });
  const keyed = (ls: ReturnType<typeof lintPolicies>, key: string) => ls.filter((l) => l.key === key);
  // Lint keys are the editor's control keys (extra.<k> for a policy-level key), so each lint shows on its control.
  const STD = 'extra.serve_to_desktop';
  it('serve_to_desktop is an error below 2.1.309 (observed: 2.1.274 refuses to boot on it)', () => {
    expect(keyed(lintPolicies([base({ serve_to_desktop: true })], ctx('2.1.274')), STD).map((l) => l.severity)).toEqual(['error']);
    expect(keyed(lintPolicies([base({ serve_to_desktop: true })], ctx('2.1.309')), STD)).toEqual([]);
  });
  it('warns on 2.1.309 when the base reaches Desktop but its Claude Code settings would not', () => {
    const w = keyed(lintPolicies([base()], ctx('2.1.309')), STD);
    expect(w.map((l) => l.severity)).toEqual(['warning']);
    expect(keyed(lintPolicies([base()], ctx('2.1.274')), STD)).toEqual([]);
    expect(keyed(lintPolicies([base()], { ...ctx('2.1.309'), underCode: true }), STD)).toEqual([]);
    // Turning it on (or explicitly off) answers the warning.
    expect(keyed(lintPolicies([base({ serve_to_desktop: true })], ctx('2.1.309')), STD)).toEqual([]);
    expect(keyed(lintPolicies([base({ serve_to_desktop: false })], ctx('2.1.309')), STD)).toEqual([]);
  });
  it('deniedModels and availableModelsMatch are errors below 2.1.299 (observed: 2.1.274 "unknown settings key")', () => {
    const p = base(undefined, { deniedModels: ['claude-opus-5'], availableModelsMatch: 'exact' });
    expect(lintPolicies([p], ctx('2.1.274')).filter((l) => l.severity === 'error').map((l) => l.key).sort()).toEqual(['cli.availableModelsMatch', 'cli.deniedModels']);
    expect(lintPolicies([p], ctx('2.1.309')).filter((l) => l.severity === 'error' && l.key?.startsWith('cli.')).map((l) => l.key)).toEqual([]);
  });
  it('rejects bad values for the new keys', () => {
    const bad = base({ serve_to_desktop: 'yes' }, { availableModelsMatch: 'fuzzy', deniedModels: [''] });
    expect(lintPolicies([bad], ctx('2.1.309')).filter((l) => l.severity === 'error').map((l) => l.key).sort()).toEqual(['cli.availableModelsMatch', 'cli.deniedModels', STD]);
  });
  it('the Desktop version gates still key on desktop.* only', () => {
    const p: RawPolicy = { ...base(), desktop: { chatTabEnabled: true, disableBypassPermissionsMode: true } };
    expect(lintPolicies([p], ctx('2.1.274')).filter((l) => l.severity === 'error').map((l) => l.key)).toEqual(['desktop.disableBypassPermissionsMode']);
    // A non-desktop gate must never be read as a Desktop key: slicing the 8 characters of 'desktop.' off
    // 'extra.serve_to_desktop' gives 'rve_to_desktop', off 'cli.deniedModels' 'edModels', off
    // 'cli.availableModelsMatch' 'lableModelsMatch'.
    expect([STD, 'cli.deniedModels', 'cli.availableModelsMatch'].map((k) => k.slice('desktop.'.length))).toEqual(['rve_to_desktop', 'edModels', 'lableModelsMatch']);
    const odd: RawPolicy = { ...base(), desktop: { chatTabEnabled: true, rve_to_desktop: true, edModels: 1, lableModelsMatch: 1 } };
    expect(lintPolicies([odd], ctx('2.1.274')).filter((l) => l.severity === 'error').map((l) => l.key)).toEqual([]);
  });
});

describe('versions and native fixes', () => {
  const runningOn = (tag: string) => __setGatewayCheckForTests({ target: async () => ({ image: `acct.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:${tag}`, env: {} }) });
  const done = () => { __setGatewayCheckForTests(null); __clearCacheForTests(); };
  it('running = the ECS image tag; build = the GATEWAY_VERSION pin (they differ during an upgrade)', async () => {
    installHarness({ settings: { gatewayVersion: '2.1.309' } });
    __clearCacheForTests(); runningOn('2.1.274-3c63bbc1a24d');
    try { expect(await gatewayVersions()).toEqual({ running: '2.1.274', build: '2.1.309' }); } finally { done(); }
  });
  it('each falls back to the other when one is unknown', async () => {
    installHarness({ settings: { gatewayVersion: undefined } });
    __clearCacheForTests(); runningOn('2.1.309-abcdef012345');
    try { expect(await gatewayVersions()).toEqual({ running: '2.1.309', build: '2.1.309' }); } finally { done(); }
  });
});
