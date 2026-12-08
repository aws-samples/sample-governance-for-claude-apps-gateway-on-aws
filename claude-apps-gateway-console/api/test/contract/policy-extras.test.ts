// Gateway 2.1.296 / 2.1.309 policy-level keys through the console's read → edit → write path: `serve_to_desktop` and
// the `code` spelling of the Claude Code block must survive every round trip, because dropping either changes what
// clients receive (2.1.309 answers Claude Desktop sessions 404 from /managed/settings without one of them).
import { afterEach, describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readEditable, writePolicies } from '../../src/core/gatewayYaml.js';
import { normalize } from '../../src/core/config.js';
import { diffPolicies, flatten, matchKey, policyBlock, rebase, unflatten, type RawPolicy } from '../../src/shared/policyEdit.js';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { __setGatewayCheckForTests } from '../../src/core/gatewayCheck.js';
import { installHarness } from '../harness/setup.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';

const FILE = `# head comment
managed:
  policies:
    # name: Testers
    - match: { groups: [ gw-test ] }
      desktop:
        banner: { enabled: true, text: "Testers" }
      cli:
        permissions:
          deny: [ WebSearch ]
    # Catch-all base
    - match: {}
      serve_to_desktop: true
      cli:
        availableModels: [ claude-opus-5-5, claude-haiku-4-5 ]   # first = default
        enforceAvailableModels: true
      desktop:
        chatTabEnabled: true
admin:
  blocked_message: "x"
`;
const parse = (t: string) => (yaml.load(t) as { managed: { policies: Array<Record<string, unknown>> } }).managed.policies;
const ids = (ps: RawPolicy[]) => ps.map(matchKey);

describe('policy-level extras (serve_to_desktop)', () => {
  it('reads serve_to_desktop into extra, only on the policy that sets it', () => {
    const { policies } = readEditable(FILE);
    expect(policies[1].extra).toEqual({ serve_to_desktop: true });
    expect(policies[0].extra).toBeUndefined();
  });
  it('writes an unchanged list back byte for byte', () => {
    const { policies } = readEditable(FILE);
    expect(writePolicies(FILE, policies, ids(policies))).toBe(FILE);
  });
  it('keeps serve_to_desktop when another key of the same policy changes', () => {
    const { policies } = readEditable(FILE);
    const next = structuredClone(policies);
    next[1].cli = { ...next[1].cli, availableModels: ['claude-opus-5-5'] };
    const out = writePolicies(FILE, next, ids(policies));
    expect(parse(out)[1].serve_to_desktop).toBe(true);
    expect(parse(out)[1].cli).toMatchObject({ availableModels: ['claude-opus-5-5'] });
    expect(out).toContain('# first = default'); // the edited block keeps its comments
  });
  it('keeps serve_to_desktop when another policy changes', () => {
    const { policies } = readEditable(FILE);
    const next = structuredClone(policies);
    next[0].desktop = { banner: { enabled: true, text: 'Changed' } };
    expect(parse(writePolicies(FILE, next, ids(policies)))[1].serve_to_desktop).toBe(true);
  });
  it('removes serve_to_desktop when the edited policy no longer has it, and adds it when it gains it', () => {
    const { policies } = readEditable(FILE);
    const off = structuredClone(policies); delete off[1].extra;
    expect(parse(writePolicies(FILE, off, ids(policies)))[1]).not.toHaveProperty('serve_to_desktop');
    const on = structuredClone(policies); on[0].extra = { serve_to_desktop: false };
    expect(parse(writePolicies(FILE, on, ids(policies)))[0].serve_to_desktop).toBe(false);
  });
  it('writes a new policy with serve_to_desktop right after match', () => {
    const { policies } = readEditable(FILE);
    const added: RawPolicy = { name: 'New', match: { groups: ['eng'] }, extra: { serve_to_desktop: true }, cli: { availableModels: ['claude-haiku-4-5'] } };
    const out = writePolicies(FILE, [added, ...policies], ['new:1', ...ids(policies)]);
    expect(Object.keys(parse(out)[0])).toEqual(['match', 'serve_to_desktop', 'cli']);
  });
  it('normalize() inherits serve_to_desktop from the base (gateway: own ?? base)', () => {
    const cfg = normalize(FILE, 'file');
    expect(cfg.policies.map((p) => p.serveToDesktop)).toEqual([true, true]);
    const own = normalize(FILE.replace('    - match: { groups: [ gw-test ] }\n', '    - match: { groups: [ gw-test ] }\n      serve_to_desktop: false\n'), 'file');
    expect(own.policies.map((p) => p.serveToDesktop)).toEqual([false, true]);
    const none = normalize(FILE.replace('      serve_to_desktop: true\n', ''), 'file');
    expect(none.policies.map((p) => p.serveToDesktop)).toEqual([undefined, undefined]);
  });
});

describe('the `code` spelling of the Claude Code block (gateway 2.1.296+)', () => {
  const CODE = FILE.replace(/\n      cli:\n/g, '\n      code:\n').replace('      serve_to_desktop: true\n', '');
  it('reads code: like cli:', () => {
    const { policies } = readEditable(CODE);
    expect(policies[1].cli).toMatchObject({ enforceAvailableModels: true });
    expect(normalize(CODE, 'file').policies[1].effective.cli).toMatchObject({ enforceAvailableModels: true });
    expect(normalize(CODE, 'file').policies.every((p) => p.underCode)).toBe(true);
  });
  it('writes edits back under code:, never adding cli:', () => {
    const { policies } = readEditable(CODE);
    const next = structuredClone(policies);
    next[1].cli = { ...next[1].cli, availableModels: ['claude-opus-5-5'] };
    const out = parse(writePolicies(CODE, next, ids(policies)));
    expect(out[1]).toHaveProperty('code');
    expect(out.some((p) => 'cli' in p || 'settings' in p)).toBe(false);
  });
  it('gives a new policy the spelling the file uses', () => {
    const { policies } = readEditable(CODE);
    const added: RawPolicy = { name: 'New', match: { groups: ['eng'] }, cli: { availableModels: ['claude-haiku-4-5'] } };
    const out = parse(writePolicies(CODE, [added, ...policies], ['new:1', ...ids(policies)]));
    expect(out[0]).toHaveProperty('code');
    expect(out[0]).not.toHaveProperty('cli');
  });
  it('keeps cli: in a cli file (no silent switch)', () => {
    const { policies } = readEditable(FILE);
    const added: RawPolicy = { name: 'New', match: { groups: ['eng'] }, cli: { availableModels: ['claude-haiku-4-5'] } };
    const out = parse(writePolicies(FILE, [added, ...policies], ['new:1', ...ids(policies)]));
    expect(out[0]).toHaveProperty('cli');
    expect(out.some((p) => 'code' in p)).toBe(false);
  });
});

// Review lists, the publish log and rebase all work on flatten(): a key it leaves out is invisible in review and
// dropped when a draft is rebased onto someone else's publish.
describe('serve_to_desktop through review and rebase', () => {
  const { policies } = readEditable(FILE);
  const [testers, base] = policies;
  const on = (p: RawPolicy, v: boolean): RawPolicy => ({ ...p, extra: { serve_to_desktop: v } });
  const off = (p: RawPolicy): RawPolicy => { const q = structuredClone(p); delete q.extra; return q; };
  it('flatten names it extra.serve_to_desktop and unflatten restores it in readEditable\'s key order', () => {
    expect(flatten(base)['extra.serve_to_desktop']).toBe(true);
    expect(unflatten(flatten(base))).toEqual(base);
    expect(Object.keys(unflatten(flatten(base)))).toEqual(Object.keys(base));
    expect(unflatten(flatten(testers))).toEqual(testers);
  });
  it('diffPolicies reports setting, changing and removing it', () => {
    const k = (b: RawPolicy[], a: RawPolicy[]) => diffPolicies(b, a).map((c) => `${c.kind}:${c.key}:${String(c.after ?? c.before)}`);
    expect(k([testers, off(base)], [testers, base])).toEqual(['set:extra.serve_to_desktop:true']);
    expect(k([testers, base], [testers, on(base, false)])).toEqual(['changed:extra.serve_to_desktop:false']);
    expect(k([testers, base], [testers, off(base)])).toEqual(['unset:extra.serve_to_desktop:true']);
    expect(k([testers, base], [on(testers, false), base])).toEqual(['set:extra.serve_to_desktop:false']);
  });
  it('rebase keeps my serve_to_desktop over their other change, and asks when both set it', () => {
    const start = [testers, off(base)], ids = start.map(matchKey);
    const theirs = [{ ...testers, desktop: { banner: { enabled: true, text: 'Theirs' } } }, off(base)];
    const r = rebase(start, [testers, base], theirs, ids);
    expect(r.conflicts).toEqual([]);
    expect(r.result[1].extra).toEqual({ serve_to_desktop: true });
    expect(r.result[0].desktop).toEqual({ banner: { enabled: true, text: 'Theirs' } });
    const both = rebase(start, [testers, base], [testers, on(off(base), false)], ids);
    expect(both.conflicts.map((c) => c.key)).toEqual([`${matchKey(base)}|extra.serve_to_desktop`]);
    const mine = rebase(start, [testers, base], [testers, on(off(base), false)], ids, { [both.conflicts[0].key]: 'mine' });
    expect(mine.result[1].extra).toEqual({ serve_to_desktop: true });
    // and the rebased list writes back with it
    expect(parse(writePolicies(FILE.replace('      serve_to_desktop: true\n', ''), r.result, r.ids))[1].serve_to_desktop).toBe(true);
  });
});

describe('policyBlock (Export YAML, per-policy history)', () => {
  it('carries serve_to_desktop in the order the console writes it', () => {
    const cfg = normalize(FILE, 'file');
    expect(Object.keys(policyBlock(cfg.policies[1]))).toEqual(['match', 'serve_to_desktop', 'cli', 'desktop']);
    expect(policyBlock(cfg.policies[1]).serve_to_desktop).toBe(true);
    // the group inherits it; its own entry doesn't write it
    expect(policyBlock(cfg.policies[0])).not.toHaveProperty('serve_to_desktop');
  });
  it('keeps the code: spelling of a code file', () => {
    const CODE = FILE.replace(/\n      cli:\n/g, '\n      code:\n');
    const b = policyBlock(normalize(CODE, 'file').policies[1]);
    expect(b).toHaveProperty('code');
    expect(b).not.toHaveProperty('cli');
  });
});

// The draft flow on the version the next build installs (2.1.309) while 2.1.274 still runs: the base warning, the
// change list, the Desktop-sessions line in "What clients receive" and the published file.
describe('a serve_to_desktop draft, end to end (local edit mode)', () => {
  let dir = '';
  type B = Record<string, any>;
  const call = async (method: string, p: string, opts: { body?: unknown; session?: string; version?: number } = {}) => {
    const headers: Req['headers'] = {};
    if (opts.session !== undefined) headers['x-console-session'] = opts.session;
    if (opts.version !== undefined) headers['if-match'] = String(opts.version);
    return (await dispatch({ method, path: p, query: {}, headers, viewerIp: null, claims: TEST_CLAIMS, body: opts.body })) as { status: number; body: B };
  };
  afterEach(async () => { disableLocalEditsForTests(); __setGatewayCheckForTests(null); if (dir) await rm(dir, { recursive: true, force: true }); });
  it('warns, lists the change, shows Desktop sessions going from Not sent to Sent, and publishes the key', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'console-extras-'));
    const configFile = path.join(dir, 'gateway.yaml'), templateFile = path.join(dir, 'gateway.yaml.template');
    const text = await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8');
    await writeFile(configFile, text); await writeFile(templateFile, text);
    installHarness({ settings: { configFile, templateFile, localDir: path.join(dir, '.local'), gatewayVersion: '2.1.309' } });
    enableLocalEdits();
    __setGatewayCheckForTests({ target: async () => ({ image: 'acct.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-abc', env: {} }), runner: async () => ({ exited: false, logs: 'info managed settings: configured', ms: 5 }) });

    const created = await call('POST', '/drafts', { body: { kind: 'policies', title: 'Desktop sessions' }, session: 's' });
    const d = created.body.draft;
    const warn = (b: B) => b.lints.filter((l: B) => l.key === 'extra.serve_to_desktop').map((l: B) => l.severity);
    expect(warn(created.body)).toEqual(['warning']);

    const base = d.policies.at(-1);
    const put = await call('PUT', `/drafts/${d.id}`, { body: { policies: [...d.policies.slice(0, -1), { ...base, extra: { serve_to_desktop: true } }], ids: d.ids }, session: 's', version: 1 });
    expect(put.status).toBe(200);
    expect(warn(put.body)).toEqual([]);
    expect(put.body.changes).toEqual([expect.objectContaining({ kind: 'set', key: 'extra.serve_to_desktop', after: true })]);

    const diff = (await call('GET', `/drafts/${d.id}/diff`)).body;
    expect(diff.clients).toEqual([expect.objectContaining({ status: 'changed', desktopSessions: { gatewayVersion: '2.1.309', before: false, after: true } })]);
    expect(diff.clients[0].desktop.added + diff.clients[0].desktop.removed + diff.clients[0].code.added + diff.clients[0].code.removed).toBe(0);
    expect(diff.yaml.lines.filter((l: B) => l.t !== ' ').map((l: B) => l.l)).toEqual(['      serve_to_desktop: true']);

    expect((await call('POST', `/drafts/${d.id}/check`, { session: 's' })).body.result.status).toBe('passed');
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: 2 })).status).toBe(200);
    const after = await readFile(configFile, 'utf8');
    expect(after.replace('    - match: {}\n      serve_to_desktop: true\n', '    - match: {}\n')).toBe(text);
    expect(normalize(after, 'file').policies.every((p) => p.serveToDesktop === true)).toBe(true);
    expect(await readFile(templateFile, 'utf8')).toContain('      serve_to_desktop: true\n');
  });
});
