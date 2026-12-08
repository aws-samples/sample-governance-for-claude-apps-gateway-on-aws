// cdk-nag (AwsSolutions pack) on the gateway's configurations: any finding without a reason
// in lib/nag.ts fails.
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AwsSolutionsChecks } from 'cdk-nag';
import { GatewayStack, type GatewayStackProps } from '../lib/claude-gateway-stack';
import { addNagSuppressions } from '../lib/nag';
const CA = join(mkdtempSync(join(tmpdir(), 'nag-test-')), 'admin-ca.pem');
writeFileSync(CA, 'test CA bundle\n');
const base: GatewayStackProps = {
  env: { account: '111122223333', region: 'us-east-1' }, imageReady: true, imageTag: '2.1.309', createVpc: true,
  publicUrl: 'https://claude-gateway.example.com', certArn: 'arn:aws:acm:us-east-1:111122223333:certificate/abc-123',
  zoneName: 'example.com', zoneId: 'Z123456ABCDEFG', ingressCidr: '10.100.0.0/16', adminCaFile: CA,
};
const VARIANTS: Record<string, Partial<GatewayStackProps>> = {
  'public, office range': { connectivity: 'public' },
  'public, open to the internet, admin API to the Admin Center egress IP': { connectivity: 'public', ingressCidr: '0.0.0.0/0', adminIngressCidrs: ['203.0.113.7/32'] },
  'public, Multi-AZ and Container Insights on': { connectivity: 'public', dbMultiAz: true, containerInsights: true },
  'internal': { connectivity: 'internal' },
  'pass 1 (repository only)': { imageReady: false },
};
describe('cdk-nag AwsSolutions', () => {
  for (const [name, over] of Object.entries(VARIANTS)) {
    test(`${name}: every finding has a reason`, () => {
      const app = new cdk.App();
      const stack = new GatewayStack(app, 'S', { ...base, ...over });
      addNagSuppressions(stack);
      cdk.Aspects.of(app).add(new AwsSolutionsChecks());
      const a = Annotations.fromStack(stack);
      const show = (xs: ReturnType<typeof a.findError>) => xs.map((x) => `${x.id}: ${String(x.entry.data).split('\n')[0]}`);
      expect(show(a.findError('*', Match.stringLikeRegexp('AwsSolutions-.*')))).toEqual([]);
      expect(show(a.findWarning('*', Match.stringLikeRegexp('(AwsSolutions|CdkNagValidationFailure).*')))).toEqual([]);
    });
  }
});
