// Managed edit mode: drafts in the config bucket with conditional writes, holds in their own
// objects, publish as a new S3 version with console metadata, and the saved-vs-running state with Import.
// Runs against an in-memory versioned bucket; the local gateway.yaml copy is only read (for Import).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dispatch } from '../../src/router.js';
import { enableManagedEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { __setGatewayCheckForTests } from '../../src/core/gatewayCheck.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';
import { FIXED_NOW } from '../harness/settings.js';
import { makeFakeS3, type FakeS3 } from '../harness/fakeS3.js';
import { invalidate } from '../../src/core/cache.js';

type B = Record<string, any>;
const BUCKET = 'cfg-bucket', KEY = 'gateway.yaml';
let dir = '', configFile = '', text = '', s3: FakeS3;
const sha12 = (t: string) => createHash('sha256').update(t).digest('hex').slice(0, 12);
const call = async (method: string, p: string, opts: { body?: unknown; session?: string; version?: number } = {}) => {
  const headers: Req['headers'] = {};
  if (opts.session !== undefined) headers['x-console-session'] = opts.session;
  if (opts.version !== undefined) headers['if-match'] = String(opts.version);
  return (await dispatch({ method, path: p, query: {}, headers, viewerIp: null, claims: TEST_CLAIMS, body: opts.body })) as { status: number; body: B };
};
const draftKey = (id: string) => `console/drafts/${id}.json`, holdKey = (id: string) => `console/drafts/${id}.hold.json`;
const putsTo = (k: string) => s3.puts.filter((p) => p.key === k);
/** A draft with one real change: an Engineering policy above the base. */
async function draftWithChange(session = 's1') {
  const created = await call('POST', '/drafts', { body: { kind: 'policies', title: 'Add Engineering ✓' }, session });
  const d = created.body.draft;
  const eng = { name: 'Engineering', match: { groups: ['eng'] }, cli: { availableModels: [d.policies.at(-1).cli.availableModels[0]] } };
  const put = await call('PUT', `/drafts/${d.id}`, { body: { policies: [eng, ...d.policies], ids: ['new:x', ...d.ids] }, session, version: 1 });
  expect(put.status).toBe(200);
  return put.body.draft as B;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'console-managed-'));
  configFile = path.join(dir, 'gateway.yaml');
  text = await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8');
  await writeFile(configFile, text);
  s3 = makeFakeS3(BUCKET);
  s3.put(KEY, text);
  installHarness({ settings: { configFile, configS3Uri: `s3://${BUCKET}/${KEY}`, templateFile: undefined, localDir: undefined, gatewayVersion: '2.1.274' }, awsOverrides: s3.overrides });
  enableManagedEdits();
  __setGatewayCheckForTests({ target: async () => ({ image: 'acct.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-abc', env: {} }), runner: async () => ({ exited: false, logs: 'info managed settings: configured', ms: 5 }) });
});
afterEach(async () => { disableLocalEditsForTests(); __setGatewayCheckForTests(null); vi.setSystemTime(FIXED_NOW); await rm(dir, { recursive: true, force: true }); });

describe('managed mode', () => {
  it('reports managed editing in /meta and reads the saved config from S3, not the local file', async () => {
    await writeFile(configFile, text.replace('public_url:', '# local only\npublic_url:'));
    const r = await call('GET', '/meta');
    expect(r.body).toMatchObject({ readOnly: false, editMode: 'managed', configSource: 's3' });
  });

  it('keeps drafts in console/drafts/<id>.json (create If-None-Match, update If-Match) and the holder in its own object', async () => {
    const d = await draftWithChange();
    const puts = putsTo(draftKey(d.id));
    expect(puts.map((p) => [p.ifNoneMatch ?? null, !!p.ifMatch])).toEqual([['*', false], [null, true]]);
    const stored = JSON.parse(s3.get(draftKey(d.id))!.body);
    expect(stored.holder).toBeUndefined();
    expect(stored.version).toBe(2);
    expect(JSON.parse(s3.get(holdKey(d.id))!.body)).toMatchObject({ session: 's1', email: TEST_CLAIMS.email });
    const view = await call('GET', `/drafts/${d.id}`, { session: 's1' });
    expect(view.body).toMatchObject({ mine: true, held: null });
    expect((await call('GET', `/drafts/${d.id}`, { session: 's2' })).body.held).toMatchObject({ session: 's1' });
    const list = await call('GET', '/drafts');
    expect(list.body).toMatchObject({ editMode: 'managed' });
    expect(list.body.drafts.map((x: B) => x.id)).toEqual([d.id]);
  });

  it('heartbeats never version the draft, and refresh the hold at most every 20 s', async () => {
    const d = await draftWithChange();
    const draftPuts = putsTo(draftKey(d.id)).length, holdPuts = putsTo(holdKey(d.id)).length;
    for (let i = 0; i < 3; i++) { vi.setSystemTime(FIXED_NOW + (i + 1) * 5_000); expect((await call('POST', `/drafts/${d.id}/heartbeat`, { session: 's1' })).body.mine).toBe(true); }
    expect(putsTo(holdKey(d.id)).length).toBe(holdPuts);
    vi.setSystemTime(FIXED_NOW + 25_000);
    await call('POST', `/drafts/${d.id}/heartbeat`, { session: 's1' });
    expect(putsTo(holdKey(d.id)).length).toBe(holdPuts + 1);
    // Another session sees it held; takeover moves the hold, release clears it. The draft object never changes.
    expect((await call('POST', `/drafts/${d.id}/heartbeat`, { session: 's2' })).body.mine).toBe(false);
    await call('POST', `/drafts/${d.id}/takeover`, { session: 's2' });
    expect(JSON.parse(s3.get(holdKey(d.id))!.body).session).toBe('s2');
    await call('POST', `/drafts/${d.id}/release`, { session: 's2' });
    expect(s3.get(holdKey(d.id))).toBeNull();
    expect(putsTo(draftKey(d.id)).length).toBe(draftPuts);
  });

  it('a save that loses the race to another writer gets 409 and leaves the winner in place', async () => {
    const d = await draftWithChange();
    s3.beforeNextPut((k) => k === draftKey(d.id), (k) => { const cur = JSON.parse(s3.get(k)!.body); s3.put(k, JSON.stringify({ ...cur, title: 'Other tab' })); });
    const r = await call('PUT', `/drafts/${d.id}`, { body: { title: 'Mine' }, session: 's1', version: 2 });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('version_conflict');
    expect(JSON.parse(s3.get(draftKey(d.id))!.body).title).toBe('Other tab');
  });

  it('diff says where it writes, and that the template needs pull-config', async () => {
    const d = await draftWithChange();
    const r = await call('GET', `/drafts/${d.id}/diff`);
    expect(r.body).toMatchObject({ mode: 'managed', files: { config: `s3://${BUCKET}/${KEY}`, template: { file: null, ok: false } } });
    expect(r.body.files.template.reason).toMatch(/pull-config/);
    expect(r.body.yaml.added).toBeGreaterThan(0);
  });

  it('publish writes a new S3 version conditional on the one it was based on, with console metadata, and drops the draft', async () => {
    const d = await draftWithChange();
    const base = s3.get(KEY)!;
    expect((await call('POST', `/drafts/${d.id}/check`, { session: 's1' })).body.result.status).toBe('passed');
    const r = await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: d.version });
    expect(r.status).toBe(200);
    const latest = s3.get(KEY)!;
    expect(latest.versionId).not.toBe(base.versionId);
    expect(r.body).toMatchObject({ published: true, mode: 'managed', versionId: latest.versionId, location: `s3://${BUCKET}/${KEY}`, title: 'Add Engineering ✓', beforeSha: createHash('sha256').update(text).digest('hex') });
    expect(r.body.deploy.commands.join('\n')).toMatch(/pull-config/);
    const put = putsTo(KEY).at(-1)!;
    expect(put.ifMatch).toBe(base.etag);
    expect(latest.metadata).toMatchObject({ 'console-publish': '1', 'console-title': encodeURIComponent('Add Engineering ✓'), 'console-draft-id': d.id, 'console-base-version': base.versionId, 'console-published-by': encodeURIComponent(TEST_CLAIMS.email), 'console-kind': 'policies' });
    expect(latest.body).toContain('Engineering');
    // Draft and hold are gone; the local file is untouched.
    expect(s3.get(draftKey(d.id))).toBeNull();
    expect(s3.get(holdKey(d.id))).toBeNull();
    expect(await readFile(configFile, 'utf8')).toBe(text);
    // The publish log comes from the version metadata, and History names who saved it.
    const log = await call('GET', '/publishes');
    expect(log.body.entries).toEqual([expect.objectContaining({ draftId: d.id, title: 'Add Engineering ✓', versionId: latest.versionId, publishedBy: TEST_CLAIMS.email })]);
    const hist = await call('GET', '/config/history');
    expect(hist.body.entries.find((e: B) => e.versionId === latest.versionId).saved).toMatchObject({ title: 'Add Engineering ✓', baseVersionId: base.versionId });
  });

  it('a publish that loses the race (412) says stale and keeps the draft', async () => {
    const d = await draftWithChange();
    await call('POST', `/drafts/${d.id}/check`, { session: 's1' });
    s3.beforeNextPut((k) => k === KEY, () => { s3.put(KEY, text + '\n# someone else\n'); });
    const r = await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: d.version });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('stale');
    expect(s3.get(draftKey(d.id))).not.toBeNull();
    expect(s3.versions(KEY).map((v) => v.metadata['console-publish'])).not.toContain('1');
  });

  it('a failed write says what happened and keeps the draft', async () => {
    const d = await draftWithChange();
    await call('POST', `/drafts/${d.id}/check`, { session: 's1' });
    s3.deny(KEY);
    const r = await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: d.version });
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ error: 'publish_failed' });
    expect(r.body.message).toMatch(/S3: AccessDenied.*draft is kept/);
    expect(s3.get(draftKey(d.id))).not.toBeNull();
  });
});

describe('saved state', () => {
  const runningHash = async () => (await call('GET', '/config/integrity')).body.runningTagHash as string;

  it('matches when the latest saved version built the running image', async () => {
    expect(await runningHash()).toBe(sha12(text));
    const r = await call('GET', '/config/state');
    expect(r.body).toMatchObject({ status: 'match', ahead: 0, running: { hash12: sha12(text), versionId: s3.get(KEY)!.versionId } });
  });

  it('counts versions saved ahead of the running one', async () => {
    s3.put(KEY, text + '\n# a\n', { 'console-publish': '1', 'console-title': 'One' });
    s3.put(KEY, text + '\n# b\n', { 'console-publish': '1', 'console-title': 'Two' });
    const r = await call('GET', '/config/state');
    expect(r.body).toMatchObject({ status: 'ahead', ahead: 2, latest: { saved: { title: 'Two' } } });
  });

  it('flags a running image whose config is no saved version, and imports it only from the matching local file', async () => {
    // The bucket only holds a different config; the local file is the one the running image was built from.
    s3.keys.clear();
    s3.put(KEY, text + '\n# edited elsewhere\n');
    let st = await call('GET', '/config/state');
    expect(st.body).toMatchObject({ status: 'outside', import: { available: true, file: configFile } });
    const imp = await call('POST', '/config/import', { body: {}, session: 's1' });
    expect(imp.status).toBe(200);
    const latest = s3.get(KEY)!;
    expect(latest.body).toBe(text);
    expect(latest.metadata).toMatchObject({ 'console-import': '1' });
    expect(latest.metadata['console-publish']).toBeUndefined();
    invalidate('cfg:');
    st = await call('GET', '/config/state');
    expect(st.body.status).toBe('match');
    // Nothing left to import.
    expect((await call('POST', '/config/import', { body: {}, session: 's1' })).status).toBe(409);
  });

  it('refuses Import when the local file is not what runs', async () => {
    s3.keys.clear();
    s3.put(KEY, text + '\n# edited elsewhere\n');
    await writeFile(configFile, text + '\n# local edit\n');
    const st = await call('GET', '/config/state');
    expect(st.body.import.available).toBe(false);
    expect(st.body.import.reason).toMatch(/isn't the file the running image was built from/);
    expect((await call('POST', '/config/import', { body: {}, session: 's1' })).status).toBe(409);
  });

  it('is GET-only outside managed mode: no import route', async () => {
    disableLocalEditsForTests();
    expect((await call('POST', '/config/import', { body: {}, session: 's1' })).status).not.toBe(200);
  });
});
