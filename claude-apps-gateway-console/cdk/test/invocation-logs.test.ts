// Bedrock model invocation logging (metadata only) for the tokens of each request, on by
// default: off (invocationLogs: false) means nothing new; on means one log group kept 3 months, a role only Bedrock in this account and Region may assume, which
// may write only Bedrock's stream in that group, and the API reading that group (queries only).
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ConsoleStack, type ConsoleStackProps } from '../lib/console-stack';
const ACCT = '111111111111', REGION = 'us-east-1';
const base: ConsoleStackProps = {
  env: { account: ACCT, region: REGION }, gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway',
  gatewayPublicUrl: 'https://gw.example.com', cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins',
  viewerGroupName: 'console-viewers', adminEmail: 'admin@example.com', onboarding: true,
};
const synth = (props: Partial<ConsoleStackProps>) => Template.fromStack(new ConsoleStack(new cdk.App(), 'S', { ...base, ...props }));
type Stmt = { Action: string | string[]; Resource: unknown; Effect: string; Condition?: unknown };
const GROUP = '/claude-gateway/bedrock-invocations', GROUP_ARN = `arn:aws:logs:${REGION}:${ACCT}:log-group:${GROUP}`;
const statements = (t: Template): Stmt[] => Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement as Stmt[]);
const actions = (s: Stmt) => ([] as string[]).concat(s.Action);
describe('invocation logs off (invocationLogs: false)', () => {
  const t = synth({ invocationLogs: false });
  test('no setting, no group, no Bedrock logging rights', () => {
    expect(Object.keys(t.findResources('Custom::BedrockInvocationLogging'))).toHaveLength(0);
    expect(JSON.stringify(t.findResources('AWS::Logs::LogGroup'))).not.toContain('bedrock-invocations');
    expect(statements(t).flatMap(actions).filter((a) => /^bedrock:(Put|Delete)ModelInvocationLoggingConfiguration$/.test(a))).toEqual([]);
    expect(JSON.stringify(t.findResources('AWS::Lambda::Function'))).not.toContain('BEDROCK_INVOCATION_LOG_GROUP');
    expect(Object.keys(t.findOutputs('InvocationLogging'))).toEqual([]);
  });
});
describe('invocation logs on by default', () => {
  test('a stack without the prop has the setting, and says what happened in the InvocationLogging output', () => {
    const t = synth({});
    expect(Object.keys(t.findResources('Custom::BedrockInvocationLogging'))).toHaveLength(1);
    const out = Object.values(t.findOutputs('InvocationLogging')) as any[];
    expect(out).toHaveLength(1);
    expect(JSON.stringify(out[0].Value)).toMatch(/InvocationLogsSetting.*Status/);
  });
  test('a check value that changes per deploy reaches the setting, so every deploy checks again', () => {
    const t = synth({ invocationLogsCheck: '20261201T230000Z' });
    const settings = Object.values(t.findResources('Custom::BedrockInvocationLogging')) as any[];
    expect(settings[0].Properties.Check).toBe('20261201T230000Z');
    expect((Object.values(synth({}).findResources('Custom::BedrockInvocationLogging'))[0] as any).Properties.Check).toBeUndefined();
  });
});
// Client events (Platform › Insights): the API may query the gateway's client-events group.
describe('client events', () => {
  test('the API is told the group and may query it, nothing else', () => {
    const t = synth({});
    const arn = `arn:aws:logs:${REGION}:${ACCT}:log-group:/claude-gateway/client-events`;
    const fns = Object.values(t.findResources('AWS::Lambda::Function')) as any[];
    expect(fns.filter((f) => f.Properties.Environment?.Variables?.CLIENT_EVENTS_LOG_GROUP === '/claude-gateway/client-events')).toHaveLength(1);
    const on = statements(t).filter((st) => JSON.stringify(st.Resource).includes(`${arn}"`) || JSON.stringify(st.Resource).includes(`${arn}:*"`));
    expect(on.flatMap(actions).sort()).toEqual(['logs:GetQueryResults', 'logs:StartQuery']);
  });
});
describe('invocation logs on', () => {
  const t = synth({ invocationLogs: true });
  test('one setting, pointing at the stack\'s group (kept 3 months) with the stack\'s role', () => {
    const settings = Object.values(t.findResources('Custom::BedrockInvocationLogging')) as any[];
    expect(settings).toHaveLength(1);
    expect(settings[0].Properties.LogGroupName).toBe(GROUP);
    const groups = Object.values(t.findResources('AWS::Logs::LogGroup')).filter((g: any) => g.Properties.LogGroupName === GROUP) as any[];
    expect(groups).toHaveLength(1);
    expect(groups[0].Properties.RetentionInDays).toBe(90);
    // the setting comes after the role's policy and the group, so Bedrock can write when it's pointed there
    expect(settings[0].DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/^InvocationLogsRole.*Policy/), expect.stringMatching(/^InvocationLogsGroup/)]));
  });
  test('only Bedrock, for this account and Region, may assume the logging role; it may write only Bedrock\'s stream', () => {
    const roles = Object.values(t.findResources('AWS::IAM::Role')).filter((r: any) => /invocation logging/.test(r.Properties.Description ?? '')) as any[];
    expect(roles).toHaveLength(1);
    expect(roles[0].Properties.AssumeRolePolicyDocument.Statement).toEqual([{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'bedrock.amazonaws.com' },
      Condition: { StringEquals: { 'aws:SourceAccount': ACCT }, ArnLike: { 'aws:SourceArn': `arn:aws:bedrock:${REGION}:${ACCT}:*` } } }]);
    const writes = statements(t).filter((s) => actions(s).includes('logs:PutLogEvents') && JSON.stringify(s.Resource).includes(GROUP));
    expect(writes).toEqual([{ Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Effect: 'Allow', Resource: `${GROUP_ARN}:log-stream:aws/bedrock/modelinvocations` }]);
  });
  test('the custom resource passes only that role, only to Bedrock', () => {
    const pass = statements(t).filter((s) => actions(s).includes('iam:PassRole'));
    expect(pass).toHaveLength(1);
    expect(pass[0].Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'bedrock.amazonaws.com' } });
    expect(JSON.stringify(pass[0].Resource)).toMatch(/InvocationLogsRole/);
  });
  test('the API is told the group and may query it, nothing else', () => {
    const fns = Object.values(t.findResources('AWS::Lambda::Function')) as any[];
    expect(fns.filter((f) => f.Properties.Environment?.Variables?.BEDROCK_INVOCATION_LOG_GROUP === GROUP)).toHaveLength(1);
    const onGroup = statements(t).filter((s) => JSON.stringify(s.Resource).includes(`${GROUP_ARN}"`) || JSON.stringify(s.Resource).includes(`${GROUP_ARN}:*"`));
    expect(onGroup.flatMap(actions).sort()).toEqual(['logs:GetQueryResults', 'logs:StartQuery']);
  });
});
