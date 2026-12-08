// Bedrock model invocation logging (custom resource): metadata only, never replaces someone
// else's configuration (keeps it and says so, so a default-on setup doesn't fail there), and on delete turns off only its own.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BedrockClient } from '@aws-sdk/client-bedrock';
import { handler, run as runWith, PHYSICAL_ID, type CfnEvent } from '../../src/invocation-logging.js';
type B = Record<string, any>;
const GROUP = '/claude-gateway/bedrock-invocations', ROLE = 'arn:aws:iam::111111111111:role/S-InvocationLogsRole-ABC';
let current: B | undefined;
let putFailures: Error[] = [];
const calls: Array<[string, B]> = [];
const bedrock = { send: vi.fn(async (cmd: any) => {
  const name = cmd.constructor.name.replace(/Command$/, '');
  calls.push([name, cmd.input]);
  if (name === 'GetModelInvocationLoggingConfiguration') return { loggingConfig: current };
  if (name === 'PutModelInvocationLoggingConfiguration') { const f = putFailures.shift(); if (f) throw f; current = cmd.input.loggingConfig; return {}; }
  if (name === 'DeleteModelInvocationLoggingConfiguration') { current = undefined; return {}; }
  throw new Error(name);
}) };
const sleep = vi.fn(async () => {});
const ev = (RequestType: CfnEvent['RequestType'], over: Partial<CfnEvent> = {}): CfnEvent => ({ RequestType, ResourceProperties: { LogGroupName: GROUP, RoleArn: ROLE }, ...(RequestType === 'Create' ? {} : { PhysicalResourceId: PHYSICAL_ID }), ...over });
const err = (name: string, message = name) => Object.assign(new Error(message), { name });
const run = (e: CfnEvent) => runWith(e, { bedrock: bedrock as never, sleep });
beforeEach(() => { current = undefined; putFailures = []; calls.length = 0; sleep.mockClear(); vi.spyOn(console, 'log').mockImplementation(() => {}); });

describe('Bedrock model invocation logging', () => {
  it('called as Lambda calls it, (event, context), it uses its own Bedrock client', async () => {
    const send = vi.spyOn(BedrockClient.prototype, 'send').mockImplementation(((cmd: any) => bedrock.send(cmd)) as never);
    try {
      const context = { functionName: 'InvocationLogsFn', awsRequestId: 'x', getRemainingTimeInMillis: () => 60_000 };
      expect(await (handler as (e: CfnEvent, c: unknown) => Promise<unknown>)(ev('Create'), context)).toEqual({ PhysicalResourceId: PHYSICAL_ID, Data: { LogGroupName: GROUP, Status: 'on' } });
      expect(send).toHaveBeenCalled();
    } finally { send.mockRestore(); }
  });
  it('create: on, to our log group, with every data delivery off', async () => {
    expect(await run(ev('Create'))).toEqual({ PhysicalResourceId: PHYSICAL_ID, Data: { LogGroupName: GROUP, Status: 'on' } });
    expect(current).toEqual({ cloudWatchConfig: { logGroupName: GROUP, roleArn: ROLE }, textDataDeliveryEnabled: false, imageDataDeliveryEnabled: false,
      embeddingDataDeliveryEnabled: false, videoDataDeliveryEnabled: false, audioDataDeliveryEnabled: false });
  });
  it('never replaces a configuration that isn\'t ours: keeps it, the deploy goes on, and Status says what is there', async () => {
    for (const [other, where] of [[{ cloudWatchConfig: { logGroupName: '/security/bedrock', roleArn: 'r' }, textDataDeliveryEnabled: true }, 'CloudWatch log group /security/bedrock'],
      [{ s3Config: { bucketName: 'org-bedrock-logs' } }, 'S3 bucket org-bedrock-logs'],
      [{ cloudWatchConfig: { logGroupName: GROUP, roleArn: 'r' }, s3Config: { bucketName: 'org-bedrock-logs' } }, `CloudWatch log group ${GROUP} and S3 bucket org-bedrock-logs`]] as const) {
      for (const type of ['Create', 'Update'] as const) {
        current = other; calls.length = 0;
        expect(await run(ev(type))).toEqual({ PhysicalResourceId: PHYSICAL_ID, Data: { LogGroupName: GROUP, Status: `kept: ${where}` } });
        expect(calls.map(([n]) => n)).toEqual(['GetModelInvocationLoggingConfiguration']);
        expect(current).toBe(other);
      }
    }
  });
  it('a later deploy, once the other configuration is gone, turns ours on', async () => {
    current = undefined;
    expect(await run(ev('Update', { ResourceProperties: { LogGroupName: GROUP, RoleArn: ROLE, Check: '20261201T230000Z' } }))).toMatchObject({ Data: { Status: 'on' } });
    expect((current as B | undefined)?.cloudWatchConfig.logGroupName).toBe(GROUP);
  });
  it('update: ours (by the new or the old log group) is replaced with metadata only again', async () => {
    current = { cloudWatchConfig: { logGroupName: '/old/bedrock-invocations', roleArn: ROLE }, textDataDeliveryEnabled: true };
    await run(ev('Update', { OldResourceProperties: { LogGroupName: '/old/bedrock-invocations', RoleArn: ROLE } }));
    expect(current).toMatchObject({ cloudWatchConfig: { logGroupName: GROUP }, textDataDeliveryEnabled: false });
  });
  it('waits for a new role to be usable, then gives up on anything else', async () => {
    putFailures = [err('ValidationException', 'Failed to assume role'), err('ValidationException')];
    await run(ev('Create'));
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(current?.cloudWatchConfig.logGroupName).toBe(GROUP);
    current = undefined; putFailures = [err('ThrottlingException')];
    await expect(run(ev('Create'))).rejects.toThrow('ThrottlingException');
  });
  it('delete: turns off only our own configuration', async () => {
    current = { cloudWatchConfig: { logGroupName: GROUP, roleArn: ROLE } };
    expect(await run(ev('Delete'))).toEqual({ PhysicalResourceId: PHYSICAL_ID });
    expect(current).toBeUndefined();
    // someone else's (the create that failed on it rolls back with a delete): left as it is
    const other = { cloudWatchConfig: { logGroupName: '/security/bedrock', roleArn: 'r' } };
    current = other; calls.length = 0;
    await run(ev('Delete'));
    expect(calls.map(([n]) => n)).toEqual(['GetModelInvocationLoggingConfiguration']);
    expect(current).toBe(other);
  });
});
