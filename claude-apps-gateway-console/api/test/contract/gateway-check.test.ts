// Gateway check: parsing real gateway 2.1.274 output (recorded 2026-10-06 by booting the running image), the
// cache-by-sha rule, and the publish gate (only a file the gateway has loaded may be published).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { __setGatewayCheckForTests, issuesFrom, parseOutcome, hasPolicies, versionOf, warningsFrom, type RunOutput } from '../../src/core/gatewayCheck.js';
import { installHarness } from '../harness/setup.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';
import { FIXED_NOW } from '../harness/settings.js';

const LOAD = '{"ts":"2026-10-06T18:50:00.206Z","evt":"config.load","path":"/tmp/c.yaml","sha256":"4f3e28334ab76b32"}';
const GOOD = `${LOAD}\n[gateway] 2026-10-06T18:49:59.935Z info allowed groups (unrestricted)\n[gateway] 2026-10-06T18:49:59.935Z info managed settings: configured\n`;
const BAD_DESKTOP = `${LOAD}\n[gateway] 2026-10-06T18:50:00.215Z info waiting for migration lock (another replica may be migrating; check pg_locks for key 6775156 if this persists)\nclaude gateway: managed.policies[0].desktop invalid:\n  notARealDesktopKey: unknown desktop key — fix the typo, or upgrade the gateway if this key was added in a newer Claude Desktop release\n`;
const BAD_CLI = `${LOAD}\nclaude gateway: managed.policies[1].cli invalid:\n  notARealCliKey: unknown settings key — fix the typo, upgrade the gateway if this key was added in a newer CLI, or set the gateway's matching env/build gate if the key is gated (e.g. CLAUDE_CODE_ENABLE_XAA for xaaIdp)\n`;
const BAD_TYPE = `${LOAD}\nclaude gateway: managed.policies[0].desktop invalid:\n  Managed config "modelDiscoveryEnabled" is not a valid boolean\n`;
const BAD_TOP = `claude gateway: [\n  {\n    "code": "unrecognized_keys",\n    "keys": [\n      "notARealTopKey"\n    ],\n    "path": [],\n    "message": "Unrecognized key(s) in object: 'notARealTopKey'"\n  }\n]\n`;
const NO_DB = `${LOAD}\n[gateway] warn could not connect to Postgres at boot, attempt 1 of 3\nclaude gateway: could not connect to Postgres: Failed to connect. Check store.postgres_url in /tmp/c.yaml\n`;
// Gateway 2.1.309 on the live config plus desktop.notARealSetting on the base (console build project, 2026-10-29): it
// keeps running, warns about the key and sends it to Claude Desktop as written; and warns about cli vs code on every boot.
const WARN_DESKTOP = `${LOAD}\n[gateway] 2026-10-29T23:38:42.580Z info migration 6 applied\n`
  + `[gateway] 2026-10-29T23:38:42.613Z warn managed.policies[1].desktop: notARealSetting: unknown to the apps gateway's bundled Claude Desktop schema (it may be newer). Sent to Claude Desktop as written.\n`
  + `[gateway] 2026-10-29T23:38:42.614Z info managed.policies[0] after merge with catch-all base — changed keys: availableModels, enforceAvailableModels\n`
  + `[gateway] 2026-10-29T23:38:42.651Z warn Claude Code settings outside a code: block do not reach the Code tab of a Claude Desktop connected through bootstrapUrl, even with serve_to_desktop: true. To reach it, write every policy's block under code:. That also changes how Claude Desktop runs Cowork and Chat: read "Choose cli or code" in the gateway configuration docs first. serve_to_desktop: false silences this and serves Claude Desktop sessions nothing\n`
  + `[gateway] 2026-10-29T23:38:42.700Z info managed settings: configured\n`;
const run = (logs: string, exited: boolean): RunOutput => ({ logs, exited, ms: 1000 });

describe('parseOutcome on real gateway output', () => {
  it('passes a config the gateway keeps running', () => {
    expect(parseOutcome(run(GOOD, false))).toMatchObject({ status: 'passed', message: null, issues: [] });
  });
  it('still starting at the time limit: an error when the config has policies (never validated), a pass without them', () => {
    const starting = run('[gateway] 2026-10-05T10:00:00Z info config loaded\n[gateway] 2026-10-05T10:00:01Z warn store: retrying connection', false);
    expect(parseOutcome(starting, { policies: true })).toMatchObject({ status: 'error', message: expect.stringMatching(/hadn't validated the policies/) });
    expect(parseOutcome(starting, { policies: false }).status).toBe('passed');
    expect(parseOutcome(run(GOOD, false), { policies: true }).status).toBe('passed');
    expect(hasPolicies('listen:\n  port: 8080\nmanaged:\n  policies: []\n')).toBe(true);
    expect(hasPolicies('listen:\n  port: 8080\n# managed: off\n')).toBe(false);
  });
  it('maps an unknown desktop key to policy 0, desktop, the key', () => {
    const r = parseOutcome(run(BAD_DESKTOP, true));
    expect(r.status).toBe('rejected');
    expect(r.message).toMatch(/^managed\.policies\[0\]\.desktop invalid:/);
    expect(r.issues).toEqual([{ path: 'managed.policies[0].desktop.notARealDesktopKey', policyIndex: 0, block: 'desktop', key: 'notARealDesktopKey', message: expect.stringMatching(/^unknown desktop key/) }]);
  });
  it('maps an unknown cli key on another policy', () => {
    expect(parseOutcome(run(BAD_CLI, true)).issues[0]).toMatchObject({ policyIndex: 1, block: 'cli', key: 'notARealCliKey' });
  });
  it('maps a wrong value type through the quoted key', () => {
    expect(parseOutcome(run(BAD_TYPE, true)).issues[0]).toMatchObject({ policyIndex: 0, block: 'desktop', key: 'modelDiscoveryEnabled', message: 'Managed config "modelDiscoveryEnabled" is not a valid boolean' });
  });
  it('maps a top-level unknown key from the schema error JSON', () => {
    const r = parseOutcome(run(BAD_TOP, true));
    expect(r.status).toBe('rejected');
    expect(r.issues).toEqual([{ path: 'notARealTopKey', policyIndex: null, block: null, key: 'notARealTopKey', message: "Unrecognized key(s) in object: 'notARealTopKey'" }]);
  });
  it('treats the check database failing as "couldn\'t run", not a rejection', () => {
    expect(parseOutcome(run(NO_DB, true))).toMatchObject({ status: 'error', warnings: [] });
  });
  it('2.1.309: a pass carries the gateway\'s boot warnings, the unknown Desktop key mapped to its setting', () => {
    const r = parseOutcome(run(WARN_DESKTOP, false));
    expect(r.status).toBe('passed');
    expect(r.issues).toEqual([]);
    expect(r.warnings).toEqual([
      { path: 'managed.policies[1].desktop.notARealSetting', policyIndex: 1, block: 'desktop', key: 'notARealSetting',
        message: 'unknown to the apps gateway\'s bundled Claude Desktop schema (it may be newer). Sent to Claude Desktop as written.' },
      { path: '', policyIndex: null, block: null, key: null, message: expect.stringMatching(/^Claude Code settings outside a code: block do not reach the Code tab/) },
    ]);
  });
  it('a plain pass has no warnings, and the check database\'s retry warning is not about the file', () => {
    expect(parseOutcome(run(GOOD, false)).warnings).toEqual([]);
    expect(warningsFrom(['[gateway] warn could not connect to Postgres at boot, attempt 1 of 3'])).toEqual([]);
  });
  it('returns no issues when the gateway names nothing', () => {
    expect(issuesFrom('undefined env var in config: FOO')).toEqual([]);
  });
  it('reads the gateway version from the image tag', () => {
    expect(versionOf('123456789012.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-92cc4c995549')).toBe('2.1.274');
    expect(versionOf('x/claude-gateway:latest')).toBeNull();
  });
});

describe('check and publish gate', () => {
  let dir = '', configFile = '';
  let accept = true; let runs = 0;
  type B = Record<string, any>;
  const call = async (method: string, p: string, opts: { body?: unknown; session?: string; version?: number } = {}) => {
    const headers: Req['headers'] = {};
    if (opts.session !== undefined) headers['x-console-session'] = opts.session;
    if (opts.version !== undefined) headers['if-match'] = String(opts.version);
    return (await dispatch({ method, path: p, query: {}, headers, viewerIp: null, claims: TEST_CLAIMS, body: opts.body })) as { status: number; body: B };
  };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'console-check-'));
    configFile = path.join(dir, 'gateway.yaml');
    await writeFile(configFile, await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8'));
    installHarness({ settings: { configFile, localDir: path.join(dir, '.local'), gatewayVersion: '2.1.274' } });
    enableLocalEdits();
    accept = true; runs = 0;
    __setGatewayCheckForTests({
      target: async () => ({ image: 'acct.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-abc', env: { DB_HOST: 'console-gwcheck-pg' } }),
      runner: async () => { runs++; return accept ? run(GOOD, false) : run(BAD_DESKTOP, true); },
    });
  });
  afterEach(async () => { disableLocalEditsForTests(); __setGatewayCheckForTests(null); vi.setSystemTime(FIXED_NOW); await rm(dir, { recursive: true, force: true }); });

  const draftWithChange = async (extra: Record<string, unknown>) => {
    const d = (await call('POST', '/drafts', { body: { kind: 'policies', title: 'Check me' }, session: 's' })).body.draft;
    const base = d.policies.at(-1);
    const changed = [...d.policies.slice(0, -1), { ...base, desktop: { ...(base.desktop ?? {}), ...extra } }];
    const put = await call('PUT', `/drafts/${d.id}`, { body: { policies: changed, ids: d.ids }, session: 's', version: 1 });
    expect(put.status).toBe(200);
    return { id: d.id as string, version: put.body.draft.version as number, policies: changed, ids: d.ids };
  };

  it('refuses publish until the check passes, then publishes', async () => {
    const d = await draftWithChange({ disableAutoUpdates: true });
    const before = await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: d.version });
    expect(before.status).toBe(422);
    expect(before.body).toMatchObject({ error: 'check_required', check: null });
    expect((await call('GET', `/drafts/${d.id}/check`, { session: 's' })).body.result).toBeNull();
    const c = await call('POST', `/drafts/${d.id}/check`, { session: 's' });
    expect(c.body.result).toMatchObject({ status: 'passed', gatewayVersion: '2.1.274', image: expect.stringContaining('2.1.274-abc') });
    expect((await call('GET', `/drafts/${d.id}/check`, { session: 's' })).body.result.sha).toBe(c.body.sha);
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: d.version })).status).toBe(200);
  });

  it('a rejected check blocks publish and carries the gateway\'s mapped issue', async () => {
    accept = false;
    const d = await draftWithChange({ notARealDesktopKey: true });
    const c = await call('POST', `/drafts/${d.id}/check`, { session: 's' });
    expect(c.body.result).toMatchObject({ status: 'rejected', issues: [{ key: 'notARealDesktopKey', block: 'desktop', policyIndex: 0 }] });
    const p = await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: d.version });
    expect(p.status).toBe(422);
    expect(p.body.check.status).toBe('rejected');
  });

  it('an edit after a pass makes the check out of date, and the result is cached by file', async () => {
    const d = await draftWithChange({ disableAutoUpdates: true });
    await call('POST', `/drafts/${d.id}/check`, { session: 's' });
    expect(runs).toBe(1);
    const edited = d.policies.map((p: B, i: number) => (i === d.policies.length - 1 ? { ...p, desktop: { ...p.desktop, coworkTabEnabled: false } } : p));
    const put = await call('PUT', `/drafts/${d.id}`, { body: { policies: edited, ids: d.ids }, session: 's', version: d.version });
    expect((await call('GET', `/drafts/${d.id}/check`, { session: 's' })).body.result).toBeNull();
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: put.body.draft.version })).body.error).toBe('check_required');
    // Back to the checked content: the cached pass applies again without re-running.
    const back = await call('PUT', `/drafts/${d.id}`, { body: { policies: d.policies, ids: d.ids }, session: 's', version: put.body.draft.version });
    expect((await call('GET', `/drafts/${d.id}/check`, { session: 's' })).body.result.status).toBe('passed');
    expect(runs).toBe(1);
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: back.body.draft.version })).status).toBe(200);
  });

  it('reports "couldn\'t run" without caching it', async () => {
    __setGatewayCheckForTests({ target: async () => { throw new Error('Docker isn\'t running on this machine.'); } });
    const d = await draftWithChange({ disableAutoUpdates: true });
    const c = await call('POST', `/drafts/${d.id}/check`, { session: 's' });
    expect(c.body.result).toMatchObject({ status: 'error', message: 'Docker isn\'t running on this machine.' });
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: d.version })).body.error).toBe('check_required');
  });

  it('a draft that changes nothing has nothing to check', async () => {
    const d = (await call('POST', '/drafts', { body: { kind: 'policies', title: 'Nothing' }, session: 's' })).body.draft;
    expect((await call('POST', `/drafts/${d.id}/check`, { session: 's' })).status).toBe(409);
  });
});
