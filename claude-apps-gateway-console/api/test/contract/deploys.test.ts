// Deploy: the one CloudFormation call the console makes (core/rollImage.ts) and how a stack update's events
// become the steps and outcome the page shows (core/deploys.ts describeRun).
import { describe, expect, it } from 'vitest';
import type { StackEvent } from '@aws-sdk/client-cloudformation';
import { rollImage } from '../../src/core/rollImage.js';
import { describeRun } from '../../src/core/deploys.js';

const STACK = 'ClaudeGatewayStack';
type Sent = { name: string; input: Record<string, unknown> };
function clients(o: { status?: string; params?: Array<{ ParameterKey: string; ParameterValue?: string }>; image?: boolean; updateError?: string } = {}) {
  const sent: Sent[] = [];
  const rec = (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => { sent.push({ name: cmd.constructor.name, input: cmd.input }); };
  const cfn = { send: async (cmd: any) => {
    rec(cmd);
    if (cmd.constructor.name === 'DescribeStacksCommand') return { Stacks: [{ StackId: 'arn:stack/ClaudeGatewayStack/1', StackStatus: o.status ?? 'UPDATE_COMPLETE', Parameters: o.params ?? [{ ParameterKey: 'BootstrapVersion', ParameterValue: '/cdk-bootstrap/hnb659fds/version' }, { ParameterKey: 'ImageTag', ParameterValue: '2.1.274-aaaaaaaaaaaa' }] }] };
    if (cmd.constructor.name === 'UpdateStackCommand') { if (o.updateError) throw Object.assign(new Error(o.updateError), { name: 'ValidationError' }); return { StackId: 'arn:stack/ClaudeGatewayStack/1' }; }
    throw new Error('unexpected ' + cmd.constructor.name);
  } };
  const ecr = { send: async (cmd: any) => { rec(cmd); if (o.image === false) throw Object.assign(new Error('not found'), { name: 'ImageNotFoundException' }); return { imageDetails: [{}] }; } };
  return { sent, c: { cfn: cfn as never, ecr: ecr as never } };
}
const where = { stackName: STACK, repo: 'claude-gateway' };
const TOKEN = 'console-deploy-1792260000000-abcd1234';

describe('rollImage', () => {
  it('updates the stack with its deployed template, only ImageTag changed, every other parameter kept', async () => {
    const { sent, c } = clients();
    const r = await rollImage({ tag: '2.1.274-bbbbbbbbbbbb', token: TOKEN }, c, where);
    expect(r).toEqual({ ok: true, stackId: 'arn:stack/ClaudeGatewayStack/1', from: '2.1.274-aaaaaaaaaaaa', to: '2.1.274-bbbbbbbbbbbb', token: TOKEN });
    const up = sent.find((x) => x.name === 'UpdateStackCommand')!.input;
    expect(up).toEqual({
      StackName: STACK, UsePreviousTemplate: true, ClientRequestToken: TOKEN,
      Parameters: [{ ParameterKey: 'BootstrapVersion', UsePreviousValue: true }, { ParameterKey: 'ImageTag', ParameterValue: '2.1.274-bbbbbbbbbbbb' }],
      Capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'],
    });
    // Never a template, a template URL or another service role.
    expect(up).not.toHaveProperty('TemplateBody'); expect(up).not.toHaveProperty('TemplateURL'); expect(up).not.toHaveProperty('RoleARN');
    expect(sent[0]).toEqual({ name: 'DescribeImagesCommand', input: { repositoryName: 'claude-gateway', imageIds: [{ imageTag: '2.1.274-bbbbbbbbbbbb' }] } });
  });
  it('refuses before calling CloudFormation: a bad tag or token, or an image that isn\'t in ECR', async () => {
    for (const [input, error] of [[{ tag: 'x y', token: TOKEN }, 'bad_tag'], [{ tag: '2.1.274-bbbbbbbbbbbb', token: 'nope' }, 'bad_token']] as const) {
      const { sent, c } = clients();
      expect(await rollImage(input, c, where)).toMatchObject({ ok: false, error });
      expect(sent).toEqual([]);
    }
    const { sent, c } = clients({ image: false });
    expect(await rollImage({ tag: '2.1.274-bbbbbbbbbbbb', token: TOKEN }, c, where)).toMatchObject({ ok: false, error: 'no_image' });
    expect(sent.map((x) => x.name)).toEqual(['DescribeImagesCommand']);
  });
  it('one update at a time, nothing to do when it already runs, and a stack without the parameter says how to add it', async () => {
    const busy = clients({ status: 'UPDATE_IN_PROGRESS' });
    expect(await rollImage({ tag: '2.1.274-bbbbbbbbbbbb', token: TOKEN }, busy.c, where)).toMatchObject({ ok: false, error: 'busy' });
    expect(busy.sent.some((x) => x.name === 'UpdateStackCommand')).toBe(false);
    const same = clients();
    expect(await rollImage({ tag: '2.1.274-aaaaaaaaaaaa', token: TOKEN }, same.c, where)).toMatchObject({ ok: false, error: 'already_running' });
    const old = clients({ params: [{ ParameterKey: 'BootstrapVersion', ParameterValue: '/cdk-bootstrap/hnb659fds/version' }] });
    expect(await rollImage({ tag: '2.1.274-bbbbbbbbbbbb', token: TOKEN }, old.c, where)).toMatchObject({ ok: false, error: 'not_parameterized', message: expect.stringContaining('cdk deploy') });
    const stuck = clients({ status: 'UPDATE_ROLLBACK_FAILED' });
    expect(await rollImage({ tag: '2.1.274-bbbbbbbbbbbb', token: TOKEN }, stuck.c, where)).toMatchObject({ ok: false, error: 'failed' });
  });
});

const TD_NEW = 'arn:aws:ecs:us-east-1:1:task-definition/GatewayTaskDef:14';
const ev = (id: string, type: string, status: string, t: number, reason?: string): StackEvent => ({ StackId: 's', EventId: `${id}-${t}`, StackName: STACK, LogicalResourceId: id, ResourceType: type, ResourceStatus: status as never, Timestamp: new Date(Date.UTC(2026, 9, 17, 20, 0, t)), ClientRequestToken: TOKEN, ...(type === 'AWS::ECS::TaskDefinition' ? { PhysicalResourceId: TD_NEW } : {}), ...(reason ? { ResourceStatusReason: reason } : {}) });
const S = 'AWS::CloudFormation::Stack', TD = 'AWS::ECS::TaskDefinition', SVC = 'AWS::ECS::Service';
const record = { token: TOKEN, versionId: 'vNEW', title: 'Add a model', from: '2.1.274-aaaaaaaaaaaa', to: '2.1.274-bbbbbbbbbbbb', by: 'a@b.c', at: '2026-10-17T20:00:00Z' };

describe('describeRun', () => {
  it('in progress: the replaced task definition (UPDATE_* events, as CloudFormation reports it) done, tasks rolling with live counts', () => {
    const events = [ev(STACK, S, 'UPDATE_IN_PROGRESS', 0), ev('TD', TD, 'UPDATE_IN_PROGRESS', 2), ev('TD', TD, 'UPDATE_COMPLETE', 3), ev('Svc', SVC, 'UPDATE_IN_PROGRESS', 4)];
    const r = describeRun(events, STACK, 'UPDATE_IN_PROGRESS', { running: 1, desired: 2, pending: 1, rollout: 'IN_PROGRESS', taskDefinition: TD_NEW }, record, '2.1.274-bbbbbbbbbbbb')!;
    expect(r).toMatchObject({ state: 'in_progress', byConsole: true, from: '2.1.274-aaaaaaaaaaaa', to: '2.1.274-bbbbbbbbbbbb', by: 'a@b.c', versionId: 'vNEW', rollingBack: false, endedAt: null });
    expect(r.steps.map((x) => [x.name, x.status, x.detail])).toEqual([['request', 'done', null], ['taskdef', 'done', null], ['tasks', 'running', '1 of 2 new tasks running, 1 starting'], ['finish', 'waiting', null]]);
    // Until ECS's PRIMARY deployment runs the new task definition, its counts are the old tasks': don't show them.
    const early = describeRun(events, STACK, 'UPDATE_IN_PROGRESS', { running: 2, desired: 2, pending: 0, rollout: 'COMPLETED', taskDefinition: 'arn:aws:ecs:us-east-1:1:task-definition/GatewayTaskDef:13' }, record, null)!;
    expect(early.steps[2]).toMatchObject({ status: 'running', detail: 'ECS is starting the new deployment' });
  });
  it('succeeded: every step done, with when it ended', () => {
    const events = [ev(STACK, S, 'UPDATE_IN_PROGRESS', 0), ev('TD', TD, 'UPDATE_COMPLETE', 3), ev('Svc', SVC, 'UPDATE_COMPLETE', 40), ev(STACK, S, 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 41), ev(STACK, S, 'UPDATE_COMPLETE', 45)];
    const r = describeRun(events, STACK, 'UPDATE_COMPLETE', null, record, '2.1.274-bbbbbbbbbbbb')!;
    expect(r.state).toBe('succeeded');
    expect(r.steps.every((x) => x.status === 'done')).toBe(true);
    expect(r.endedAt).toBe('2026-10-17T20:00:45.000Z');
  });
  it('rolled back: failed, with the first reason CloudFormation gave and the image that keeps running', () => {
    const events = [ev(STACK, S, 'UPDATE_IN_PROGRESS', 0), ev('TD', TD, 'CREATE_COMPLETE', 3), ev('Svc', SVC, 'UPDATE_FAILED', 30, 'Error occurred during operation \'ECS Deployment Circuit Breaker was triggered\'.'),
      ev(STACK, S, 'UPDATE_ROLLBACK_IN_PROGRESS', 31, 'The following resource(s) failed to update: [Svc].'), ev(STACK, S, 'UPDATE_ROLLBACK_COMPLETE', 50)];
    const r = describeRun(events, STACK, 'UPDATE_ROLLBACK_COMPLETE', null, record, '2.1.274-aaaaaaaaaaaa')!;
    expect(r).toMatchObject({ state: 'failed', rollingBack: true, to: '2.1.274-bbbbbbbbbbbb', message: expect.stringContaining('Circuit Breaker') });
    expect(r.steps.find((x) => x.name === 'tasks')!.status).toBe('failed');
    expect(r.steps.find((x) => x.name === 'finish')!.detail).toBe('Rolled back to 2.1.274-aaaaaaaaaaaa: the previous image keeps running.');
  });
  it('an update from outside the console (no token, no record) still reads, with the deployed tag', () => {
    const events = [ev(STACK, S, 'UPDATE_IN_PROGRESS', 0), ev(STACK, S, 'UPDATE_COMPLETE', 9)].map((e) => ({ ...e, ClientRequestToken: undefined }));
    expect(describeRun(events, STACK, 'UPDATE_COMPLETE', null, null, '2.1.274-cccccccccccc')).toMatchObject({ byConsole: false, state: 'succeeded', to: '2.1.274-cccccccccccc', by: null });
    expect(describeRun([], STACK, 'CREATE_COMPLETE', null, null, null)).toBeNull();
  });
});
