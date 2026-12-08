// The admin seat's invitation: the custom resource is told which function is the console's
// branded email trigger, may read the pool to see whether it's attached, and reports a deferred invitation to
// scripts/deploy.sh through the AdminInvitePending output.
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ConsoleStack, type ConsoleStackProps } from '../lib/console-stack';
const ACCT = '111111111111', REGION = 'us-east-1';
const base: ConsoleStackProps = {
  env: { account: ACCT, region: REGION },
  gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway', gatewayPublicUrl: 'https://gw.example.com/',
  cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins', viewerGroupName: 'console-viewers',
  adminEmail: 'Admin@Example.com', onboarding: true,
};
const t = Template.fromStack(new ConsoleStack(new cdk.App(), 'S', base));
const logicalId = (type: string, pred: (r: any) => boolean) => Object.entries(t.findResources(type)).find(([, r]) => pred(r))![0];

describe('admin seat invitation wiring', () => {
  const seat = Object.values(t.findResources('Custom::ConsoleAdmin'))[0] as any;
  const msgFnId = logicalId('AWS::Lambda::Function', (r) => r.Properties.Description === 'Branded Cognito emails for the Claude gateway pool');
  const seatFnId = logicalId('AWS::Lambda::Function', (r) => r.Properties.Description === 'Admin Center: sets the admin (custom resource)');

  test('the seat gets the pool, group, lowercased email and the CustomMessage function ARN', () => {
    expect(seat.Properties).toMatchObject({ UserPoolId: 'us-east-1_TEST', GroupName: 'console-admins', AdminEmail: 'admin@example.com' });
    expect(seat.Properties.InviteMessageFunctionArn).toEqual({ 'Fn::GetAtt': [msgFnId, 'Arn'] });
  });

  test('the seat function may describe the gateway pool (and nothing wider)', () => {
    const roleRef = (t.findResources('AWS::Lambda::Function')[seatFnId] as any).Properties.Role['Fn::GetAtt'][0];
    const stmts = (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
      .filter((p) => p.Properties.Roles?.some((r: any) => r.Ref === roleRef))
      .flatMap((p) => p.Properties.PolicyDocument.Statement as any[]);
    const s = stmts.find((x) => [x.Action].flat().includes('cognito-idp:DescribeUserPool'));
    expect(s).toBeDefined();
    expect(JSON.stringify(s.Resource)).toContain('userpool/us-east-1_TEST');
    expect([s.Resource].flat()).toHaveLength(1);
  });

  test('AdminInvitePending output reads the seat\'s InviteToken', () => {
    const seatId = Object.keys(t.findResources('Custom::ConsoleAdmin'))[0];
    t.hasOutput('AdminInvitePending', { Value: { 'Fn::GetAtt': [seatId, 'InviteToken'] } });
  });
});
