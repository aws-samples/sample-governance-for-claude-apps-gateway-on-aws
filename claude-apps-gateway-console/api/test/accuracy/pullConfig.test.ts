// pull-config on fixtures: which blocks move from the latest saved version into the template, which are
// refused (hand-edited since), the oidc.groups_claim line, and the marker that the laptop deploy guard reads.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FIXTURES_DIR } from '../harness/fixtures.js';
import { makeFakeS3, type FakeS3 } from '../harness/fakeS3.js';
import { pullBlocks, runPull, MARKER } from '../../src/core/pullConfig.js';
import { topBlock, writePolicies, readEditable, writeModels } from '../../src/core/gatewayYaml.js';
import { matchKey } from '../../src/shared/policyEdit.js';

let base = '';
/** The template: the stamped file with its oidc values turned back into @@TOKEN@@s. */
const templateOf = (t: string) => t.replace(/^(\s+issuer:).*$/m, '$1 @@OIDC_ISSUER@@').replace(/^(\s+client_id:).*$/m, '$1 @@OIDC_CLIENT_ID@@');
/** A console change to managed.policies: an env var on the base policy (stamped text only; the template isn't YAML). */
function withPolicyChange(t: string, value = 'one') {
  const e = readEditable(t);
  const ps = e.policies.map((p, i) => (i === e.policies.length - 1 ? { ...p, cli: { ...p.cli, env: { ...(p.cli?.env as object), PULL_TEST: value } } } : p));
  return writePolicies(t, ps, e.policies.map(matchKey));
}
const claim = (t: string, v: string) => t.replace(/^oidc:\n/m, `oidc:\n  groups_claim: ${v}\n`);

beforeEach(async () => { base = await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8'); });

describe('pullBlocks', () => {
  it('carries a changed block into the template and leaves the oidc tokens alone', () => {
    const latest = withPolicyChange(base);
    const tpl = templateOf(base);
    const r = pullBlocks(tpl, base, latest);
    expect(r.results.find((x) => x.block === 'managed')?.status).toBe('updated');
    expect(r.results.filter((x) => x.status !== 'unchanged').map((x) => x.block)).toEqual(['managed']);
    expect(topBlock(r.text, 'managed')).toBe(topBlock(latest, 'managed'));
    expect(r.text).toContain('@@OIDC_ISSUER@@');
    // Stamping the result gives exactly the saved version.
    expect(r.text.replace('@@OIDC_ISSUER@@', /issuer: (.*)/.exec(base)![1]).replace('@@OIDC_CLIENT_ID@@', /client_id: (\S*)/.exec(base)![1])).toBe(latest);
  });

  it('refuses a block edited by hand since, per block, and still carries the others', () => {
    const e = readEditable(base);
    const latest = writeModels(withPolicyChange(base), e.models.slice(0, 1));
    const handEdited = templateOf(withPolicyChange(base, 'hand edit'));
    const r = pullBlocks(handEdited, base, latest);
    expect(r.results.find((x) => x.block === 'managed')).toMatchObject({ status: 'conflict' });
    expect(r.results.find((x) => x.block === 'models')).toMatchObject({ status: 'updated' });
    expect(topBlock(r.text, 'managed')).toBe(topBlock(handEdited, 'managed'));
    expect(topBlock(r.text, 'models')).toBe(topBlock(latest, 'models'));
  });

  it('treats a block that already matches the saved version as current (after a hand copy)', () => {
    const latest = withPolicyChange(base);
    const r = pullBlocks(templateOf(latest), base, latest);
    expect(r.results.find((x) => x.block === 'managed')?.status).toBe('current');
  });

  it('adds a block the console introduced (pricing) and removes one it dropped', () => {
    const latest = `${base.replace(/\n*$/, '')}\n\npricing:\n  overrides:\n    - { upstream: bedrock, model: m, input: 1 }\n`;
    const added = pullBlocks(templateOf(base), base, latest);
    expect(added.results.find((x) => x.block === 'pricing')?.status).toBe('updated');
    expect(topBlock(added.text, 'pricing')).toBe(topBlock(latest, 'pricing'));
    const removed = pullBlocks(added.text, latest, base);
    expect(topBlock(removed.text, 'pricing')).toBeNull();
  });

  it('moves the oidc.groups_claim line only', () => {
    const latest = claim(base, 'cognito:groups');
    const r = pullBlocks(templateOf(base), base, latest);
    expect(r.results.find((x) => x.block === 'oidc.groups_claim')?.status).toBe('updated');
    expect(r.text).toMatch(/^oidc:\n {2}groups_claim: cognito:groups\n/m);
    expect(r.text).toContain('@@OIDC_ISSUER@@');
    // Changed again, from a template that already has the line.
    const r2 = pullBlocks(r.text, latest, claim(base, 'roles'));
    expect(r2.text).toMatch(/groups_claim: roles/);
    expect(r2.text).not.toMatch(/groups_claim: cognito:groups/);
    // Hand-edited line: refused.
    expect(pullBlocks(claim(templateOf(base), 'groups'), base, latest).results.find((x) => x.block === 'oidc.groups_claim')?.status).toBe('conflict');
  });
});

describe('runPull', () => {
  const BUCKET = 'cfg', KEY = 'gateway.yaml';
  let dir = '', tpl = '', cfg = '', s3: FakeS3;
  const client = () => ({ send: async (cmd: unknown) => (s3.overrides[`s3.${(cmd as object).constructor.name}`] as (i: unknown) => unknown)((cmd as { input: unknown }).input) });
  const run = (apply: boolean) => runPull({ s3: client(), loc: { Bucket: BUCKET, Key: KEY }, templateFile: tpl, configFile: cfg, apply });
  const publish = (text: string, baseVersion: string, title = 'Rename') => s3.put(KEY, text, { 'console-publish': '1', 'console-title': encodeURIComponent(title), 'console-base-version': baseVersion, 'console-published-by': 'a%40b.c' });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'pull-config-'));
    tpl = path.join(dir, 'gateway.yaml.template'); cfg = path.join(dir, 'gateway.yaml');
    await writeFile(tpl, templateOf(base)); await writeFile(cfg, base);
    s3 = makeFakeS3(BUCKET);
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('does nothing when the latest version was not published from the console', async () => {
    s3.put(KEY, base);
    expect((await run(true)).status).toBe('nothing');
    expect(await readFile(tpl, 'utf8')).toBe(templateOf(base));
  });

  it('dry-runs by default, then applies across a run of publishes and records the marker', async () => {
    const v1 = s3.put(KEY, base);
    const mid = withPolicyChange(base, 'Step one');
    const v2 = publish(mid, v1.versionId);
    const latest = writeModels(withPolicyChange(base, 'Step two'), readEditable(base).models.slice(0, 1));
    const v3 = publish(latest, v2.versionId);
    const plan = await run(false);
    expect(plan).toMatchObject({ status: 'planned', latest: v3.versionId, base: v1.versionId });
    expect(await readFile(tpl, 'utf8')).toBe(templateOf(base));
    const done = await run(true);
    expect(done.status).toBe('applied');
    expect(await readFile(cfg, 'utf8')).toBe(latest);
    expect(topBlock(await readFile(tpl, 'utf8'), 'managed')).toBe(topBlock(latest, 'managed'));
    expect(JSON.parse(await readFile(path.join(dir, MARKER), 'utf8'))).toMatchObject({ versionId: v3.versionId, source: `s3://${BUCKET}/${KEY}` });
    expect((await run(true)).status).toBe('already');
    // The next publish is based on the marker's version.
    const v4 = publish(withPolicyChange(latest, 'Step three'), v3.versionId);
    expect(await run(true)).toMatchObject({ status: 'applied', base: v3.versionId, latest: v4.versionId });
  });

  it('refuses hand-edited blocks and writes no marker', async () => {
    const v1 = s3.put(KEY, base);
    publish(withPolicyChange(base), v1.versionId);
    await writeFile(tpl, templateOf(withPolicyChange(base, 'hand edit')));
    const out = await run(true);
    expect(out.status).toBe('conflicts');
    expect(out.files[0].results.find((r) => r.block === 'managed')?.status).toBe('conflict');
    await expect(readFile(path.join(dir, MARKER), 'utf8')).rejects.toThrow();
  });
});
