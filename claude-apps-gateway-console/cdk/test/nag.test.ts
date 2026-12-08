// cdk-nag (AwsSolutions pack) on every configuration of the stack: any finding without a reason in lib/nag.ts fails.
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { ConsoleStack, type ConsoleStackProps } from '../lib/console-stack';
import { addNagSuppressions } from '../lib/nag';
const ACCT = '111111111111', REGION = 'us-east-1', VPC = 'vpc-0gateway';
const base: ConsoleStackProps = {
  env: { account: ACCT, region: REGION }, gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway',
  gatewayPublicUrl: 'https://gw.example.com', cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins',
  viewerGroupName: 'console-viewers', adminEmail: 'admin@example.com', onboarding: true, managedEditing: true, gatewayVersion: '2.1.309',
  configBucketName: 'claude-gateway-console-config-111111111111',
};
// Vpc.fromLookup's recorded answer for fixedEgress (same shape as test/fixed-egress.test.ts).
const lookup = { vpcId: VPC, vpcCidrBlock: '10.30.0.0/16', ownerAccountId: ACCT, availabilityZones: [], subnetGroups: [
  { name: 'public', type: 'Public', subnets: [
    { subnetId: 'subnet-pub-a', cidr: '10.30.0.0/24', availabilityZone: 'us-east-1a', routeTableId: 'rtb-pub-a' },
    { subnetId: 'subnet-pub-b', cidr: '10.30.1.0/24', availabilityZone: 'us-east-1b', routeTableId: 'rtb-pub-b' }] },
  { name: 'private', type: 'Isolated', subnets: [
    { subnetId: 'subnet-prv-a', cidr: '10.30.2.0/24', availabilityZone: 'us-east-1a', routeTableId: 'rtb-prv-a' },
    { subnetId: 'subnet-prv-b', cidr: '10.30.3.0/24', availabilityZone: 'us-east-1b', routeTableId: 'rtb-prv-b' }] }] };
const ctxKey = `vpc-provider:account=${ACCT}:filter.vpc-id=${VPC}:region=${REGION}:returnAsymmetricSubnets=true`;
const VARIANTS: Record<string, Partial<ConsoleStackProps>> = {
  'people and managed editing': {},
  'read-only, own config bucket': { onboarding: false, managedEditing: false, configBucketName: undefined, gatewayVersion: undefined },
  'internal gateway (API in its VPC)': { gatewayNetwork: { vpcId: 'vpc-0a1b2c3d', subnetIds: ['subnet-0aaa1111', 'subnet-0bbb2222'], securityGroupId: 'sg-0c0e5011' } },
  'custom domain': { domainName: 'admin.example.com', certArn: `arn:aws:acm:us-east-1:${ACCT}:certificate/abc`, zoneId: 'Z123', zoneName: 'example.com' },
  'fixed egress': { fixedEgress: true, gatewayVpcId: VPC },
  'quota requests': { quotaRequests: true, gatewayVpcId: VPC },
  'invocation logs': { invocationLogs: true },
  'quota requests, internal gateway': { quotaRequests: true, gatewayNetwork: { vpcId: 'vpc-0a1b2c3d', subnetIds: ['subnet-0aaa1111', 'subnet-0bbb2222'], securityGroupId: 'sg-0c0e5011' } },
};
describe('cdk-nag AwsSolutions', () => {
  for (const [name, over] of Object.entries(VARIANTS)) {
    test(`${name}: every finding has a reason`, () => {
      const app = new cdk.App({ context: { [ctxKey]: lookup } });
      const props = { ...base, ...over };
      const stack = new ConsoleStack(app, 'S', props);
      addNagSuppressions(stack, { customDomain: !!props.domainName });
      cdk.Aspects.of(app).add(new AwsSolutionsChecks());
      const a = Annotations.fromStack(stack);
      const show = (xs: ReturnType<typeof a.findError>) => xs.map((x) => `${x.id}: ${String(x.entry.data).split('\n')[0]}`);
      expect(show(a.findError('*', Match.stringLikeRegexp('AwsSolutions-.*')))).toEqual([]);
      expect(show(a.findWarning('*', Match.stringLikeRegexp('(AwsSolutions|CdkNagValidationFailure).*')))).toEqual([]);
    });
  }
});
