// The shared Cognito directory copy (api/src/core/directory.ts): its own unversioned bucket, the per-group read, the
// lease, and the 4-minute refresh. All additive to the existing stack.
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ConsoleStack, type ConsoleStackProps } from '../lib/console-stack';

const BASE: ConsoleStackProps = {
  env: { account: '111111111111', region: 'us-east-1' },
  gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway', gatewayPublicUrl: 'https://gw.example.com/',
  cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins', viewerGroupName: 'console-viewers',
  adminEmail: 'admin@example.com', onboarding: true,
};
const template = () => Template.fromStack(new ConsoleStack(new cdk.App(), 'T', BASE));
const statements = (t: Template) => Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } } }).Properties.PolicyDocument.Statement);
const actions = (s: { Action: string | string[] }) => (Array.isArray(s.Action) ? s.Action : [s.Action]);
type Stmt = { Action: string | string[]; Resource: unknown };
/** The statements of the default policy on the role whose logical id starts with `role`. */
const policyOf = (t: Template, role: string): Stmt[] => Object.values(t.findResources('AWS::IAM::Policy'))
  .filter((p) => JSON.stringify((p as { Properties: { Roles: unknown } }).Properties.Roles).includes(`"${role}`))
  .flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: Stmt[] } } }).Properties.PolicyDocument.Statement);

describe('directory copy', () => {
  const t = template();
  test('the API gets DIRECTORY_S3_URI pointing at a bucket of its own, unversioned and private', () => {
    t.hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: Match.objectLike({ DIRECTORY_S3_URI: Match.anyValue(), CONFIG_S3_URI: Match.anyValue() }) } });
    const buckets = t.findResources('AWS::S3::Bucket');
    const dir = Object.entries(buckets).find(([id]) => id.startsWith('DirectoryBucket'));
    expect(dir).toBeTruthy();
    expect((dir![1] as { Properties: Record<string, unknown> }).Properties.VersioningConfiguration).toBeUndefined();
    expect((dir![1] as { Properties: { PublicAccessBlockConfiguration: Record<string, boolean> } }).Properties.PublicAccessBlockConfiguration).toMatchObject({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
  });
  test('read per group: ListUsersInGroup is allowed on the pool, next to the reads it already had', () => {
    const s = statements(t).find((x) => actions(x).includes('cognito-idp:ListUsersInGroup') && actions(x).includes('cognito-idp:ListGroups'));
    expect(s).toBeTruthy();
  });
  /** One function's statements on the directory bucket: [actions, which key] in policy order. */
  const bucketAccess = (role: string) => policyOf(t, role).filter((x) => actions(x).some((a) => a.startsWith('s3:')) && JSON.stringify(x.Resource).includes('DirectoryBucket'))
    .map((x) => [actions(x).sort(), JSON.stringify(x.Resource).match(/\/(directory\.(json|lock)|queries\/\*|telemetry\/\*)/)?.[1] ?? 'bucket']);
  test('the API: the copy, the lease, ListBucket on that bucket alone, the long-query records and the telemetry days', () => {
    expect(bucketAccess('ApiFnServiceRole')).toEqual([
      [['s3:GetObject', 's3:PutObject'], 'directory.json'],
      [['s3:DeleteObject', 's3:GetObject', 's3:PutObject'], 'directory.lock'],
      // without it a missing key is 403 AccessDenied, not 404: the first deploy failed People on exactly that
      [['s3:ListBucket'], 'bucket'],
      [['s3:GetObject', 's3:PutObject'], 'queries/*'],
      // finished days of the telemetry lists (written once; no delete)
      [['s3:GetObject', 's3:PutObject'], 'telemetry/*'],
    ]);
    const list = policyOf(t, 'ApiFnServiceRole').find((x) => actions(x).includes('s3:ListBucket') && JSON.stringify(x.Resource).includes('DirectoryBucket'))!;
    expect(JSON.stringify(list.Resource)).not.toMatch(/\/\*|claude-gateway-console-config/);
  });
  test('the refresher: 5 minutes, its own reads of Cognito, the copy, and the telemetry days, and nothing else', () => {
    const fns = t.findResources('AWS::Lambda::Function');
    const [, refresher] = Object.entries(fns).find(([id]) => id.startsWith('DirectoryRefreshFn'))!;
    expect((refresher as { Properties: Record<string, unknown> }).Properties).toMatchObject({ Timeout: 300, MemorySize: 1024 });
    expect(bucketAccess('DirectoryRefreshFnServiceRole')).toEqual([
      [['s3:GetObject', 's3:PutObject'], 'directory.json'],
      [['s3:DeleteObject', 's3:GetObject', 's3:PutObject'], 'directory.lock'],
      [['s3:ListBucket'], 'bucket'],
      [['s3:GetObject', 's3:PutObject'], 'telemetry/*'],
    ]);
    expect(policyOf(t, 'DirectoryRefreshFnServiceRole').flatMap(actions).sort()).toEqual(['cloudwatch:GetMetricData', 'cloudwatch:ListMetrics', 'cognito-idp:ListGroups', 'cognito-idp:ListUsers', 'cognito-idp:ListUsersInGroup', 's3:DeleteObject', 's3:GetObject', 's3:GetObject', 's3:GetObject', 's3:ListBucket', 's3:PutObject', 's3:PutObject', 's3:PutObject']);
    // Lambda doesn't retry a failed async ask; the next schedule run asks again
    t.hasResourceProperties('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 0 });
  });
  test('the API has a full vCPU (1,769 MB) and still 29 s', () => {
    const [, api] = Object.entries(t.findResources('AWS::Lambda::Function')).find(([id]) => id.startsWith('ApiFn'))!;
    expect((api as { Properties: Record<string, unknown> }).Properties).toMatchObject({ MemorySize: 1769, Timeout: 29 });
  });
  test('the API knows the refresher and may only invoke it', () => {
    t.hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: Match.objectLike({ DIRECTORY_REFRESH_FN: { Ref: Match.stringLikeRegexp('^DirectoryRefreshFn') } }) } });
    const inv = policyOf(t, 'ApiFnServiceRole').filter((x) => actions(x).includes('lambda:InvokeFunction'));
    expect(inv).toHaveLength(1);
    expect(JSON.stringify(inv[0].Resource)).toMatch(/DirectoryRefreshFn/);
  });
  test('a 4-minute EventBridge schedule invokes the refresher (not the API), without retries', () => {
    const rules = Object.values(t.findResources('AWS::Events::Rule')) as Array<{ Properties: { ScheduleExpression?: string; Targets: Array<{ Arn: unknown; RetryPolicy: unknown }> } }>;
    const r = rules.find((x) => x.Properties.ScheduleExpression === 'rate(4 minutes)')!;
    expect(JSON.stringify(r.Properties.Targets[0].Arn)).toMatch(/DirectoryRefreshFn/);
    expect(r.Properties.Targets[0].RetryPolicy).toEqual({ MaximumRetryAttempts: 0 });
  });
  test('query records expire after a day', () => {
    t.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ Prefix: 'queries/', ExpirationInDays: 1, Status: 'Enabled' })]) } });
  });
  test('telemetry days expire after 70 days (ranges reach back 60)', () => {
    t.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ Prefix: 'telemetry/', ExpirationInDays: 70, Status: 'Enabled' })]) } });
  });
});
