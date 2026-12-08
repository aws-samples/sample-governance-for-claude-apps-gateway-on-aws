// Deploy: roll the gateway onto the image of a saved, built version, from the console, and follow the rollout.
//
// The roll itself is core/rollImage.ts, run by the console's deploy function (CONSOLE_DEPLOY_FN, its own role) or,
// on the local dev server in managed editing, in-process with the laptop's credentials. Progress is read back from
// where it happens, so leaving the page loses nothing and nothing is kept in memory:
//   - CloudFormation: the stack's status and the events of its latest update. A console deploy passes a
//     ClientRequestToken (console-deploy-…) that CloudFormation stamps on every event of that update.
//   - ECS: the service's PRIMARY deployment (new tasks running / desired).
// Each console deploy also leaves a small record (console/deploys/<at>-<token>.json in the config bucket: version,
// from and to tags, who, when), so the page can say who deployed what after the fact. A missing record only loses
// that label; the stack's own events stay the truth.
import { DescribeStackEventsCommand, DescribeStacksCommand, type StackEvent } from '@aws-sdk/client-cloudformation';
import { DescribeServicesCommand } from '@aws-sdk/client-ecs';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { getCtx } from './ctx.js';
import { cached, invalidate, TTL } from './cache.js';
import { HttpError, editMode } from './http.js';
import { history, s3Loc } from './history.js';
import { IMAGE_PARAM, IN_PROGRESS, TOKEN_PREFIX, rollImage, type RollResult } from './rollImage.js';

export const DEPLOY_PREFIX = 'console/deploys/';
export type DeployState = 'in_progress' | 'succeeded' | 'failed';
export type DeployStepName = 'request' | 'taskdef' | 'tasks' | 'finish';
export type DeployStepStatus = 'waiting' | 'running' | 'done' | 'failed' | 'skipped';
export interface DeployStep { name: DeployStepName; label: string; status: DeployStepStatus; detail: string | null }
export interface DeployRecord { token: string; versionId: string; title: string | null; from: string | null; to: string; by: string; at: string }
export interface DeployRun {
  /** The update's ClientRequestToken; console deploys start with console-deploy-. */
  token: string | null; byConsole: boolean; state: DeployState;
  /** Tags before and after. From the console's record; for other updates `to` is the stack's ImageTag now. */
  from: string | null; to: string | null; versionId: string | null; by: string | null;
  startedAt: string; endedAt: string | null;
  /** Why it failed or is rolling back: the first failure CloudFormation reported in this update. */
  message: string | null; rollingBack: boolean;
  steps: DeployStep[];
  tasks: { running: number; desired: number; pending: number; rollout: string | null; taskDefinition: string | null } | null;
}
export interface DeployStatus {
  /** Can this console deploy now (deploy function or dev server, and a stack with the ImageTag parameter)? */
  available: boolean; reason: string | null;
  stack: { name: string; status: string | null; imageTag: string | null; parameterized: boolean; updatedAt: string | null } | null;
  /** The gateway stack's latest update (a console deploy or not); null if it was never updated. */
  latest: DeployRun | null;
  /** Console deploys, newest first. */
  recent: DeployRecord[];
  /** The same roll without the console, from any shell with AWS credentials. */
  manual: string[];
}

const STEP_LABEL: Record<DeployStepName, string> = {
  request: 'Stack update started', taskdef: 'New task definition with this image',
  tasks: 'New tasks start and pass health checks', finish: 'Old tasks stopped, update complete',
};
const iso = (d: Date | undefined) => d?.toISOString() ?? '';

/** The roll as one command (aws CLI), for when the console can't deploy. Needs no CDK and no .env. */
export function manualDeploy(tag: string): string[] {
  const { s } = getCtx();
  return [
    `aws cloudformation update-stack --region ${s.region} --stack-name ${s.gatewayStackName} --use-previous-template \\`,
    '  --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND \\',
    `  --parameters ParameterKey=${IMAGE_PARAM},ParameterValue=${tag} ParameterKey=BootstrapVersion,UsePreviousValue=true`,
    `aws cloudformation wait stack-update-complete --region ${s.region} --stack-name ${s.gatewayStackName}`,
  ];
}

/** Who rolls the image: the deploy function (deployed console) or this process (dev server, managed editing). */
function roller(): 'function' | 'local' | null {
  if (process.env.CONSOLE_DEPLOY_FN) return 'function';
  if (editMode() === 'managed' && !process.env.AWS_LAMBDA_FUNCTION_NAME) return 'local';
  return null;
}

async function stackNow() {
  const { aws, s } = getCtx();
  const st = (await aws.cfn.send(new DescribeStacksCommand({ StackName: s.gatewayStackName }))).Stacks?.[0];
  if (!st) return null;
  const p = st.Parameters?.find((x) => x.ParameterKey === IMAGE_PARAM);
  return { name: s.gatewayStackName, status: st.StackStatus ?? null, imageTag: p?.ParameterValue ?? null, parameterized: !!p, updatedAt: iso(st.LastUpdatedTime ?? st.CreationTime) || null };
}

/** Events of the stack's latest update, oldest first (up to 3 pages back). */
async function latestUpdateEvents(): Promise<StackEvent[]> {
  const { aws, s } = getCtx();
  const out: StackEvent[] = [];
  let token: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await aws.cfn.send(new DescribeStackEventsCommand({ StackName: s.gatewayStackName, NextToken: token }));
    for (const e of r.StackEvents ?? []) {
      out.push(e);
      // Newest first: the stack's own UPDATE_IN_PROGRESS is where the latest update began.
      if (e.LogicalResourceId === s.gatewayStackName && e.ResourceStatus === 'UPDATE_IN_PROGRESS') return out.reverse();
      if (e.LogicalResourceId === s.gatewayStackName && e.ResourceStatus === 'CREATE_IN_PROGRESS') return [];
    }
    token = r.NextToken; if (!token) break;
  }
  return [];
}

/** Pure: an update's events (oldest first) + the stack status + ECS → the run the page shows. */
export function describeRun(events: StackEvent[], stackName: string, stackStatus: string, tasks: DeployRun['tasks'], record: DeployRecord | null, imageTagNow: string | null): DeployRun | null {
  const start = events[0];
  if (!start) return null;
  const token = start.ClientRequestToken ?? null;
  const self = events.filter((e) => e.LogicalResourceId === stackName);
  const last = self.at(-1)?.ResourceStatus ?? stackStatus;
  const rollingBack = /ROLLBACK/.test(last);
  const state: DeployState = IN_PROGRESS.test(stackStatus) ? 'in_progress' : stackStatus === 'UPDATE_COMPLETE' && !rollingBack ? 'succeeded' : 'failed';
  const of = (type: string) => events.filter((e) => e.ResourceType === type);
  const firstFail = events.find((e) => /FAILED$/.test(e.ResourceStatus ?? '') && e.ResourceStatusReason && !/cancelled/i.test(e.ResourceStatusReason));
  const td = of('AWS::ECS::TaskDefinition'), svc = of('AWS::ECS::Service');
  const has = (l: StackEvent[], st: RegExp) => l.some((e) => st.test(e.ResourceStatus ?? ''));
  const step = (name: DeployStepName, status: DeployStepStatus, detail: string | null = null): DeployStep => ({ name, label: STEP_LABEL[name], status, detail });
  // A new image replaces the task definition: CloudFormation reports that as UPDATE_IN_PROGRESS → UPDATE_COMPLETE (the old
  // one is deleted in cleanup), a first deploy as CREATE_*.
  const tdStatus: DeployStepStatus = has(td, /^(CREATE|UPDATE)_FAILED$/) ? 'failed' : has(td, /^(CREATE|UPDATE)_COMPLETE$/) ? 'done' : has(td, /^(CREATE|UPDATE)_IN_PROGRESS$/) ? 'running' : state === 'in_progress' ? 'waiting' : 'skipped';
  const newTd = td.find((e) => /^(CREATE|UPDATE)_COMPLETE$/.test(e.ResourceStatus ?? '') && e.PhysicalResourceId)?.PhysicalResourceId ?? null;
  const svcFailed = has(svc, /^UPDATE_FAILED$/);
  const svcStatus: DeployStepStatus = svcFailed ? 'failed' : has(svc, /^UPDATE_COMPLETE$/) ? 'done' : has(svc, /^UPDATE_IN_PROGRESS$/) ? 'running' : state === 'in_progress' ? 'waiting' : 'skipped';
  // ECS's PRIMARY deployment is the new one only once it runs the new task definition (before that it's the old one).
  const counts = tasks && newTd && tasks.taskDefinition === newTd && tasks.desired > 0;
  const svcDetail = svcStatus === 'running' ? (counts ? `${tasks!.running} of ${tasks!.desired} new tasks running${tasks!.pending ? `, ${tasks!.pending} starting` : ''}` : 'ECS is starting the new deployment')
    : svcFailed ? svc.find((e) => e.ResourceStatus === 'UPDATE_FAILED')?.ResourceStatusReason ?? null : null;
  const finStatus: DeployStepStatus = state === 'succeeded' ? 'done' : rollingBack ? 'failed' : /CLEANUP_IN_PROGRESS/.test(last) ? 'running' : 'waiting';
  const end = self.find((e) => /^(UPDATE_COMPLETE|UPDATE_ROLLBACK_COMPLETE|UPDATE_ROLLBACK_FAILED)$/.test(e.ResourceStatus ?? ''));
  return {
    token, byConsole: !!token?.startsWith(TOKEN_PREFIX), state, rollingBack,
    from: record?.from ?? null, to: record?.to ?? (rollingBack ? null : imageTagNow), versionId: record?.versionId ?? null, by: record?.by ?? null,
    startedAt: iso(start.Timestamp), endedAt: end ? iso(end.Timestamp) : null,
    message: rollingBack ? (firstFail?.ResourceStatusReason ?? self.find((e) => e.ResourceStatusReason)?.ResourceStatusReason ?? 'The update failed.') : null,
    steps: [step('request', 'done', null), step('taskdef', tdStatus), step('tasks', svcStatus, svcDetail), step('finish', finStatus, rollingBack ? (last === 'UPDATE_ROLLBACK_COMPLETE' ? `Rolled back${record?.from ? ` to ${record.from}` : ''}: the previous image keeps running.` : last === 'UPDATE_ROLLBACK_FAILED' ? 'The rollback failed too. Fix the stack in CloudFormation.' : 'Rolling back to the previous image…') : null)],
    tasks,
  };
}

/* ---------- records ---------- */

const recordCache = new Map<string, DeployRecord>();
async function listRecords(n = 10): Promise<DeployRecord[]> {
  const { aws, s } = getCtx();
  const loc = s3Loc(s); if (!loc) return [];
  const keys: string[] = []; let token: string | undefined;
  do {
    const r = await aws.s3.send(new ListObjectsV2Command({ Bucket: loc.Bucket, Prefix: DEPLOY_PREFIX, ContinuationToken: token }));
    for (const o of r.Contents ?? []) if (o.Key?.endsWith('.json')) keys.push(o.Key);
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token && keys.length < 5000);
  const newest = keys.sort().reverse().slice(0, n);
  const out = await Promise.all(newest.map(async (k) => {
    const hit = recordCache.get(k); if (hit) return hit;
    try {
      const r = await aws.s3.send(new GetObjectCommand({ Bucket: loc.Bucket, Key: k }));
      const rec = JSON.parse(await r.Body!.transformToString()) as DeployRecord;
      recordCache.set(k, rec); return rec;
    } catch { return null; }
  }));
  return out.filter((r): r is DeployRecord => !!r);
}

/* ---------- status ---------- */

export async function deployStatus(): Promise<DeployStatus> {
  const { aws, s } = getCtx();
  const who = roller();
  const stack = await stackNow().catch(() => null);
  const reason = !who ? 'Deploying from the Admin Center needs managed editing and the Admin Center\'s deploy function.'
    : !stack ? `Couldn't read the ${s.gatewayStackName} stack.`
    : !stack.parameterized ? 'The gateway stack predates Admin Center deploys (no ImageTag parameter). Deploy the gateway stack once from a laptop (cdk deploy) to add it.'
    : null;
  const [events, svc, recent] = await Promise.all([
    stack ? latestUpdateEvents().catch(() => []) : Promise.resolve([]),
    cached('ecs:service', TTL.short, () => aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] }))).catch(() => null),
    listRecords().catch(() => [] as DeployRecord[]),
  ]);
  // While a deploy runs, read ECS fresh: the cached service is up to 15 s old.
  const live = stack && IN_PROGRESS.test(stack.status ?? '') ? await aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] })).catch(() => svc) : svc;
  const primary = live?.services?.[0]?.deployments?.find((d) => d.status === 'PRIMARY');
  const tasks = primary ? { running: primary.runningCount ?? 0, desired: primary.desiredCount ?? 0, pending: primary.pendingCount ?? 0, rollout: primary.rolloutState ?? null, taskDefinition: primary.taskDefinition ?? null } : null;
  const token = events[0]?.ClientRequestToken ?? null;
  const record = token ? recent.find((r) => r.token === token) ?? null : null;
  const latest = stack ? describeRun(events, s.gatewayStackName, stack.status ?? '', tasks, record, stack.imageTag) : null;
  // Just finished: History, integrity and the running version must say so on their next read, not a minute later.
  if (latest?.endedAt && Date.now() - Date.parse(latest.endedAt) < 120_000) { invalidate('cfg:history'); invalidate('ecs:'); }
  return { available: !reason, reason, stack, latest, recent, manual: manualDeploy('<tag>') };
}

/* ---------- start ---------- */
/**
 * Roll the gateway onto an image of a saved version: `imageTag` when given (any image of that version, such as the
 * build before a rebuild), else the version's default (its newest image on the pinned gateway version). A refused or
 * failed start is audited like a deploy (console.deploy.refused), so the log shows every attempt, not only successes.
 */
export async function startDeploy(versionId: string, by: string, imageTag?: string): Promise<{ status: DeployStatus; record: DeployRecord }> {
  try { return await deploy(versionId, by, imageTag); }
  catch (e) {
    const http = e instanceof HttpError;
    const detail = http ? (typeof e.detail === 'string' ? e.detail : null) : (e as Error).message;
    console.log(JSON.stringify({ evt: 'console.deploy.refused', actor: by, at: new Date().toISOString(), versionId, imageTag: imageTag ?? null, status: http ? e.status : 502, error: http ? e.message : (e as Error).name || 'error', message: detail?.slice(0, 300) ?? null }));
    throw e;
  }
}
async function deploy(versionId: string, by: string, imageTag?: string): Promise<{ status: DeployStatus; record: DeployRecord }> {
  const { aws, s } = getCtx();
  const who = roller();
  if (!who) throw new HttpError(409, 'deploy_unavailable', 'Deploying from the Admin Center needs managed editing and the Admin Center\'s deploy function.');
  invalidate('cfg:history');
  const entry = (await history(aws, s)).entries.find((e) => e.versionId === versionId);
  if (!entry) throw new HttpError(404, 'version_not_found', 'That isn\'t a saved version of gateway.yaml.');
  if (imageTag !== undefined && !entry.images.some((i) => i.tag === imageTag)) throw new HttpError(404, 'image_not_found', `${imageTag} isn't an image of this version.`);
  const tag = imageTag ?? entry.imageTag;
  if (!tag) throw new HttpError(409, 'not_built', entry.images.length ? 'This version has no image on the gateway version the Admin Center is pinned to. Build it, or choose one of its images.' : 'Build this version first: it has no image yet.');
  // A rebuild of the running version (another image of the same config) can be deployed; the image that runs can't.
  if (entry.runningTag === tag) throw new HttpError(409, 'already_running', `${tag} is already running.`);
  const token = `${TOKEN_PREFIX}${Date.now()}-${randomUUID().slice(0, 8)}`;
  let r: RollResult;
  if (who === 'function') {
    const out = await aws.lambda.send(new InvokeCommand({ FunctionName: process.env.CONSOLE_DEPLOY_FN!, Payload: Buffer.from(JSON.stringify({ tag, token, by })) }));
    const text = out.Payload ? Buffer.from(out.Payload).toString('utf8') : '';
    if (out.FunctionError) throw new HttpError(502, 'deploy_failed', `The deploy function failed: ${text.slice(0, 300)}`);
    r = JSON.parse(text) as RollResult;
  } else {
    r = await rollImage({ tag, token }, { cfn: aws.cfn, ecr: aws.ecr }, { stackName: s.gatewayStackName, repo: s.gatewayName });
  }
  if (!r.ok) {
    const status = r.error === 'busy' || r.error === 'already_running' || r.error === 'not_parameterized' || r.error === 'failed' ? 409 : r.error === 'no_image' ? 404 : 400;
    throw new HttpError(status, r.error === 'busy' ? 'deploy_in_progress' : r.error, r.message);
  }
  const record: DeployRecord = { token, versionId, title: entry.saved?.title ?? null, from: r.from, to: r.to, by, at: new Date().toISOString() };
  const loc = s3Loc(s);
  if (loc) {
    await aws.s3.send(new PutObjectCommand({ Bucket: loc.Bucket, Key: `${DEPLOY_PREFIX}${record.at.replace(/[:.]/g, '-')}-${token}.json`, Body: JSON.stringify(record, null, 2), ContentType: 'application/json' }))
      .catch((e) => console.log(JSON.stringify({ evt: 'console.deploy', recordError: (e as Error).message, token })));
  }
  console.log(JSON.stringify({ evt: 'console.deploy', actor: by, at: record.at, versionId, from: r.from, to: r.to, token, via: who }));
  invalidate('ecs:'); invalidate('cfg:history');
  return { status: await deployStatus(), record };
}
