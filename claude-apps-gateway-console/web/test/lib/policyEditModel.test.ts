import { describe, expect, test } from 'vitest';
import { MIN_GATEWAY, lintPolicies, type LintContext, type RawPolicy } from '@shared/policyEdit';
import { costTagOf, getValue, inputFor, setValue, withCostTag, controlForKey } from '@/components/policy/edit/model';
import { parsePolicyYaml } from '@/components/policy/edit/start';
import { suggestId } from '@/components/models/CatalogEditor';
import { CONTROLS, configPath } from '@/components/policy/controls';

const p: RawPolicy = { match: {}, cli: { permissions: { deny: ['Bash'] }, env: { FOO: '1', OTEL_RESOURCE_ATTRIBUTES: 'team.id=a,dept=x' } }, desktop: { chatTabEnabled: true } };

describe('policy editor model', () => {
  test('getValue reads nested keys; Environment excludes telemetry variables', () => {
    expect(getValue(p, 'cli.permissions.deny')).toEqual(['Bash']);
    expect(getValue(p, 'cli.env')).toEqual({ FOO: '1' });
    expect(getValue(p, 'cli.env.OTEL_RESOURCE_ATTRIBUTES')).toBe('team.id=a,dept=x');
    expect(getValue(p, 'desktop.banner')).toBeUndefined();
  });
  test('setValue writes, removes and prunes empty containers without mutating the input', () => {
    const a = setValue(p, 'cli.permissions.deny', undefined);
    expect(a.cli?.permissions).toBeUndefined();
    expect(p.cli?.permissions).toEqual({ deny: ['Bash'] });
    const b = setValue(p, 'cli.sandbox.network.allowedDomains', ['example.com']);
    expect(b.cli?.sandbox).toEqual({ network: { allowedDomains: ['example.com'] } });
    expect(setValue(b, 'cli.sandbox.network.allowedDomains', undefined).cli?.sandbox).toBeUndefined();
    // Environment edits keep the telemetry variables that have their own controls.
    expect(setValue(p, 'cli.env', { BAR: '2' }).cli?.env).toEqual({ OTEL_RESOURCE_ATTRIBUTES: 'team.id=a,dept=x', BAR: '2' });
    // Removing the last desktop key keeps desktop: {} (still opted in); a policy without desktop stays without.
    expect(setValue(p, 'desktop.chatTabEnabled', undefined).desktop).toEqual({});
    expect(setValue({ match: {} }, 'desktop.chatTabEnabled', undefined).desktop).toBeUndefined();
  });
  test('cost tag edits team.id only', () => {
    expect(costTagOf('dept=x,team.id=ops')).toBe('ops');
    expect(withCostTag('team.id=a,dept=x', 'b')).toBe('team.id=b,dept=x');
    expect(withCostTag('team.id=a', '')).toBeUndefined();
  });
  test('every control has an input and change keys map back to their control', () => {
    for (const c of CONTROLS) expect(inputFor(c).kind).toBeTruthy();
    expect(controlForKey('cli.env.MY_VAR')?.key).toBe('cli.env');
    expect(controlForKey('cli.env.OTEL_RESOURCE_ATTRIBUTES')?.key).toBe('cli.env.OTEL_RESOURCE_ATTRIBUTES');
    expect(controlForKey('desktop.banner')?.key).toBe('desktop.banner');
  });
  test('parsePolicyYaml accepts the Export YAML shape and rejects others', () => {
    expect(parsePolicyYaml('match: { groups: [eng] }\ncli:\n  availableModels: [m]\n')).toEqual({ match: { groups: ['eng'] }, cli: { availableModels: ['m'] } });
    expect(() => parsePolicyYaml('cli: {}')).toThrow(/match/);
    expect(() => parsePolicyYaml('match: {}\nfoo: 1')).toThrow(/Unknown top-level keys: foo/);
  });
  test('serve_to_desktop (gateway 2.1.309): lints land on its control, and the read and edit gates agree', () => {
    expect(controlForKey('extra.serve_to_desktop')?.key).toBe('extra.serve_to_desktop');
    // The base warning on the version the draft ships on shows on the control (and counts in its section).
    const ctx: LintContext = { modelIds: [], gatewayVersion: '2.1.309', tracesDestination: false };
    const w = lintPolicies([{ match: {}, desktop: { chatTabEnabled: true } }], ctx).filter((l) => /^Cowork in Claude Desktop won't get/.test(l.message));
    expect(w.map((l) => controlForKey(l.key)?.key)).toEqual(['extra.serve_to_desktop']);
    // Every control the editor locks below a version is gated by the API at the same version, under the same key.
    for (const c of CONTROLS.filter((x) => x.minGateway)) expect([c.key, MIN_GATEWAY[c.key]]).toEqual([c.key, c.minGateway]);
    expect(configPath('extra.serve_to_desktop')).toBe('serve_to_desktop');
    expect(configPath('cli.permissions.deny')).toBe('cli.permissions.deny');
  });
  test('setValue / getValue handle the policy-level key and drop extra when it empties', () => {
    const on = setValue({ match: {} }, 'extra.serve_to_desktop', true);
    expect(on.extra).toEqual({ serve_to_desktop: true });
    expect(getValue(on, 'extra.serve_to_desktop')).toBe(true);
    expect(setValue(on, 'extra.serve_to_desktop', undefined)).not.toHaveProperty('extra');
  });
  test('parsePolicyYaml takes what Export YAML writes on 2.1.309: serve_to_desktop and the code: spelling', () => {
    expect(parsePolicyYaml('match: {}\nserve_to_desktop: true\ncode:\n  availableModels: [m]\n')).toEqual({ match: {}, extra: { serve_to_desktop: true }, cli: { availableModels: ['m'] } });
    expect(() => parsePolicyYaml('match: {}\ncli: {}\ncode: {}\n')).toThrow(/both cli and code/);
    expect(() => parsePolicyYaml('match: {}\nserve_to_desktop: "yes"\n')).toThrow(/true or false/);
  });
  test('suggestId turns an inference profile into a gateway id', () => {
    expect(suggestId('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('claude-haiku-4-5');
    expect(suggestId('global.anthropic.claude-opus-5')).toBe('claude-opus-5');
  });
});
