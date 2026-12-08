// Builds: run build/build.sh for a saved version of gateway.yaml, one at a time, and read its progress
// back from the run itself, so it survives leaving the page and nothing is stored by the console.
//   - CodeBuild (deployed console, CONSOLE_BUILD_PROJECT): StartBuild with per-build env; state from BatchGetBuilds,
//     progress from the build's CloudWatch log stream.
//   - Local (dev server in managed editing): the same script spawned with Docker on this machine.
// The script prints marker lines (##step, ##tag, ##result, ##log-begin/end); parseBuildLog turns them into steps.
// It also runs the deployed console's draft check (MODE=check) through the same project.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { BatchGetBuildsCommand, ListBuildsForProjectCommand, StartBuildCommand, type Build } from '@aws-sdk/client-codebuild';
import { GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getCtx } from './ctx.js';
import { HttpError, editMode } from './http.js';
import { s3Loc } from './history.js';
import { sha256 } from './config.js';
import { dockerEnv, parseOutcome, runningTarget, setRemoteCheck, versionOf, warningsFrom, type CheckResult } from './gatewayCheck.js';

export const BUILD_STEPS = ['config', 'exists', 'check', 'binary', 'build', 'push', 'record'] as const;
const CHECK_STEPS = ['config', 'check'] as const;
export type StepName = (typeof BUILD_STEPS)[number];
export const STEP_LABEL: Record<StepName, string> = {
  config: 'Read the saved config', exists: 'Already built?', check: 'Check config with the gateway', binary: 'Gateway binary',
  build: 'Build image', push: 'Push to ECR', record: 'Record the tag on the saved version',
};
export type StepStatus = 'waiting' | 'running' | 'done' | 'failed' | 'skipped';
export interface BuildStep { name: StepName; label: string; status: StepStatus; detail: string | null }
export type Outcome = 'built' | 'exists' | 'passed' | 'failed';
export interface ParsedLog { steps: BuildStep[]; tag: string | null; outcome: Outcome | null; failedStep: StepName | null; error: string | null; checkLog: string[]; lines: string[] }

/** Pure: the script's output → steps, tag and outcome. `finished`: the run ended (a missing ##result is a failure). */
export function parseBuildLog(text: string, mode: 'build' | 'check', finished: boolean): ParsedLog {
  const names = mode === 'check' ? CHECK_STEPS : BUILD_STEPS;
  const steps: BuildStep[] = names.map((name) => ({ name, label: STEP_LABEL[name], status: 'waiting', detail: null }));
  let tag: string | null = null, outcome: Outcome | null = null, failedStep: StepName | null = null, error: string | null = null;
  const checkLog: string[] = [], lines: string[] = [];
  let inCheck = false;
  for (const raw of text.split('\n')) {
    const l = raw.replace(/\r$/, '');
    if (l === '##log-begin check') { inCheck = true; continue; }
    if (l === '##log-end check') { inCheck = false; continue; }
    if (inCheck) { checkLog.push(l); lines.push(l); continue; }
    let m: RegExpExecArray | null;
    if ((m = /^##tag (\S+)/.exec(l))) { tag = m[1]; continue; }
    if ((m = /^##step (\S+) (running|done|failed|skipped)(?: (.*))?$/.exec(l))) {
      const s = steps.find((x) => x.name === m![1]);
      if (s) { s.status = m[2] as StepStatus; s.detail = m[3] ?? null; if (s.status === 'failed') { failedStep = s.name; error = s.detail; } }
      continue;
    }
    if ((m = /^##result (\S+)/.exec(l))) { outcome = m[1] as Outcome; continue; }
    if (l.trim()) lines.push(l);
  }
  if (finished && !outcome) {
    outcome = 'failed';
    const at = steps.find((s) => s.status === 'running');
    if (at) { at.status = 'failed'; failedStep = at.name; error = error ?? 'The build stopped during this step. See the log.'; }
    else error = error ?? 'The build stopped before it reported a result. See the log.';
  }
  return { steps, tag, outcome, failedStep, error, checkLog, lines };
}

/* ---------- runners ---------- */

export interface RawJob {
  id: string; status: 'running' | 'succeeded' | 'failed'; startedAt: string; endedAt: string | null;
  env: Record<string, string>; logUrl: string | null; logs?: { group: string; stream: string } | null;
}
export interface Runner {
  kind: 'codebuild' | 'local';
  start(env: Record<string, string>): Promise<RawJob>;
  recent(n: number): Promise<RawJob[]>;
  get(id: string): Promise<RawJob | null>;
  logText(job: RawJob): Promise<string>;
}

function fromCodeBuild(b: Build): RawJob {
  const st = b.buildStatus === 'IN_PROGRESS' ? 'running' : b.buildStatus === 'SUCCEEDED' ? 'succeeded' : 'failed';
  const env = Object.fromEntries((b.environment?.environmentVariables ?? []).map((v) => [v.name ?? '', v.value ?? '']));
  return {
    id: b.id!, status: st, startedAt: b.startTime?.toISOString() ?? '', endedAt: b.endTime?.toISOString() ?? null, env,
    logUrl: b.logs?.deepLink ?? null, logs: b.logs?.groupName && b.logs?.streamName ? { group: b.logs.groupName, stream: b.logs.streamName } : null,
  };
}
export function codebuildRunner(projectName: string): Runner {
  const cb = () => getCtx().aws.codebuild;
  const batch = async (ids: string[]) => (ids.length ? ((await cb().send(new BatchGetBuildsCommand({ ids }))).builds ?? []).map(fromCodeBuild) : []);
  return {
    kind: 'codebuild',
    async start(env) {
      const r = await cb().send(new StartBuildCommand({ projectName, environmentVariablesOverride: Object.entries(env).map(([name, value]) => ({ name, value, type: 'PLAINTEXT' })) }));
      return fromCodeBuild(r.build!);
    },
    async recent(n) {
      const r = await cb().send(new ListBuildsForProjectCommand({ projectName, sortOrder: 'DESCENDING' }));
      const ids = (r.ids ?? []).slice(0, n);
      const jobs = await batch(ids);
      return ids.map((id) => jobs.find((j) => j.id === id)).filter((j): j is RawJob => !!j);
    },
    async get(id) { return (await batch([id]))[0] ?? null; },
    async logText(job) {
      if (!job.logs) return '';
      const out: string[] = [];
      let token: string | undefined;
      for (let i = 0; i < 20; i++) {
        const r = await getCtx().aws.logs.send(new GetLogEventsCommand({ logGroupName: job.logs.group, logStreamName: job.logs.stream, startFromHead: true, nextToken: token })).catch((e: Error) => {
          if (/ResourceNotFound/.test(e.name)) return null; // the stream appears a few seconds into the build
          throw e;
        });
        if (!r) break;
        for (const e of r.events ?? []) out.push((e.message ?? '').replace(/\n$/, ''));
        if (!r.nextForwardToken || r.nextForwardToken === token) break;
        token = r.nextForwardToken;
      }
      return out.join('\n');
    },
  };
}

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../build/build.sh');
/** Dev server: the same script with Docker on this machine. Jobs live in memory; logs in the temp dir. */
export function localRunner(): Runner {
  const jobs = new Map<string, RawJob & { file: string }>();
  const dir = path.join(os.tmpdir(), 'console-builds');
  return {
    kind: 'local',
    async start(env) {
      await mkdir(dir, { recursive: true });
      const id = `local:${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
      const file = path.join(dir, `${id.replace(/[^a-zA-Z0-9-]/g, '_')}.log`);
      const job = { id, status: 'running' as const, startedAt: new Date().toISOString(), endedAt: null, env, logUrl: null, file };
      jobs.set(id, job);
      const p = spawn('bash', [SCRIPT], { env: { ...(await dockerEnv()), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      const write = (b: Buffer) => { void appendFile(file, b); };
      p.stdout.on('data', write); p.stderr.on('data', write);
      p.on('close', (code) => { const j = jobs.get(id); if (j) jobs.set(id, { ...j, status: code === 0 ? 'succeeded' : 'failed', endedAt: new Date().toISOString() }); });
      p.on('error', (e) => { void appendFile(file, `couldn't start build.sh: ${e.message}\n`); });
      return job;
    },
    async recent(n) { return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, n); },
    async get(id) { return jobs.get(id) ?? null; },
    async logText(job) { const j = jobs.get(job.id); return j ? readFile(j.file, 'utf8').catch(() => '') : ''; },
  };
}

let local: Runner | null = null;
/** CodeBuild when the stack names a project; else, on the dev server in managed editing, the local script. */
export function buildRunner(): Runner | null {
  const project = process.env.CONSOLE_BUILD_PROJECT;
  if (project) return codebuildRunner(project);
  if (editMode() === 'managed' && existsSync(SCRIPT)) return (local ??= localRunner());
  return null;
}
export function buildsUnavailableReason(): string | null {
  if (buildRunner()) return null;
  return editMode() === 'off' ? 'The Admin Center has no build path: building needs managed editing and the Admin Center\'s CodeBuild project.' : 'Building runs in managed editing (CONSOLE_EDIT_MODE=managed) or in the Admin Center\'s CodeBuild project.';
}

/* ---------- jobs ---------- */

export interface BuildJob {
  id: string; runner: 'codebuild' | 'local'; mode: 'build' | 'check'; status: RawJob['status'];
  versionId: string | null; checkSha: string | null; startedBy: string | null; startedAt: string; endedAt: string | null;
  tag: string | null; outcome: Outcome | null; steps: BuildStep[]; failedStep: StepName | null; error: string | null;
  logUrl: string | null; log: string[];
  /** The gateway version this run installs and checks with (its GATEWAY_VERSION). */
  gatewayVersion?: string | null;
}
const modeOf = (j: RawJob): 'build' | 'check' => (j.env.MODE === 'check' ? 'check' : 'build');
export async function describeJob(r: Runner, j: RawJob): Promise<BuildJob & { checkLog: string[] }> {
  const text = await r.logText(j).catch(() => '');
  const p = parseBuildLog(text, modeOf(j), j.status !== 'running');
  // CodeBuild marks the build failed when the script exits non-zero; a succeeded build with no ##result is still a failure.
  const status = j.status === 'succeeded' && p.outcome === 'failed' ? 'failed' : j.status;
  return {
    id: j.id, runner: r.kind, mode: modeOf(j), status, versionId: j.env.CONFIG_VERSION_ID || null, checkSha: j.env.CHECK_SHA || null,
    startedBy: j.env.STARTED_BY || null, startedAt: j.startedAt, endedAt: j.endedAt,
    tag: p.tag, outcome: p.outcome, steps: p.steps, failedStep: p.failedStep, error: p.error, logUrl: j.logUrl, log: p.lines.slice(-300), checkLog: p.checkLog,
    gatewayVersion: j.env.GATEWAY_VERSION || null,
  };
}
/** One build at a time (check runs included): the running job, if any. */
export async function runningJob(r: Runner): Promise<RawJob | null> { return (await r.recent(10)).find((j) => j.status === 'running') ?? null; }

/** What every run needs: where the config is, the gateway version, the ECR repo, and the image + env to check on. */
async function baseEnv(by: string): Promise<Record<string, string>> {
  const { s } = getCtx();
  const loc = s3Loc(s);
  if (!loc) throw new HttpError(409, 'no_config_bucket', 'Building needs CONFIG_S3_URI.');
  const target = await runningTarget();
  const gatewayVersion = s.gatewayVersion || versionOf(target.image);
  if (!gatewayVersion) throw new HttpError(409, 'no_gateway_version', 'Set GATEWAY_VERSION (the pinned claude version) so the build knows which binary to use.');
  const envLines = Object.entries(target.env).filter(([k]) => !/^DB_(HOST|USER|PASSWORD)$/.test(k)).map(([k, v]) => `${k}=${v}`).join('\n');
  return {
    CONFIG_BUCKET: loc.Bucket, CONFIG_KEY: loc.Key, GATEWAY_VERSION: gatewayVersion, ECR_REPO_URI: target.image.replace(/:[^:/]+$/, ''), AWS_REGION: s.region,
    CHECK_IMAGE: target.image, CHECK_ENV_B64: Buffer.from(envLines + '\n').toString('base64'), STARTED_BY: by,
  };
}
/** rebuild: build the version again with today's Dockerfile, base images and binary, under the next free
 *  <version>-r<N>-<sha12> tag (build.sh REBUILD=1), so a base-image refresh reaches a config that is already built. */
export async function startBuild(versionId: string, by: string, opts: { rebuild?: boolean } = {}): Promise<BuildJob> {
  const r = buildRunner();
  if (!r) throw new HttpError(409, 'no_build_runner', buildsUnavailableReason() ?? undefined);
  const busy = await runningJob(r);
  if (busy) throw new HttpError(409, 'build_in_progress', { job: await describeJob(r, busy) });
  const env = { ...(await baseEnv(by)), MODE: 'build', CONFIG_VERSION_ID: versionId, ...(opts.rebuild ? { REBUILD: '1' } : {}) };
  const job = await r.start(env);
  console.log(JSON.stringify({ evt: 'console.build', actor: by, at: new Date().toISOString(), buildId: job.id, versionId, rebuild: !!opts.rebuild, runner: r.kind }));
  return describeJob(r, job);
}

/* ---------- the deployed console's draft check, through the same project ---------- */

export const CHECK_PREFIX = 'console/checks/';
function checkResultOf(j: BuildJob & { checkLog: string[] }, sha: string, image: string): CheckResult {
  // build.sh checks with the version the job builds (GATEWAY_VERSION), mounting it into the running image on an upgrade.
  const base = { sha, image, gatewayVersion: j.gatewayVersion || versionOf(image), ms: j.endedAt ? Date.parse(j.endedAt) - Date.parse(j.startedAt) : Date.now() - Date.parse(j.startedAt), at: j.startedAt };
  if (j.status === 'running') return { ...base, status: 'running', message: 'Running in the Admin Center\'s build project, usually 1–3 min.', issues: [], log: [] };
  if (j.outcome === 'passed') return { ...base, status: 'passed', message: null, issues: [], warnings: warningsFrom(j.checkLog), log: j.checkLog.slice(-40) };
  if (j.failedStep === 'check' && j.error === 'rejected') { const o = parseOutcome({ exited: true, logs: j.checkLog.join('\n'), ms: base.ms }); return { ...base, ...o }; }
  return { ...base, status: 'error', message: j.error?.replace(/^error: /, '') ?? 'The check didn\'t finish.', issues: [], log: j.log.slice(-40) };
}
setRemoteCheck({
  enabled: () => buildRunner()?.kind === 'codebuild',
  async start(config) {
    const r = buildRunner()!;
    const { aws, s } = getCtx();
    const sha = sha256(config);
    const busy = await runningJob(r);
    if (busy) {
      const d = await describeJob(r, busy);
      const image = (await runningTarget()).image;
      if (d.mode === 'check' && d.checkSha === sha) return checkResultOf(d, sha, image);
      throw new HttpError(409, 'build_in_progress', { job: d });
    }
    const env = await baseEnv('draft check');
    const loc = s3Loc(s)!;
    await aws.s3.send(new PutObjectCommand({ Bucket: loc.Bucket, Key: `${CHECK_PREFIX}${sha}.yaml`, Body: config, ContentType: 'text/yaml; charset=utf-8' }));
    const job = await r.start({ ...env, MODE: 'check', CHECK_KEY: `${CHECK_PREFIX}${sha}.yaml`, CHECK_SHA: sha });
    return checkResultOf(await describeJob(r, job), sha, env.CHECK_IMAGE);
  },
  async find(sha) {
    const r = buildRunner()!;
    const image = (await runningTarget()).image;
    const j = (await r.recent(30)).find((x) => x.env.MODE === 'check' && x.env.CHECK_SHA === sha && x.env.CHECK_IMAGE === image);
    return j ? checkResultOf(await describeJob(r, j), sha, image) : null;
  },
});
