// gatewayNetwork: with an internal gateway (CONNECTIVITY=internal) the API Lambda runs in the
// gateway's private subnets with the security group the gateway admits on 8443. Nothing is created in the gateway's
// VPC and no rule is added to its group; the other functions stay outside any VPC.
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ConsoleStack, type ConsoleStackProps } from '../lib/console-stack';
const base: ConsoleStackProps = {
  env: { account: '111111111111', region: 'us-east-1' },
  gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway', gatewayPublicUrl: 'https://gw.example.com',
  cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins', viewerGroupName: 'console-viewers',
  adminEmail: 'admin@example.com', onboarding: true,
};
const NET = { vpcId: 'vpc-0a1b2c3d', subnetIds: ['subnet-0aaa1111', 'subnet-0bbb2222'], securityGroupId: 'sg-0c0e5011' };
const synth = (props: Partial<ConsoleStackProps>) => Template.fromStack(new ConsoleStack(new cdk.App(), 'S', { ...base, ...props }));
const fns = (t: Template) => Object.values(t.findResources('AWS::Lambda::Function')) as Array<{ Properties: Record<string, any> }>;
const apiFn = (t: Template) => fns(t).find((f) => f.Properties.Environment?.Variables?.GATEWAY_STACK_NAME && f.Properties.Timeout === 29)!;
describe('API in the gateway VPC (internal gateway)', () => {
  const t = synth({ gatewayNetwork: NET });
  test('the API Lambda runs in the given private subnets with the Admin Center security group', () => {
    expect(apiFn(t).Properties.VpcConfig).toEqual({ SubnetIds: NET.subnetIds, SecurityGroupIds: [NET.securityGroupId] });
  });
  test('only the API Lambda is in a VPC', () => {
    expect(fns(t).filter((f) => f.Properties.VpcConfig)).toHaveLength(1);
  });
  test('nothing is created in the gateway VPC: no subnets, NAT, security groups or rules', () => {
    for (const type of ['AWS::EC2::Subnet', 'AWS::EC2::NatGateway', 'AWS::EC2::SecurityGroup', 'AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress', 'AWS::EC2::VPCEndpoint']) {
      t.resourceCountIs(type, 0);
    }
  });
  test('the API role can attach to the VPC (the Lambda VPC access managed policy)', () => {
    const roles = Object.values(t.findResources('AWS::IAM::Role')) as Array<{ Properties: Record<string, any> }>;
    const vpcAccess = roles.filter((r) => JSON.stringify(r.Properties.ManagedPolicyArns ?? []).includes('AWSLambdaVPCAccessExecutionRole'));
    expect(vpcAccess).toHaveLength(1);
  });
  test('refused together with fixedEgress, and with IDs that are not IDs', () => {
    expect(() => synth({ gatewayNetwork: NET, fixedEgress: true, gatewayVpcId: NET.vpcId })).toThrow(/fixedEgress is for an internet-facing gateway/);
    expect(() => synth({ gatewayNetwork: { ...NET, subnetIds: [] } })).toThrow(/aren't subnet IDs/);
    expect(() => synth({ gatewayNetwork: { ...NET, securityGroupId: 'console' } })).toThrow(/isn't a security group ID/);
  });
});
describe('without gatewayNetwork (internet-facing gateway)', () => {
  test('no function is in a VPC', () => {
    expect(fns(synth({})).filter((f) => f.Properties.VpcConfig)).toHaveLength(0);
  });
});
