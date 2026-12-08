// The quota database and what the stack grants for it: off means no RDS and no new IAM;
// on means one Aurora Serverless v2 PostgreSQL cluster that pauses, reached only through the Data API, in the gateway
// VPC's private subnets with a security group that admits nothing; Data API rights on that cluster only; the pause
// window changed only by the settings function; the member and decision write routes.
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ConsoleStack, type ConsoleStackProps } from '../lib/console-stack';

const ACCT = '111111111111', REGION = 'us-east-1', VPC = 'vpc-0gateway';
const base: ConsoleStackProps = {
  env: { account: ACCT, region: REGION }, gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway',
  gatewayPublicUrl: 'https://gw.example.com', cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins',
  viewerGroupName: 'console-viewers', adminEmail: 'admin@example.com', onboarding: true, gatewayVersion: '2.1.309',
};
const lookup = { vpcId: VPC, vpcCidrBlock: '10.30.0.0/16', ownerAccountId: ACCT, availabilityZones: [], subnetGroups: [
  { name: 'public', type: 'Public', subnets: [
    { subnetId: 'subnet-pub-a', cidr: '10.30.0.0/24', availabilityZone: 'us-east-1a', routeTableId: 'rtb-pub-a' },
    { subnetId: 'subnet-pub-b', cidr: '10.30.1.0/24', availabilityZone: 'us-east-1b', routeTableId: 'rtb-pub-b' }] },
  { name: 'private', type: 'Isolated', subnets: [
    { subnetId: 'subnet-prv-a', cidr: '10.30.2.0/24', availabilityZone: 'us-east-1a', routeTableId: 'rtb-prv-a' },
    { subnetId: 'subnet-prv-b', cidr: '10.30.3.0/24', availabilityZone: 'us-east-1b', routeTableId: 'rtb-prv-b' }] }] };
const ctxKey = `vpc-provider:account=${ACCT}:filter.vpc-id=${VPC}:region=${REGION}:returnAsymmetricSubnets=true`;
const synth = (props: Partial<ConsoleStackProps>) => Template.fromStack(new ConsoleStack(new cdk.App({ context: { [ctxKey]: lookup } }), 'S', { ...base, ...props }));

type Stmt = { Action: string | string[]; Resource: unknown; Effect: string };
const statements = (t: Template): Stmt[] => Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement as Stmt[]);
const actions = (s: Stmt) => ([] as string[]).concat(s.Action);
const policiesOf = (t: Template, rolePrefix: string) => Object.values(t.findResources('AWS::IAM::Policy')).filter((p: any) => JSON.stringify(p.Properties.Roles).includes(rolePrefix)).flatMap((p: any) => p.Properties.PolicyDocument.Statement as Stmt[]);

describe('quota requests off (default)', () => {
  const t = synth({});
  test('no database, no Data API or RDS rights, no member write routes', () => {
    expect(Object.keys(t.findResources('AWS::RDS::DBCluster'))).toHaveLength(0);
    // rds:DescribeDBInstances (the Security page's read of the gateway's database) predates this; nothing new.
    expect(statements(t).flatMap(actions).filter((a) => /^rds-data:|^rds:(Modify|DescribeDBClusters)/.test(a))).toEqual([]);
    const routes = Object.values(t.findResources('AWS::ApiGatewayV2::Route')).map((r: any) => r.Properties.RouteKey);
    expect(routes.filter((k: string) => /\/api\/(me|requests|notifications|settings\/database)/.test(k))).toEqual([]);
    const env = (Object.values(t.findResources('AWS::Lambda::Function')) as any[]).map((f) => f.Properties.Environment?.Variables ?? {});
    expect(env.some((v) => 'CONSOLE_QUOTA_REQUESTS' in v)).toBe(false);
  });
});

describe('quota requests on', () => {
  const t = synth({ quotaRequests: true, gatewayVpcId: VPC });

  test('one Aurora Serverless v2 PostgreSQL 16 cluster that pauses, with the Data API, encrypted, protected and backed up', () => {
    t.resourceCountIs('AWS::RDS::DBCluster', 1);
    t.hasResourceProperties('AWS::RDS::DBCluster', {
      Engine: 'aurora-postgresql', EngineVersion: Match.stringLikeRegexp('^16\\.'),
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 2, SecondsUntilAutoPause: 3600 },
      EnableHttpEndpoint: true, StorageEncrypted: true, DeletionProtection: true, BackupRetentionPeriod: 7,
      ManageMasterUserPassword: true, MasterUsername: 'console_admin', DatabaseName: 'console',
      EnableCloudwatchLogsExports: ['postgresql'], CopyTagsToSnapshot: true,
    });
    t.hasResource('AWS::RDS::DBCluster', { DeletionPolicy: 'Snapshot', UpdateReplacePolicy: 'Snapshot' });
    t.hasResourceProperties('AWS::RDS::DBInstance', { DBInstanceClass: 'db.serverless', PubliclyAccessible: false });
    t.hasResourceProperties('AWS::RDS::DBClusterParameterGroup', { Parameters: { password_encryption: 'scram-sha-256' } });
    // Its PostgreSQL log group is created first with a retention, so no log-retention Lambda.
    t.hasResourceProperties('AWS::RDS::DBCluster', { DBClusterIdentifier: 'claude-gateway-console-quota' });
    t.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/aws/rds/cluster/claude-gateway-console-quota/postgresql', RetentionInDays: 365 });
    expect(Object.keys(t.findResources('Custom::LogRetention'))).toEqual([]);
  });
  test('in the gateway VPC\'s isolated subnets, behind a security group with no rules in or out', () => {
    t.hasResourceProperties('AWS::RDS::DBSubnetGroup', { SubnetIds: ['subnet-prv-a', 'subnet-prv-b'] });
    const sgs = Object.values(t.findResources('AWS::EC2::SecurityGroup')).filter((g: any) => /quota database/.test(g.Properties.GroupDescription));
    expect(sgs).toHaveLength(1);
    expect((sgs[0] as any).Properties.VpcId).toBe(VPC);
    expect((sgs[0] as any).Properties.SecurityGroupIngress).toBeUndefined();
    expect((sgs[0] as any).Properties.SecurityGroupEgress).toEqual([expect.objectContaining({ CidrIp: '255.255.255.255/32' })]);   // CDK's "no outbound" marker
    expect(Object.keys(t.findResources('AWS::EC2::SecurityGroupIngress')).filter((k) => /QuotaDb/.test(k))).toEqual([]);
  });
  test('the API, the refresher and the migration function get Data API rights on this cluster only, and read its secret', () => {
    for (const role of ['ApiFnServiceRole', 'DirectoryRefreshFnServiceRole', 'QuotaDbMigrateFnServiceRole']) {
      const st = policiesOf(t, role);
      const data = st.filter((s) => actions(s).some((a) => a.startsWith('rds-data:')));
      expect(data.length).toBe(1);
      expect(JSON.stringify(data[0].Resource)).toMatch(/QuotaDbCluster/);
      expect(JSON.stringify(data[0].Resource)).not.toContain('"*"');
      const sec = st.filter((s) => actions(s).includes('secretsmanager:GetSecretValue') && JSON.stringify(s.Resource).includes('MasterUserSecret'));
      expect(sec.length).toBe(1);
    }
  });
  test('only the settings function may modify the cluster, and only this cluster', () => {
    const modify = statements(t).filter((s) => actions(s).includes('rds:ModifyDBCluster'));
    expect(modify).toHaveLength(1);
    expect(JSON.stringify(modify[0].Resource)).toMatch(/QuotaDbCluster/);
    expect(JSON.stringify(policiesOf(t, 'QuotaDbSettingsFnServiceRole'))).toContain('rds:ModifyDBCluster');
    expect(JSON.stringify(policiesOf(t, 'ApiFnServiceRole'))).not.toContain('rds:ModifyDBCluster');
    // The API may invoke it.
    expect(policiesOf(t, 'ApiFnServiceRole').some((s) => actions(s).includes('lambda:InvokeFunction') && JSON.stringify(s.Resource).includes('QuotaDbSettingsFn'))).toBe(true);
  });
  test('the schema is applied by a custom resource after the cluster, keyed by the migrations file', () => {
    const cr = Object.entries(t.findResources('AWS::CloudFormation::CustomResource')).find(([k]) => /QuotaDbMigrations/.test(k));
    expect(cr).toBeTruthy();
    const [, res] = cr as [string, any];
    expect(res.Properties).toMatchObject({ Database: 'console', Hash: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(JSON.stringify(res.DependsOn)).toMatch(/QuotaDbCluster/);
  });
  test('the API and the refresher know where the database is', () => {
    const fns = t.findResources('AWS::Lambda::Function');
    for (const id of ['ApiFn', 'DirectoryRefreshFn']) {
      const [, f] = Object.entries(fns).find(([k]) => k.startsWith(id)) as [string, any];
      expect(Object.keys(f.Properties.Environment.Variables)).toEqual(expect.arrayContaining(['CONSOLE_QUOTA_REQUESTS', 'CONSOLE_DB_CLUSTER_ARN', 'CONSOLE_DB_SECRET_ARN', 'CONSOLE_DB_NAME']));
    }
    const [, api] = Object.entries(fns).find(([k]) => k.startsWith('ApiFn')) as [string, any];
    expect(api.Properties.Environment.Variables.CONSOLE_DB_SETTINGS_FN).toBeDefined();
  });
  test('the member and admin write routes exist behind the authorizer', () => {
    const routes = Object.values(t.findResources('AWS::ApiGatewayV2::Route')) as any[];
    const keys = routes.map((r) => r.Properties.RouteKey);
    for (const k of ['POST /api/me/requests', 'POST /api/me/requests/{id}/cancel', 'POST /api/me/notifications/read', 'POST /api/notifications/read', 'PUT /api/settings/database', 'PUT /api/settings/warnings', 'POST /api/requests/{id}/decide', 'POST /api/requests/decide', 'PUT /api/settings/approval-rules']) expect(keys).toContain(k);
    for (const r of routes) expect(r.Properties.AuthorizationType).toBe('JWT');
  });
  test('the refresher can read and write caps on the gateway (month-start reverts): the admin keys and the mTLS client', () => {
    const secretsOf = (role: string) => policiesOf(t, role).filter((x: Stmt) => actions(x).includes('secretsmanager:GetSecretValue')).flatMap((x: Stmt) => ([] as unknown[]).concat(x.Resource)).map((r) => JSON.stringify(r));
    const refresher = secretsOf('DirectoryRefreshFn');
    for (const k of ['admin-read-key', 'admin-write-key', 'admin-mtls-client']) expect(refresher.some((r) => r.includes(`claude-gateway-${k}-*`))).toBe(true);
    const off = synth({ quotaRequests: true, gatewayVpcId: VPC, onboarding: false });
    const without = policiesOf(off, 'DirectoryRefreshFn').filter((x: Stmt) => actions(x).includes('secretsmanager:GetSecretValue')).flatMap((x: Stmt) => ([] as unknown[]).concat(x.Resource)).map((r) => JSON.stringify(r));
    expect(without.some((r) => r.includes('admin-write-key'))).toBe(false);   // no cap writes without people management
  });
  // Code that reads a new column must not run before the migration adds it.
  test('the API and the refresher deploy after the schema migrations', () => {
    const fns = t.findResources('AWS::Lambda::Function');
    const mig = Object.keys(t.findResources('AWS::CloudFormation::CustomResource')).find((k) => k.includes('Migrations'))
      ?? Object.keys(t.findResources('Custom::AWS')).find((k) => k.includes('Migrations'));
    expect(mig).toBeDefined();
    for (const name of ['ApiFn', 'DirectoryRefreshFn']) {
      const [, fn] = Object.entries(fns).find(([k]) => k.startsWith(name)) as [string, any];
      expect({ name, dependsOn: ([] as string[]).concat(fn.DependsOn ?? []).includes(mig!) }).toEqual({ name, dependsOn: true });
    }
  });
  test('no decision or approval-rules route without people management', () => {
    const r = synth({ quotaRequests: true, gatewayVpcId: VPC, onboarding: false });
    const keys = Object.values(r.findResources('AWS::ApiGatewayV2::Route')).map((x: any) => x.Properties.RouteKey);
    expect(keys).not.toContain('POST /api/requests/{id}/decide');
    expect(keys).not.toContain('POST /api/requests/decide');
    expect(keys).not.toContain('PUT /api/settings/approval-rules');
    expect(keys).toContain('POST /api/me/requests');
  });
  test('with an internal gateway, the database uses the private subnets the API runs in', () => {
    const r = synth({ quotaRequests: true, gatewayNetwork: { vpcId: 'vpc-0a1b2c3d', subnetIds: ['subnet-0aaa1111', 'subnet-0bbb2222'], securityGroupId: 'sg-0c0e5011' } });
    r.hasResourceProperties('AWS::RDS::DBSubnetGroup', { SubnetIds: ['subnet-0aaa1111', 'subnet-0bbb2222'] });
  });
  test('max capacity is configurable and checked', () => {
    synth({ quotaRequests: true, gatewayVpcId: VPC, quotaDbMaxAcu: 8 }).hasResourceProperties('AWS::RDS::DBCluster', { ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 8, SecondsUntilAutoPause: 3600 } });
    expect(() => synth({ quotaRequests: true, gatewayVpcId: VPC, quotaDbMaxAcu: 0.5 })).toThrow(/between 1 and 256/);
  });
});
