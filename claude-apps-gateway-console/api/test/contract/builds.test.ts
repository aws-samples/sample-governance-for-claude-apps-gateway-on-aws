// Builds and deploy commands through the API with a fake CodeBuild project and its CloudWatch log stream: start one build at a time,
// progress parsed from the script's markers, failures naming the step and linking the log, the deploy command for a
// built tag, and the deployed console's draft check run through the same project (MODE=check).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dispatch } from '../../src/router.js';
import { enableManagedEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { installHarness } from '../harness/setup.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { __setGatewayCheckForTests } from '../../src/core/gatewayCheck.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';
import { makeFakeS3, type FakeS3 } from '../harness/fakeS3.js';

type B = Record<string, any>;
const BUCKET = 'cfg-bucket', KEY = 'gateway.yaml', PROJECT = 'claude-gateway-console-build';
const IMAGE = '111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-runningabcd';
let s3: FakeS3, text = '';
let builds: B[] = [];
const logText = new Map<string, string>();
const call = async (method: string, p: string, opts: { body?: unknown; session?: string; version?: number; claims?: B } = {}) => {
  const headers: Req['headers'] = {};
  if (opts.session !== undefined) headers['x-console-session'] = opts.session;
  if (opts.version !== undefined) headers['if-match'] = String(opts.version);
  return (await dispatch({ method, path: p, query: {}, headers, viewerIp: null, claims: opts.claims ?? TEST_CLAIMS, body: opts.body })) as { status: number; body: B };
};
const envOf = (b: B) => Object.fromEntries(b.environment.environmentVariables.map((v: B) => [v.name, v.value]));
const finish = (b: B, status: 'SUCCEEDED' | 'FAILED', log: string) => { b.buildStatus = status; b.endTime = new Date(Date.now() + 60_000); logText.set(b.logs.streamName, log); };
const overrides = () => ({
  ...s3.overrides,
  'codebuild.StartBuildCommand': (i: unknown) => {
    const x = i as B; expect(x.projectName).toBe(PROJECT);
    const n = builds.length + 1;
    const b = { id: `${PROJECT}:b${n}`, buildStatus: 'IN_PROGRESS', startTime: new Date(), environment: { environmentVariables: [{ name: 'PROJECT_DEFAULT', value: '1' }, ...x.environmentVariablesOverride] }, logs: { groupName: '/console/build', streamName: `s${n}`, deepLink: `https://console.aws.amazon.com/cloudwatch/home#logEvent:group=/console/build;stream=s${n}` } };
    builds.push(b); return { build: b };
  },
  'codebuild.ListBuildsForProjectCommand': () => ({ ids: [...builds].reverse().map((b) => b.id) }),
  'codebuild.BatchGetBuildsCommand': (i: unknown) => ({ builds: builds.filter((b) => (i as B).ids.includes(b.id)) }),
  'logs.GetLogEventsCommand': (i: unknown) => {
    const x = i as B;
    if (x.nextToken) return { events: [], nextForwardToken: x.nextToken };
    if (!logText.has(x.logStreamName)) throw Object.assign(new Error('stream'), { name: 'ResourceNotFoundException' });
    return { events: logText.get(x.logStreamName)!.split('\n').map((message) => ({ message: message + '\n' })), nextForwardToken: 'f1' };
  },
});
const TAG_OF = (t: string) => `2.1.274-${createHash('sha256').update(t).digest('hex').slice(0, 12)}`;

beforeEach(async () => {
  text = await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8');
  s3 = makeFakeS3(BUCKET);
  s3.put(KEY, text);
  builds = []; logText.clear();
  process.env.CONSOLE_BUILD_PROJECT = PROJECT;
  installHarness({ settings: { configS3Uri: `s3://${BUCKET}/${KEY}`, configFile: undefined, templateFile: undefined, localDir: undefined, gatewayVersion: '2.1.274' }, awsOverrides: overrides() });
  enableManagedEdits();
  __setGatewayCheckForTests({ target: async () => ({ image: IMAGE, env: { CLAUDE_GATEWAY_ALLOW_LOOPBACK: '1', OIDC_CLIENT_SECRET: 'x'.repeat(40), DB_HOST: 'console-gwcheck-pg', DB_USER: 'x', DB_PASSWORD: 'x' } }), runner: async () => { throw new Error('the laptop runner must not be used when CodeBuild is configured'); } });
});
afterEach(() => { delete process.env.CONSOLE_BUILD_PROJECT; disableLocalEditsForTests(); __setGatewayCheckForTests(null); });

describe('builds', () => {
  it('says why building is unavailable without a runner', async () => {
    delete process.env.CONSOLE_BUILD_PROJECT; disableLocalEditsForTests();
    const r = await call('GET', '/builds');
    expect(r.body).toMatchObject({ available: false, runner: null });
    expect(r.body.reason).toMatch(/no build path/);
    expect((await call('POST', '/builds', { body: { versionId: 'v1' } })).status).not.toBe(202);
  });

  it('starts a build of a saved version with everything the script needs, and only one at a time', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const v = s3.get(KEY)!.versionId;
    const r = await call('POST', '/builds', { body: { versionId: v } });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ runner: 'codebuild', mode: 'build', status: 'running', versionId: v, startedBy: TEST_CLAIMS.email, deploy: null });
    expect(r.body.steps.map((s: B) => s.status)).toEqual(Array(7).fill('waiting'));
    const env = envOf(builds[0]);
    expect(env).toMatchObject({ MODE: 'build', CONFIG_VERSION_ID: v, CONFIG_BUCKET: BUCKET, CONFIG_KEY: KEY, GATEWAY_VERSION: '2.1.274', ECR_REPO_URI: '111.dkr.ecr.us-east-1.amazonaws.com/claude-gateway', CHECK_IMAGE: IMAGE, AWS_REGION: 'us-east-1' });
    const checkEnv = Buffer.from(env.CHECK_ENV_B64, 'base64').toString();
    expect(checkEnv).toContain('CLAUDE_GATEWAY_ALLOW_LOOPBACK=1');
    expect(checkEnv).not.toMatch(/^DB_HOST=/m);
    expect(log.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"evt":"console.build"') && l.includes(v))).toBe(true);
    log.mockRestore();
    const again = await call('POST', '/builds', { body: { versionId: v } });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'build_in_progress', detail: { job: { id: builds[0].id } } });
    expect(builds).toHaveLength(1);
  });

  it('progress comes from the build itself, so it is there after leaving the page', async () => {
    const v = s3.get(KEY)!.versionId;
    await call('POST', '/builds', { body: { versionId: v } });
    logText.set('s1', ['##step config running', `##tag ${TAG_OF(text)}`, '##step config done sha256 x', '##step exists running', '##step exists done not in ECR yet', '##step check running gateway', '##step check done ok', '##step binary running', '##step binary done cached copy, signature and SHA256 verified', '##step build running docker build'].join('\n'));
    const list = await call('GET', '/builds');
    expect(list.body.current.steps.map((s: B) => `${s.name}:${s.status}`)).toEqual(['config:done', 'exists:done', 'check:done', 'binary:done', 'build:running', 'push:waiting', 'record:waiting']);
    expect(list.body.current.tag).toBe(TAG_OF(text));
    const byVersion = await call('GET', `/builds/version/${v}`);
    expect(byVersion.body.job.id).toBe(builds[0].id);
  });

  it('a finished build shows the tag and the exact deploy command for it', async () => {
    text += '\n# saved, not built yet\n';
    const v = s3.put(KEY, text).versionId;
    await call('POST', '/builds', { body: { versionId: v } });
    const tag = TAG_OF(text);
    finish(builds[0], 'SUCCEEDED', ['##step config done', `##tag ${tag}`, '##step push done', '##step record done', `##result built ${tag}`].join('\n'));
    const r = await call('GET', `/builds/${encodeURIComponent(builds[0].id)}`);
    expect(r.body).toMatchObject({ status: 'succeeded', outcome: 'built', tag });
    // The same roll as the console's Deploy, without CDK or a .env: only the ImageTag parameter changes.
    expect(r.body.deploy.commands.join('\n')).toContain(`ParameterKey=ImageTag,ParameterValue=${tag}`);
    expect(r.body.deploy.commands.join('\n')).toContain('aws cloudformation update-stack --region us-east-1 --stack-name ClaudeGatewayStack --use-previous-template');
    expect((await call('GET', '/builds')).body.current).toBeNull();
    // History doesn't know the new image yet (cached ECR lookup): the API says so, so the page refreshes it.
    expect((await call('GET', `/builds/version/${v}`)).body).toMatchObject({ historyStale: true, deploy: { tag } });
  });

  it('rebuild: a version that already has an image is built again with REBUILD=1; one without an image is refused', async () => {
    const v = s3.get(KEY)!.versionId;
    const r = await call('POST', '/builds', { body: { versionId: v, rebuild: true } });
    expect(r.status).toBe(202);
    expect(envOf(builds[0])).toMatchObject({ MODE: 'build', CONFIG_VERSION_ID: v, REBUILD: '1' });
    finish(builds[0], 'SUCCEEDED', `##result built ${TAG_OF(text).replace('-', '-r2-')}`);
    text += '\n# saved, not built yet\n';
    const v2 = s3.put(KEY, text).versionId;
    __clearCacheForTests();
    const no = await call('POST', '/builds', { body: { versionId: v2, rebuild: true } });
    expect(no.status).toBe(409);
    expect(no.body.error).toBe('not_built');
    expect(builds).toHaveLength(1);
    // A plain build of it still starts, without REBUILD.
    const plain = await call('POST', '/builds', { body: { versionId: v2 } });
    expect(plain.status).toBe(202);
    expect(envOf(builds[1]).REBUILD).toBeUndefined();
  });
  it('a rebuild of the running version: History offers the newer image and still knows which one runs', async () => {
    const tag = TAG_OF(text), r2 = tag.replace('-', '-r2-');
    installHarness({
      settings: { configS3Uri: `s3://${BUCKET}/${KEY}`, configFile: undefined, templateFile: undefined, localDir: undefined, gatewayVersion: '2.1.274' },
      awsOverrides: { ...overrides(), 'ecr.DescribeImagesCommand': () => ({ imageDetails: [
        { imageTags: [tag], imagePushedAt: new Date('2026-10-01T15:57:47Z') },
        { imageTags: [r2], imagePushedAt: new Date('2026-11-16T12:00:00Z') },
      ] }) },
    });
    __clearCacheForTests();
    const h = await call('GET', '/config/history');
    const e = h.body.entries.find((x: B) => x.hash12 === tag.slice(-12));
    expect(e).toMatchObject({ imageTag: r2, runningTag: tag, running: true, builtAt: '2026-11-16T12:00:00.000Z' });
    expect(e.deployedAt).not.toBeNull();
  });
  it('a failure names the step and links the log', async () => {
    await call('POST', '/builds', { body: { versionId: s3.get(KEY)!.versionId } });
    finish(builds[0], 'FAILED', ['##step config done', '##step build running', 'ERROR: failed to solve', '##step build failed docker build failed: ERROR: failed to solve', '##result failed build'].join('\n'));
    const r = await call('GET', `/builds/${encodeURIComponent(builds[0].id)}`);
    expect(r.body).toMatchObject({ status: 'failed', outcome: 'failed', failedStep: 'build', error: 'docker build failed: ERROR: failed to solve', deploy: null });
    expect(r.body.logUrl).toMatch(/^https:\/\/console\.aws\.amazon\.com\/cloudwatch/);
    expect(r.body.log).toContain('ERROR: failed to solve');
  });

  it('a build that stopped without a result is a failure at the step it was on', async () => {
    await call('POST', '/builds', { body: { versionId: s3.get(KEY)!.versionId } });
    finish(builds[0], 'FAILED', '##step config done\n##step check running');
    const r = await call('GET', `/builds/${encodeURIComponent(builds[0].id)}`);
    expect(r.body).toMatchObject({ outcome: 'failed', failedStep: 'check' });
  });

  it('refuses versions that are not saved versions, and view-only callers', async () => {
    expect((await call('POST', '/builds', { body: { versionId: 'nope' } })).status).toBe(404);
    const viewer = await call('POST', '/builds', { body: { versionId: s3.get(KEY)!.versionId }, claims: { email: 'v@x', 'cognito:groups': ['console-viewers'] } });
    expect(viewer.status).toBe(403);
    expect(builds).toHaveLength(0);
  });
});

describe('history and deploy: every image and version, the pinned gateway version, the image to deploy', () => {
  const settings = { configS3Uri: `s3://${BUCKET}/${KEY}`, configFile: undefined, templateFile: undefined, localDir: undefined, gatewayVersion: '2.1.274' };
  const updates: B[] = [];
  const stackAt = (imageTag: string) => ({
    'cfn.DescribeStacksCommand': () => ({ Stacks: [{ StackId: 'arn:stack/1', StackName: 'ClaudeGatewayStack', StackStatus: 'UPDATE_COMPLETE', Parameters: [{ ParameterKey: 'BootstrapVersion', ParameterValue: '/cdk-bootstrap/x/version' }, { ParameterKey: 'ImageTag', ParameterValue: imageTag }] }] }),
    'cfn.UpdateStackCommand': (i: unknown) => { updates.push(i as B); return { StackId: 'arn:stack/1' }; },
    'cfn.DescribeStackEventsCommand': () => ({ StackEvents: [] }),
  });
  /** ECR answering in pages (nextToken), as DescribeImages does past 100 (default) or 1000 (maxResults) images. */
  const ecrPages = (pages: B[][]) => (i: unknown) => {
    const x = i as B;
    if (x.imageIds) return { imageDetails: [{ imageTags: [x.imageIds[0].imageTag] }] };
    const k = x.nextToken ? Number(x.nextToken) : 0;
    return { imageDetails: pages[k], ...(k + 1 < pages.length ? { nextToken: String(k + 1) } : {}) };
  };
  const use = (o: B) => { installHarness({ settings, awsOverrides: { ...overrides(), ...o } }); __clearCacheForTests(); updates.length = 0; };
  const at = (d: string) => new Date(d);
  it('reads every page of ECR images and of S3 versions', async () => {
    s3 = makeFakeS3(BUCKET, { versionPage: 2 });
    for (let i = 0; i < 4; i++) s3.put(KEY, `${text}\n# older ${i}\n`);
    s3.put(KEY, text);
    const t = TAG_OF(text), r2 = t.replace('-', '-r2-');
    use({ 'ecr.DescribeImagesCommand': ecrPages([[{ imageTags: ['2.1.274-000000000000'] }], [{ imageTags: [t], imagePushedAt: at('2026-10-01T00:00:00Z') }], [{ imageTags: [r2], imagePushedAt: at('2026-11-16T12:00:00Z') }]]) });
    const h = await call('GET', '/config/history');
    expect(h.status).toBe(200);
    expect(h.body.entries).toHaveLength(5);
    expect(h.body.pinnedVersion).toBe('2.1.274');
    const e = h.body.entries.find((x: B) => x.hash12 === t.slice(-12));
    expect(e).toMatchObject({ imageTag: r2, runningTag: t, running: true });
    expect(e.images.map((i: B) => [i.tag, i.running])).toEqual([[r2, false], [t, true]]);
  });
  it('an ECR read that fails is an error, not "not built"; a repository that doesn\'t exist yet has no images', async () => {
    use({ 'ecr.DescribeImagesCommand': () => { throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }); } });
    expect((await call('GET', '/config/history')).status).toBe(502);
    use({ 'ecr.DescribeImagesCommand': () => { throw Object.assign(new Error('no repository'), { name: 'RepositoryNotFoundException' }); } });
    const none = await call('GET', '/config/history');
    expect(none.status).toBe(200);
    expect(none.body.entries[0]).toMatchObject({ imageTag: null, images: [], running: false });
  });
  it('the default image is the newest on the pinned gateway version; builds on another version are listed, not the default', async () => {
    const t = TAG_OF(text), hash = t.slice(-12);
    use({ 'ecr.DescribeImagesCommand': ecrPages([[{ imageTags: [`2.1.300-${hash}`], imagePushedAt: at('2026-11-20T00:00:00Z') }, { imageTags: [t], imagePushedAt: at('2026-10-01T00:00:00Z') }]]) });
    let e = (await call('GET', '/config/history')).body.entries.find((x: B) => x.hash12 === hash);
    expect(e).toMatchObject({ imageTag: t, builtAt: '2026-10-01T00:00:00.000Z' });
    expect(e.images.map((i: B) => [i.tag, i.gatewayVersion, i.pinned])).toEqual([[`2.1.300-${hash}`, '2.1.300', false], [t, '2.1.274', true]]);
    // Built only on another gateway version: not built on the pinned one, so Build makes <pinned>-<hash>.
    use({ 'ecr.DescribeImagesCommand': ecrPages([[{ imageTags: [`2.1.300-${hash}`], imagePushedAt: at('2026-11-20T00:00:00Z') }]]) });
    e = (await call('GET', '/config/history')).body.entries.find((x: B) => x.hash12 === hash);
    expect(e).toMatchObject({ imageTag: null, builtAt: null, running: false });
    expect(e.images).toHaveLength(1);
    const d = await call('POST', '/deploys', { body: { versionId: e.versionId } });
    expect(d).toMatchObject({ status: 409, body: { error: 'not_built', detail: expect.stringMatching(/pinned to/) } });
  });
  it('deploys the image the admin chooses; refusals are audited and reach no CloudFormation call', async () => {
    const t = TAG_OF(text), r2 = t.replace('-', '-r2-'), r3 = t.replace('-', '-r3-');
    use({ 'ecr.DescribeImagesCommand': ecrPages([[{ imageTags: [r3], imagePushedAt: at('2026-11-18T00:00:00Z') }, { imageTags: [r2], imagePushedAt: at('2026-11-16T00:00:00Z') }, { imageTags: [t], imagePushedAt: at('2026-10-01T00:00:00Z') }]]), ...stackAt(t) });
    const v = s3.get(KEY)!.versionId;
    const log = vi.spyOn(console, 'log');
    try {
      const chosen = await call('POST', '/deploys', { body: { versionId: v, imageTag: r2 } });
      expect(chosen.status).toBe(202);
      expect(updates.map((u) => u.Parameters.find((p: B) => p.ParameterKey === 'ImageTag').ParameterValue)).toEqual([r2]);
      expect((await call('POST', '/deploys', { body: { versionId: v, imageTag: '2.1.274-ffffffffffff' } }))).toMatchObject({ status: 404, body: { error: 'image_not_found' } });
      expect((await call('POST', '/deploys', { body: { versionId: v, imageTag: t } }))).toMatchObject({ status: 409, body: { error: 'already_running' } });
      expect((await call('POST', '/deploys', { body: { versionId: 'nope' } }))).toMatchObject({ status: 404, body: { error: 'version_not_found' } });
      expect(updates).toHaveLength(1);
      const refused = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"console.deploy.refused"')).map((l) => JSON.parse(l));
      expect(refused.map((r: B) => [r.error, r.imageTag, r.status])).toEqual([['image_not_found', '2.1.274-ffffffffffff', 404], ['already_running', t, 409], ['version_not_found', null, 404]]);
      expect(refused[0]).toMatchObject({ actor: expect.any(String), versionId: v, at: expect.any(String) });
    } finally { log.mockRestore(); }
  });
});
describe('draft check in CodeBuild (deployed console)', () => {
  async function draft() {
    const created = await call('POST', '/drafts', { body: { kind: 'policies', title: 'Engineering' }, session: 's1' });
    const d = created.body.draft;
    const eng = { name: 'Engineering', match: { groups: ['eng'] }, cli: { availableModels: [d.policies.at(-1).cli.availableModels[0]] } };
    return (await call('PUT', `/drafts/${d.id}`, { body: { policies: [eng, ...d.policies], ids: ['new:x', ...d.ids] }, session: 's1', version: 1 })).body.draft as B;
  }
  it('starts as running, uploads the candidate, and gates publish on the result', async () => {
    const d = await draft();
    const r = await call('POST', `/drafts/${d.id}/check`, { session: 's1' });
    expect(r.status).toBe(200);
    expect(r.body.result).toMatchObject({ status: 'running', image: IMAGE });
    const env = envOf(builds[0]);
    expect(env).toMatchObject({ MODE: 'check', CHECK_SHA: r.body.sha, CHECK_KEY: `console/checks/${r.body.sha}.yaml` });
    expect(s3.get(`console/checks/${r.body.sha}.yaml`)!.body).toContain('Engineering');
    // Not passed yet: publish waits.
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: d.version })).body.error).toBe('check_required');
    // Asking again while it runs doesn't start a second build.
    expect((await call('POST', `/drafts/${d.id}/check`, { session: 's1' })).body.result.status).toBe('running');
    expect(builds).toHaveLength(1);
    finish(builds[0], 'SUCCEEDED', '##step config done\n##step check running\n##log-begin check\ninfo managed settings: configured\n##log-end check\n##step check done ok\n##result passed');
    expect((await call('GET', `/drafts/${d.id}/check`)).body.result.status).toBe('passed');
    const pub = await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: d.version });
    expect(pub.status).toBe(200);
    expect(pub.body.mode).toBe('managed');
  });

  it('maps a rejected config to the setting the gateway named', async () => {
    const d = await draft();
    await call('POST', `/drafts/${d.id}/check`, { session: 's1' });
    finish(builds[0], 'FAILED', '##step check running\n##log-begin check\ninfo config.load\nclaude gateway: managed.policies[0].desktop invalid:\n  notAKey: unrecognized key\n##log-end check\n##step check failed rejected\n##result failed check');
    const r = await call('GET', `/drafts/${d.id}/check`);
    expect(r.body.result).toMatchObject({ status: 'rejected', issues: [{ policyIndex: 0, block: 'desktop', key: 'notAKey' }] });
  });

  it("an infrastructure failure is 'error', not a rejection", async () => {
    const d = await draft();
    await call('POST', `/drafts/${d.id}/check`, { session: 's1' });
    finish(builds[0], 'FAILED', "##step check failed error: couldn't pull image\n##result failed check");
    expect((await call('GET', `/drafts/${d.id}/check`)).body.result).toMatchObject({ status: 'error', message: "couldn't pull image" });
  });
});
