// Custom resource: Bedrock model invocation logging, metadata only, into the Admin Center's
// log group (CONSOLE_INVOCATION_LOGS, on by default). The records give the tokens of each gateway request (core/requests.ts).
//
// The setting is one per account and Region, shared with anything else that uses Bedrock there. So:
// - Create and Update turn it on only when it is off or already ours (pointing at our log group). Someone else's
//   configuration is never replaced. The deploy goes on and the Status attribute (the
//   stack's InvocationLogging output) says what was kept; a person's page says why it shows no tokens.
// - Every data delivery is off (text, image, embedding, video, audio): records carry token counts, model, Region and
//   the calling role, never a prompt or a response.
// - Delete turns it off only while it still points at our log group.
import { BedrockClient, DeleteModelInvocationLoggingConfigurationCommand, GetModelInvocationLoggingConfigurationCommand,
  PutModelInvocationLoggingConfigurationCommand, type LoggingConfig } from '@aws-sdk/client-bedrock';

interface Props { LogGroupName: string; RoleArn: string; /** Changes on every deploy.sh run, so each deploy checks again. */ Check?: string }
export interface CfnEvent { RequestType: 'Create' | 'Update' | 'Delete'; PhysicalResourceId?: string; ResourceProperties: Props & Record<string, unknown>; OldResourceProperties?: Partial<Props> }
export interface Deps { bedrock: Pick<BedrockClient, 'send'>; sleep: (ms: number) => Promise<void> }
export const PHYSICAL_ID = 'bedrock-model-invocation-logging';
/** A new role can take a few seconds before Bedrock may assume it (6 tries in the 2026-12-01 check). */
const PUT_TRIES = 18, PUT_WAIT_MS = 5_000;

export const metadataOnly = (p: Props): LoggingConfig => ({
  cloudWatchConfig: { logGroupName: p.LogGroupName, roleArn: p.RoleArn },
  textDataDeliveryEnabled: false, imageDataDeliveryEnabled: false, embeddingDataDeliveryEnabled: false,
  videoDataDeliveryEnabled: false, audioDataDeliveryEnabled: false,
});
/** What is configured, in words for a deploy error. */
export function describeConfig(c: LoggingConfig): string {
  const where = [c.cloudWatchConfig?.logGroupName && `CloudWatch log group ${c.cloudWatchConfig.logGroupName}`, c.s3Config?.bucketName && `S3 bucket ${c.s3Config.bucketName}`].filter(Boolean);
  return where.length ? where.join(' and ') : 'a destination this function can\'t read';
}
export const isOurs = (c: LoggingConfig | undefined, groups: Array<string | undefined>): boolean =>
  !!c && !c.s3Config?.bucketName && !!c.cloudWatchConfig?.logGroupName && groups.includes(c.cloudWatchConfig.logGroupName);

/** Lambda calls handler(event, context): the second argument is Lambda's context, never deps. */
export const handler = (event: CfnEvent) => run(event, { bedrock: new BedrockClient({}), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
export async function run(event: CfnEvent, deps: Deps): Promise<{ PhysicalResourceId: string; Data?: Record<string, string> }> {
  const p = event.ResourceProperties;
  const ours = [p.LogGroupName, event.OldResourceProperties?.LogGroupName];
  const current = (await deps.bedrock.send(new GetModelInvocationLoggingConfigurationCommand({}))).loggingConfig;
  const log = (evt: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ evt: `console.invocation_logging.${evt}`, request: event.RequestType, ...extra }));

  if (event.RequestType === 'Delete') {
    if (isOurs(current, ours)) {
      await deps.bedrock.send(new DeleteModelInvocationLoggingConfigurationCommand({}));
      log('off', { logGroup: current!.cloudWatchConfig!.logGroupName });
    } else log('left', { configured: current ? describeConfig(current) : 'off' });
    return { PhysicalResourceId: event.PhysicalResourceId ?? PHYSICAL_ID };
  }

  if (current && !isOurs(current, ours)) {
    // Someone else's, shared by every Bedrock caller in the account and Region: left exactly as it is.
    const status = `kept: ${describeConfig(current)}`;
    log('kept', { configured: describeConfig(current) });
    return { PhysicalResourceId: PHYSICAL_ID, Data: { LogGroupName: p.LogGroupName, Status: status } };
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.bedrock.send(new PutModelInvocationLoggingConfigurationCommand({ loggingConfig: metadataOnly(p) }));
      break;
    } catch (e) {
      const err = e as Error;
      // Bedrock checks it can assume the role and write to the group; a role created moments ago fails that check.
      const settling = err.name === 'ValidationException' || err.name === 'AccessDeniedException';
      log('put_failed', { attempt, error: err.name, message: err.message });
      if (!settling || attempt >= PUT_TRIES) throw e;
      await deps.sleep(PUT_WAIT_MS);
    }
  }
  log('on', { logGroup: p.LogGroupName });
  return { PhysicalResourceId: PHYSICAL_ID, Data: { LogGroupName: p.LogGroupName, Status: 'on' } };
}
