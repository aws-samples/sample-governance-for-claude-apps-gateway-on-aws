// Roll the gateway onto another image: one CloudFormation UpdateStack on the gateway stack, with the template it
// already has (UsePreviousTemplate) and only its ImageTag parameter changed. CloudFormation replaces the task
// definition and updates the ECS service (rolling, all replicas kept up, circuit breaker with rollback) and rolls the
// whole update back if the service doesn't settle. Nothing is synthesized, so no laptop and no CDK are involved.
//
// Runs in the console's deploy function (deployer.ts), never in the API Lambda: whoever may call UpdateStack on the
// gateway stack can submit any template, and CloudFormation runs it with the stack's service role (the CDK execution
// role). The API Lambda may only invoke this function, which takes a tag and nothing else. On the local dev server
// (managed editing, laptop credentials) the API calls it in-process.
import { DescribeStacksCommand, UpdateStackCommand, type CloudFormationClient, type Parameter } from '@aws-sdk/client-cloudformation';
import { DescribeImagesCommand, type ECRClient } from '@aws-sdk/client-ecr';

/** Docker tag rules, the same pattern the gateway stack's ImageTag parameter allows. */
export const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** ClientRequestToken of a console deploy: CloudFormation stamps it on every event of that update. */
export const TOKEN_PREFIX = 'console-deploy-';
export const TOKEN_RE = /^console-deploy-[A-Za-z0-9-]{1,100}$/;
export const IMAGE_PARAM = 'ImageTag';
export const IN_PROGRESS = /_IN_PROGRESS$/;
/** Capabilities the gateway stack was deployed with (it has IAM resources; CDK always passes all three). */
const CAPABILITIES = ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'] as const;

export interface RollInput { tag: string; token: string }
export type RollResult =
  | { ok: true; stackId: string; from: string | null; to: string; token: string }
  | { ok: false; error: 'bad_tag' | 'bad_token' | 'no_image' | 'no_stack' | 'busy' | 'not_parameterized' | 'already_running' | 'failed'; message: string; stackStatus?: string };

export async function rollImage(input: RollInput, c: { cfn: CloudFormationClient; ecr: ECRClient }, where: { stackName: string; repo: string }): Promise<RollResult> {
  const { tag, token } = input;
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) return { ok: false, error: 'bad_tag', message: 'That isn\'t an image tag.' };
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { ok: false, error: 'bad_token', message: 'Missing deploy token.' };
  try { await c.ecr.send(new DescribeImagesCommand({ repositoryName: where.repo, imageIds: [{ imageTag: tag }] })); }
  catch (e) {
    if (/ImageNotFound|RepositoryNotFound/.test((e as Error).name)) return { ok: false, error: 'no_image', message: `There's no image ${tag} in the ${where.repo} repository. Build it first.` };
    throw e;
  }
  const stack = (await c.cfn.send(new DescribeStacksCommand({ StackName: where.stackName })).catch((e: Error) => {
    if (/does not exist/.test(e.message)) return { Stacks: [] };
    throw e;
  })).Stacks?.[0];
  if (!stack) return { ok: false, error: 'no_stack', message: `Stack ${where.stackName} not found.` };
  const status = stack.StackStatus ?? '';
  if (IN_PROGRESS.test(status)) return { ok: false, error: 'busy', message: `The gateway stack is ${status.toLowerCase().replace(/_/g, ' ')}. Wait until it finishes.`, stackStatus: status };
  if (/^(UPDATE_ROLLBACK_FAILED|ROLLBACK_COMPLETE|ROLLBACK_FAILED|DELETE_|CREATE_FAILED)/.test(status)) return { ok: false, error: 'failed', message: `The gateway stack is ${status}; fix it in CloudFormation before deploying.`, stackStatus: status };
  const params = stack.Parameters ?? [];
  const current = params.find((p) => p.ParameterKey === IMAGE_PARAM);
  if (!current) return { ok: false, error: 'not_parameterized', message: 'The gateway stack has no ImageTag parameter yet. Deploy the gateway stack once from a laptop (cdk deploy) to add it.' };
  if (current.ParameterValue === tag) return { ok: false, error: 'already_running', message: `${tag} is already the deployed image.` };
  // Every other parameter keeps its value (BootstrapVersion and any added later).
  const next: Parameter[] = params.map((p) => (p.ParameterKey === IMAGE_PARAM ? { ParameterKey: IMAGE_PARAM, ParameterValue: tag } : { ParameterKey: p.ParameterKey, UsePreviousValue: true }));
  try {
    const r = await c.cfn.send(new UpdateStackCommand({ StackName: where.stackName, UsePreviousTemplate: true, Parameters: next, Capabilities: [...CAPABILITIES], ClientRequestToken: token }));
    return { ok: true, stackId: r.StackId ?? stack.StackId ?? where.stackName, from: current.ParameterValue ?? null, to: tag, token };
  } catch (e) {
    const m = (e as Error).message ?? '';
    if (/No updates are to be performed/.test(m)) return { ok: false, error: 'already_running', message: `${tag} is already the deployed image.` };
    if (/is in [A-Z_]+_IN_PROGRESS state/.test(m)) return { ok: false, error: 'busy', message: 'The gateway stack is being updated. Wait until it finishes.' };
    throw e;
  }
}
