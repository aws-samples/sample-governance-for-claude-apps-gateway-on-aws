// Lints, diffs and the three-way rebase shared by the editor and the publish checks.
import { describe, expect, it } from 'vitest';
import { diffPolicies, flatten, lintModels, lintPolicies, looksLikeSecret, matchKey, rebase, ruleProblem, unflatten, versionAtLeast, type LintContext, type RawPolicy } from '../../src/shared/policyEdit.js';

const ctx: LintContext = { modelIds: ['claude-opus-5-5', 'claude-haiku-4-5'], gatewayVersion: '2.1.274', tracesDestination: false };
const base: RawPolicy = { match: {}, cli: { availableModels: ['claude-opus-5-5', 'claude-haiku-4-5'] }, desktop: { chatTabEnabled: true } };
const eng: RawPolicy = { name: 'Engineering', match: { groups: ['eng'] }, cli: { availableModels: ['claude-opus-5-5'] } };
const keys = (ls: ReturnType<typeof lintPolicies>, sev?: 'error' | 'warning') => ls.filter((l) => !sev || l.severity === sev).map((l) => l.key);

describe('lintPolicies', () => {
  it('passes a clean base + group policy', () => {
    expect(lintPolicies([eng, base], ctx).filter((l) => l.severity === 'error')).toEqual([]);
  });
  it('requires the base to be last and unique', () => {
    expect(keys(lintPolicies([base, eng], ctx), 'error')).toContain('match');
    expect(lintPolicies([eng, base, { match: {} }], ctx).some((l) => /Only one policy/.test(l.message))).toBe(true);
  });
  it('warns on the base (at validate / publish) about bypass mode, WebSearch on Bedrock and secrets files; never errors', () => {
    const msgs = (ls: ReturnType<typeof lintPolicies>) => ls.filter((l) => l.policy === 1 && l.severity === 'warning').map((l) => l.message).join(' | ');
    const bedrock = { ...ctx, bedrockUpstream: true };
    const open = lintPolicies([eng, base], bedrock);
    expect(msgs(open)).toMatch(/Bypass mode isn't blocked/);
    expect(msgs(open)).toMatch(/WebSearch isn't denied/);
    expect(msgs(open)).toMatch(/Nothing denies reading \.env/);
    expect(open.filter((l) => l.policy === 1 && l.severity === 'error')).toEqual([]);
    // WebSearch only matters with a Bedrock upstream.
    expect(msgs(lintPolicies([eng, base], ctx))).not.toMatch(/WebSearch/);
    const guarded: RawPolicy = { ...base, cli: { ...base.cli, permissions: { disableBypassPermissionsMode: 'disable', deny: ['WebSearch', 'Read(**/.env)'] } } };
    expect(msgs(lintPolicies([eng, guarded], bedrock))).not.toMatch(/Bypass|WebSearch|\.env/);
    // Group policies inherit the base, so they aren't flagged.
    expect(lintPolicies([eng, base], bedrock).some((l) => l.policy === 0 && /Bypass|WebSearch|\.env/.test(l.message))).toBe(false);
  });
  it('warns when there is no base', () => {
    expect(lintPolicies([eng], ctx).some((l) => l.policy === null && l.severity === 'warning')).toBe(true);
  });
  it('flags unnamed group policies, duplicate names and duplicate match rules', () => {
    const errs = lintPolicies([{ match: { groups: ['a'] } }, { name: 'X', match: { groups: ['b'] } }, { name: 'x', match: { groups: ['b'] } }, base], ctx);
    expect(errs.filter((l) => l.key === 'name').length).toBeGreaterThanOrEqual(2);
    expect(errs.some((l) => l.key === 'match' && l.policy === 2)).toBe(true);
  });
  it('rejects empty groups, bad domains, unknown models and empty model lists', () => {
    const l = lintPolicies([
      { name: 'A', match: { groups: [] } },
      { name: 'B', match: { email_domain: 'https://x-com.example' } },
      { name: 'C', match: { email_domain: 'ok.example.com' }, cli: { availableModels: ['nope'] } },
      { name: 'D', match: { groups: ['d'] }, cli: { availableModels: [] } },
      base,
    ], ctx);
    expect(l.find((x) => x.policy === 0)?.key).toBe('match.groups');
    expect(l.find((x) => x.policy === 1)?.key).toBe('match.email_domain');
    expect(l.find((x) => x.policy === 2)?.message).toMatch(/isn't in the model catalog/);
    expect(l.find((x) => x.policy === 3)?.message).toMatch(/at least one model/);
  });
  it('blocks gateway-version-gated keys on an older gateway', () => {
    const p: RawPolicy = { ...base, desktop: { chatTabEnabled: true, sshClientPath: '/usr/bin/ssh' } };
    expect(keys(lintPolicies([p], ctx), 'error')).toContain('desktop.sshClientPath');
    expect(keys(lintPolicies([p], { ...ctx, gatewayVersion: '2.1.289' }), 'error')).not.toContain('desktop.sshClientPath');
  });
  it('catches credentials in env and banner problems', () => {
    const p: RawPolicy = { match: {}, cli: { env: { GITHUB_TOKEN: 'ghp_abc', SAFE: '${SAFE}', 'bad-name': 'x' } }, desktop: { chatTabEnabled: true, banner: { enabled: false, text: 'hi', backgroundColor: 'red' } } };
    const l = lintPolicies([p], ctx);
    expect(l.filter((x) => x.key === 'cli.env').map((x) => x.message).join(' ')).toMatch(/GITHUB_TOKEN looks like a credential.*bad-name/s);
    expect(l.filter((x) => x.key === 'desktop.banner').length).toBe(2);
  });
  it('forbids bypass default mode while bypass is blocked on the base', () => {
    const b: RawPolicy = { match: {}, cli: { permissions: { disableBypassPermissionsMode: 'disable' } }, desktop: { chatTabEnabled: true } };
    const g: RawPolicy = { name: 'G', match: { groups: ['g'] }, cli: { permissions: { defaultMode: 'bypassPermissions' } } };
    expect(keys(lintPolicies([g, b], ctx), 'error')).toContain('cli.permissions.defaultMode');
  });
  it('warns when a group policy tries to relax a base tool restriction', () => {
    const b: RawPolicy = { match: {}, desktop: { chatTabEnabled: true, builtinToolPolicy: { Bash: 'ask' } } };
    const g: RawPolicy = { name: 'G', match: { groups: ['g'] }, desktop: { builtinToolPolicy: { Bash: 'allow' } } };
    expect(lintPolicies([g, b], ctx).some((l) => l.severity === 'warning' && /can't relax/.test(l.message))).toBe(true);
  });
});

describe('helpers', () => {
  it('ruleProblem', () => {
    expect(ruleProblem('Bash(npm run *)')).toBeNull();
    expect(ruleProblem('Read')).toBeNull();
    expect(ruleProblem('mcp__x__y(z)')?.severity).toBe('error');
    expect(ruleProblem('mcp__aws-web-search__web___WebSearch')).toBeNull();
    expect(ruleProblem('mcp__aws-web-search__web___WebSearch(q)')?.severity).toBe('error');
    expect(ruleProblem('Web-Fetch')?.severity).toBe('error');
    expect(ruleProblem('Write(/tmp)')?.severity).toBe('warning');
    expect(ruleProblem('Bash()')?.severity).toBe('error');
    expect(ruleProblem('not a rule')?.severity).toBe('error');
  });
  it('looksLikeSecret', () => {
    expect(looksLikeSecret('API_KEY', '${API_KEY}')).toBe(false);
    expect(looksLikeSecret('API_KEY', 'abc')).toBe(true);
    expect(looksLikeSecret('HOME', 'Bearer abcdefgh12345')).toBe(true);
    expect(looksLikeSecret('HOME', '/home/user')).toBe(false);
  });
  it('versionAtLeast', () => {
    expect(versionAtLeast('2.1.274', '2.1.281')).toBe(false);
    expect(versionAtLeast('2.1.281', '2.1.281')).toBe(true);
    expect(versionAtLeast('2.2.0', '2.1.281')).toBe(true);
    expect(versionAtLeast(null, '2.1.281')).toBeNull();
  });
  it('flatten/unflatten round-trips', () => {
    const p: RawPolicy = { name: 'N', match: { groups: ['a'] }, cli: { permissions: { deny: ['Bash'] }, env: { A: '1' }, availableModels: ['m'] }, desktop: { chatTabEnabled: false } };
    expect(unflatten(flatten(p))).toEqual(p);
  });
});

describe('lintModels', () => {
  it('flags unknown upstreams, duplicates and models still offered by a policy', () => {
    const l = lintModels([{ id: 'a', upstream_model: { nope: 'x' } }, { id: 'a', upstream_model: { bedrock: 'y' } }], { upstreamNames: ['bedrock'], policies: [base] });
    expect(l.map((x) => x.message).join('\n')).toMatch(/isn't a configured upstream[\s\S]*Two models[\s\S]*still offers "claude-opus-5-5"/);
  });
});

describe('diffPolicies', () => {
  it('reports set/unset/changed/added/removed/moved', () => {
    const before = [eng, base];
    const eng2: RawPolicy = { ...eng, cli: { enforceAvailableModels: true } };
    const ops: RawPolicy = { name: 'Ops', match: { groups: ['ops'] } };
    const ch = diffPolicies(before, [ops, eng2, base]);
    expect(ch.map((c) => `${c.kind}:${c.key ?? ''}`).sort()).toEqual(['added:', 'set:cli.enforceAvailableModels', 'unset:cli.availableModels'].sort());
    const moved = diffPolicies([eng, ops, base], [ops, eng, base]);
    expect(moved.map((c) => c.kind)).toEqual(['moved']);
    expect(diffPolicies(before, [base]).map((c) => c.kind)).toEqual(['removed']);
  });
});

describe('rebase', () => {
  const ids = (ps: RawPolicy[]) => ps.map(matchKey);
  it('applies non-overlapping changes from both sides', () => {
    const mine = [{ ...eng, cli: { ...eng.cli, enforceAvailableModels: true } }, base];
    const theirs = [eng, { ...base, desktop: { chatTabEnabled: false } }];
    const r = rebase([eng, base], mine, theirs, ids([eng, base]));
    expect(r.conflicts).toEqual([]);
    expect(r.result[0].cli?.enforceAvailableModels).toBe(true);
    expect(r.result[1].desktop?.chatTabEnabled).toBe(false);
  });
  it('reports a same-key conflict and honours resolutions, including union', () => {
    const b = [{ ...base, cli: { permissions: { deny: ['A'] } } }];
    const mine = [{ ...base, cli: { permissions: { deny: ['A', 'B'] } } }];
    const theirs = [{ ...base, cli: { permissions: { deny: ['A', 'C'] } } }];
    const r = rebase(b, mine, theirs, ids(b));
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0].union).toBe(true);
    const u = rebase(b, mine, theirs, ids(b), { [r.conflicts[0].key]: 'union' });
    expect((u.result[0].cli?.permissions as { deny: string[] }).deny).toEqual(['A', 'C', 'B']);
    const t = rebase(b, mine, theirs, ids(b), { [r.conflicts[0].key]: 'theirs' });
    expect((t.result[0].cli?.permissions as { deny: string[] }).deny).toEqual(['A', 'C']);
  });
  it('keeps my new policy above the base and drops policies I deleted', () => {
    const ops: RawPolicy = { name: 'Ops', match: { groups: ['ops'] } };
    const r = rebase([eng, base], [ops, base], [eng, base], [matchKey(ops), matchKey(base)]);
    expect(r.result.map((p) => p.name ?? 'base')).toEqual(['Ops', 'base']);
  });
});
