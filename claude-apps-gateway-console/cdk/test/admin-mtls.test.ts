// adminMtls (default on): the API Lambda calls the gateway's admin API on its mutual-TLS listener (<publicUrl>:8443)
// with the client certificate in Secrets Manager <gatewayName>-admin-mtls-client. Off only for a gateway deployed
// before 2026-10-14, which still answers the admin API on 443 without a certificate.
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ConsoleStack, type ConsoleStackProps } from '../lib/console-stack';
const ACCT = '111111111111', REGION = 'us-east-1';
const base: ConsoleStackProps = {
  env: { account: ACCT, region: REGION },
  gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway', gatewayPublicUrl: 'https://gw.example.com/',
  cognitoUserPoolId: 'us-east-1_TEST', cognitoDomainPrefix: 'gw-test', adminGroupName: 'console-admins', viewerGroupName: 'console-viewers',
  adminEmail: 'admin@example.com', onboarding: true,
};
const synth = (props: Partial<ConsoleStackProps>) => Template.fromStack(new ConsoleStack(new cdk.App(), 'S', { ...base, ...props }));
const apiFn = (t: Template) => Object.values(t.findResources('AWS::Lambda::Function')).find((f: any) => f.Properties.Environment?.Variables?.GATEWAY_STACK_NAME) as any;
const apiFnStatements = (t: Template) => {
  const roleRef = apiFn(t).Properties.Role['Fn::GetAtt'][0] as string;
  return (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
    .filter((p) => p.Properties.Roles?.some((r: any) => r.Ref === roleRef))
    .flatMap((p) => p.Properties.PolicyDocument.Statement as any[]);
};
const MTLS_SECRET_ARN = `arn:aws:secretsmanager:${REGION}:${ACCT}:secret:claude-gateway-admin-mtls-client-*`;
describe('admin API over mutual TLS', () => {
  test('on by default: the Lambda gets the 8443 origin (no trailing slash kept) and the secret name, and may read that secret only', () => {
    const t = synth({});
    const env = apiFn(t).Properties.Environment.Variables;
    expect(env.GATEWAY_ADMIN_URL).toBe('https://gw.example.com:8443');
    expect(env.GATEWAY_ADMIN_MTLS_SECRET).toBe('claude-gateway-admin-mtls-client');
    expect(env.GATEWAY_PUBLIC_URL).toBe('https://gw.example.com/'); // the public origin is untouched
    const grants = apiFnStatements(t).filter((s) => [s.Action].flat().includes('secretsmanager:GetSecretValue')).flatMap((s) => [s.Resource].flat());
    expect(grants).toContain(MTLS_SECRET_ARN);
    // still only the admin keys and the certificate; nothing wider
    for (const r of grants) expect(String(r)).toMatch(/:secret:claude-gateway-admin-(read-key|write-key|mtls-client)-\*$/);
  });
  test('adminMtls: false (pre-2026-10-14 gateway): no admin origin, no secret, no grant', () => {
    const t = synth({ adminMtls: false });
    const env = apiFn(t).Properties.Environment.Variables;
    expect(env.GATEWAY_ADMIN_URL).toBeUndefined();
    expect(env.GATEWAY_ADMIN_MTLS_SECRET).toBeUndefined();
    const grants = apiFnStatements(t).filter((s) => [s.Action].flat().includes('secretsmanager:GetSecretValue')).flatMap((s) => [s.Resource].flat());
    expect(grants).not.toContain(MTLS_SECRET_ARN);
  });
});
