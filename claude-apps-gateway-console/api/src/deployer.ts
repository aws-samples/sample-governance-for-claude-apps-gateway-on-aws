// The console's deploy function (Lambda): rolls the gateway onto one image tag (core/rollImage.ts) and does nothing
// else. Its role may call UpdateStack on the gateway stack, which is why it's a function of its own: only the API
// Lambda's role may invoke it (console-stack.ts, grantInvoke), with { tag, token }. Every call is logged.
//
// `token` is not a credential. It is the deploy's id (console-deploy-<epoch ms>-<8 hex>, made by core/deploys.ts),
// passed to UpdateStack as its ClientRequestToken: CloudFormation stamps it on every event of the update (the
// console's Events tab shows it), the Admin Center names the deploy's record after it, and a repeated request with it
// is a retry of the same update. Who may deploy is decided by IAM, so the log line keeps it as `deployId` to tie the
// call to the stack's events.
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { ECRClient } from '@aws-sdk/client-ecr';
import { rollImage, type RollInput, type RollResult } from './core/rollImage.js';
const cfn = new CloudFormationClient({});
const ecr = new ECRClient({});
export async function handler(event: Partial<RollInput> & { by?: string }): Promise<RollResult> {
  const stackName = process.env.GATEWAY_STACK_NAME ?? 'ClaudeGatewayStack';
  const repo = process.env.GATEWAY_REPO ?? 'claude-gateway';
  const deployId = String(event.token ?? '');
  const r = await rollImage({ tag: String(event.tag ?? ''), token: deployId }, { cfn, ecr }, { stackName, repo });
  const { token: _same, ...outcome } = r as RollResult & { token?: string };
  void _same; // the same deployId, already on the line
  console.log(JSON.stringify({ evt: 'console.deploy.roll', at: new Date().toISOString(), by: typeof event.by === 'string' ? event.by.slice(0, 200) : null, tag: event.tag ?? null, deployId: deployId || null, ...outcome }));
  return r;
}
