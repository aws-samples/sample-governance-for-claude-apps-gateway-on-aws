// fixedEgress: the API Lambda's one public IP, for the gateway WAF's admin API allowlist. The console lives in the
// gateway's VPC: two subnets of its own routed through one NAT (in a gateway public subnet) on our Elastic IP. The
// gateway's subnets and route tables are never touched. Off by default: no VPC, AWS's shared egress.
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ConsoleStack, overlaps, topTwoBlocks, type ConsoleStackProps } from '../lib/console-stack';

const ACCT = '111111111111', REGION = 'us-east-1', VPC = 'vpc-0gateway';
const base: ConsoleStackProps = {
  env: { account: ACCT, region: REGION },
  gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway', gatewayPublicUrl: 'https://gw.example.com',
  cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins', viewerGroupName: 'console-viewers',
  adminEmail: 'admin@example.com', onboarding: true,
};
// What `cdk` records for Vpc.fromLookup on the real gateway VPC (shape of cdk.context.json).
const lookup = {
  vpcId: VPC, vpcCidrBlock: '10.30.0.0/16', ownerAccountId: ACCT, availabilityZones: [],
  subnetGroups: [
    { name: 'public', type: 'Public', subnets: [{ subnetId: 'subnet-pub-a', cidr: '10.30.0.0/24', availabilityZone: 'us-east-1a', routeTableId: 'rtb-pub-a' }, { subnetId: 'subnet-pub-b', cidr: '10.30.1.0/24', availabilityZone: 'us-east-1b', routeTableId: 'rtb-pub-b' }] },
    { name: 'private', type: 'Isolated', subnets: [{ subnetId: 'subnet-prv-a', cidr: '10.30.2.0/24', availabilityZone: 'us-east-1a', routeTableId: 'rtb-prv-a' }, { subnetId: 'subnet-prv-b', cidr: '10.30.3.0/24', availabilityZone: 'us-east-1b', routeTableId: 'rtb-prv-b' }] },
  ],
};
const ctxKey = `vpc-provider:account=${ACCT}:filter.vpc-id=${VPC}:region=${REGION}:returnAsymmetricSubnets=true`;
const synth = (props: Partial<ConsoleStackProps>) => Template.fromStack(new ConsoleStack(new cdk.App({ context: { [ctxKey]: lookup } }), 'S', { ...base, ...props }));
const apiFn = (t: Template) => Object.values(t.findResources('AWS::Lambda::Function')).find((f: any) => f.Properties.Environment?.Variables?.GATEWAY_STACK_NAME) as any;

describe('fixed egress for the admin API allowlist', () => {
  test('off: no subnets, NAT or VPC config', () => {
    const t = synth({});
    t.resourceCountIs('AWS::EC2::Subnet', 0);
    t.resourceCountIs('AWS::EC2::NatGateway', 0);
    expect(apiFn(t).Properties.VpcConfig).toBeUndefined();
    expect(Object.keys(t.findOutputs('AdminEgressIp'))).toHaveLength(0);
  });
  test('on: console subnets in the gateway VPC behind one NAT on our Elastic IP; no new VPC; gateway routes untouched', () => {
    const t = synth({ fixedEgress: true, gatewayVpcId: VPC });
    t.resourceCountIs('AWS::EC2::VPC', 0);
    t.resourceCountIs('AWS::EC2::InternetGateway', 0);
    t.resourceCountIs('AWS::EC2::NatGateway', 1);
    const eipId = Object.keys(t.findResources('AWS::EC2::EIP'))[0];
    t.hasResourceProperties('AWS::EC2::NatGateway', { SubnetId: 'subnet-pub-a', AllocationId: { 'Fn::GetAtt': [eipId, 'AllocationId'] } });
    const subnets = Object.values(t.findResources('AWS::EC2::Subnet')) as any[];
    expect(subnets.map((s) => [s.Properties.VpcId, s.Properties.CidrBlock, s.Properties.AvailabilityZone])).toEqual([[VPC, '10.30.255.128/26', 'us-east-1a'], [VPC, '10.30.255.192/26', 'us-east-1b']]);
    // Only our own route tables get a route, and it goes to our NAT.
    const routes = Object.values(t.findResources('AWS::EC2::Route')) as any[];
    expect(routes).toHaveLength(2);
    for (const r of routes) { expect(r.Properties.NatGatewayId).toBeDefined(); expect(JSON.stringify(r.Properties.RouteTableId)).not.toMatch(/rtb-/); }
    t.hasResourceProperties('AWS::EC2::VPCEndpoint', { VpcId: VPC, VpcEndpointType: 'Gateway', ServiceName: 'com.amazonaws.us-east-1.s3' });
    expect(apiFn(t).Properties.VpcConfig.SubnetIds).toHaveLength(2);
    t.hasOutput('AdminEgressIp', { Value: { 'Fn::GetAtt': [eipId, 'PublicIp'] } });
  });
  test('refuses subnets that overlap the gateway\'s', () => {
    expect(() => synth({ fixedEgress: true, gatewayVpcId: VPC, egressSubnetCidrs: ['10.30.3.0/26', '10.30.9.0/26'] })).toThrow(/overlap gateway subnets 10\.30\.3\.0\/24/);
  });
  test('CIDR helpers', () => {
    expect(topTwoBlocks('10.30.0.0/16')).toEqual(['10.30.255.128/26', '10.30.255.192/26']);
    expect(overlaps(['10.30.4.0/26'], ['10.30.4.0/26', '10.30.0.0/16'])).toEqual(['10.30.0.0/16']);
    expect(overlaps(['10.30.4.0/26'], ['10.30.4.64/26'])).toEqual([]);
  });
});
