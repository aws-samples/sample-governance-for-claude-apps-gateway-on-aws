import * as cdk from 'aws-cdk-lib';
import { Annotations, Template, Match } from 'aws-cdk-lib/assertions';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { GatewayStack, GatewayStackProps } from '../lib/claude-gateway-stack';

/**
 * Synth-level regression tests for the Fargate stack. These assert on the
 * CloudFormation template CDK produces — no AWS account or credentials needed,
 * matching the repo's "verification is local/static" stance (see CLAUDE.md).
 *
 * The focus is the non-obvious wiring that breaks the gateway if it regresses:
 * the dual-ARN Bedrock policy, the IPv4-only internal ALB, the raised idle
 * timeout, the /healthz target-group check, and the createVpcEndpoints opt-out
 * added for VPC reuse.
 */

const ACCOUNT = '111122223333';
const REGION = 'us-east-1';

// The admin API CA bundle is only uploaded as an asset at synth, so any file will do (a deployment's own
// cdk/mtls/admin-ca.pem is written by setup.sh and not committed).
const CA_FILE = join(mkdtempSync(join(tmpdir(), 'gateway-stack-test-')), 'admin-ca.pem');
writeFileSync(CA_FILE, 'test CA bundle\n');
// Pass-2 inputs. zoneId is supplied so the stack uses fromHostedZoneAttributes
// instead of fromLookup, which would otherwise require live account credentials.
const PASS2: GatewayStackProps = {
  env: { account: ACCOUNT, region: REGION },
  imageReady: true,
  imageTag: '2.1.299',
  connectivity: 'public',
  createVpc: true,
  publicUrl: 'https://claude-gateway.example.com',
  certArn: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/abc-123`,
  zoneName: 'example.com',
  zoneId: 'Z123456ABCDEFG',
  ingressCidr: '10.100.0.0/16',
  adminCaFile: CA_FILE,
};

function synth(props: GatewayStackProps): Template {
  const app = new cdk.App();
  const stack = new GatewayStack(app, 'TestStack', { adminCaFile: CA_FILE, ...props });
  return Template.fromStack(stack);
}

describe('pass 1 (imageReady: false) — ECR repo only', () => {
  const template = synth({ env: PASS2.env, imageReady: false, imageTag: '2.1.299' });

  test('creates the ECR repository', () => {
    template.resourceCountIs('AWS::ECR::Repository', 1);
  });

  test('does not create the Fargate service, ALB, or RDS', () => {
    template.resourceCountIs('AWS::ECS::Service', 0);
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0);
    template.resourceCountIs('AWS::RDS::DBInstance', 0);
  });
});

describe('pass 2 (imageReady: true) — full stack', () => {
  const template = synth(PASS2);

  test('creates all seven VPC endpoints by default (6 interface + 1 gateway)', () => {
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 7);
  });

  test('Bedrock task role grants BOTH inference-profile and foundation-model ARNs', () => {
    // Missing either ARN family yields 403 on invoke — this is the trap CLAUDE.md
    // calls out, so pin both into the policy. Asserted as two single-element
    // arrayWith matches: mixing a literal and a stringLikeRegexp inside ONE
    // arrayWith doesn't match reliably, so check each ARN family separately.
    // CountTokens rides the same statement: from 2.1.260 the gateway counts an
    // aborted request's input tokens through it, falling back to a max_tokens:1
    // invoke when the call fails — so the grant buys the free path.
    const invokeStatement = (resource: unknown) =>
      Match.objectLike({
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: [
                'bedrock:InvokeModel',
                'bedrock:InvokeModelWithResponseStream',
                'bedrock:CountTokens',
              ],
              Resource: Match.arrayWith([resource]),
            }),
          ]),
        },
      });

    // foundation-model ARNs are account-agnostic (::). One per Region a US geo profile
    // routes among (us-east-1, us-east-2, us-west-2), no longer every Region.
    for (const r of ['us-east-1', 'us-east-2', 'us-west-2']) {
      template.hasResourceProperties('AWS::IAM::Policy', invokeStatement(`arn:aws:bedrock:${r}::foundation-model/anthropic.*`));
    }
    expect(JSON.stringify(template.findResources('AWS::IAM::Policy'))).not.toContain('arn:aws:bedrock:*::');
    // inference-profile ARN uses the US geo prefix (us.anthropic.*), matching gateway.yaml's models: block
    // (US geo profiles) — a mismatched prefix would 403.
    template.hasResourceProperties(
      'AWS::IAM::Policy',
      invokeStatement(Match.stringLikeRegexp('inference-profile/us\\.anthropic\\.\\*')),
    );
  });

  test('inference-profile ARN is scoped to bedrockRegion', () => {
    // US geo profiles are invoked from a US Region. The ARN embeds the source
    // (bedrock) region; the us. prefix is unchanged. Deploy in us-east-1 (PASS2) but call
    // Bedrock in us-west-2.
    const t = synth({ ...PASS2, bedrockRegion: 'us-west-2' });
    t.hasResourceProperties(
      'AWS::IAM::Policy',
      Match.objectLike({
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Resource: Match.arrayWith([
                Match.stringLikeRegexp(
                  'arn:aws:bedrock:us-west-2:.*inference-profile/us\\.anthropic\\.\\*',
                ),
              ]),
            }),
          ]),
        },
      }),
    );
  });

  test('ALB is internet-facing (Desktop without a VPN, behind the WAF) and IPv4-only', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internet-facing',
      IpAddressType: 'ipv4',
    });
  });

  test('the image tag is the ImageTag parameter (default -c imageTag), so a deploy can move it without a synth', () => {
    template.hasParameter('ImageTag', { Type: 'String', Default: '2.1.299', AllowedPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' });
    const web = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
      .flatMap((td) => (td.Properties?.ContainerDefinitions ?? []) as Array<Record<string, any>>).find((c) => c.Name === 'web');
    expect(JSON.stringify(web?.Image)).toContain('{"Ref":"ImageTag"}');
  });
  test('ALB idle timeout is raised to 3600s for long streaming responses', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([
        { Key: 'idle_timeout.timeout_seconds', Value: '3600' },
      ]),
    });
  });

  test('the gateway container stopTimeout outlasts the 25s SIGTERM drain', () => {
    // From 2.1.274 the gateway finishes in-flight requests for up to 25s on SIGTERM
    // instead of cutting every open stream. ECS SIGKILLs at stopTimeout, so a value
    // at or below 25s truncates the drain and a rolling deploy cuts live streams
    // again. Asserted on the container NAMED "web" rather than on an index, so the
    // escape hatch in the stack (which does address index 0) can't silently drift
    // onto the ADOT sidecar if container order ever changes.
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    const gatewayContainers = Object.values(taskDefs)
      .flatMap((td) => (td.Properties?.ContainerDefinitions ?? []) as Array<Record<string, unknown>>)
      .filter((c) => c.Name === 'web');

    expect(gatewayContainers).toHaveLength(1);
    expect(gatewayContainers[0].StopTimeout as number).toBeGreaterThan(25);
  });

  test('telemetry forwards via ADOT collector sidecar — no separate service or :4318 ALB listener', () => {
    // The ADOT collector runs as a sidecar in the same task, receiving OTLP
    // on localhost:4318 and forwarding to CW via SigV4 (task role). No separate
    // collector service, no extra ALB listener needed.
    template.resourceCountIs('AWS::ECS::Service', 1);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
    });
    const listeners = template.findResources('AWS::ElasticLoadBalancingV2::Listener', {
      Properties: { Port: 4318 },
    });
    expect(Object.keys(listeners)).toHaveLength(0);
  });

  test('gateway target group health check points at /healthz, not /readyz', () => {
    // /healthz (liveness) keeps replicas in rotation through a Postgres blip;
    // /readyz would drain every replica at once. Guard the probe target.
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/healthz',
    });
  });

  test('RDS is not publicly accessible', () => {
    template.hasResourceProperties('AWS::RDS::DBInstance', {
      PubliclyAccessible: false,
    });
  });

  test('the OIDC client secret uses a generated placeholder — no static value, so deploys never clobber the seeded secret', () => {
    // Two guarantees at once:
    //  1. No real secret is baked into the template (the "read process.env at
    //     synth" anti-pattern) — there must be NO static SecretString.
    //  2. The value comes from GenerateSecretString, which CloudFormation sets
    //     only at create time. A fixed SecretString would reset the real,
    //     out-of-band-seeded secret to the placeholder on every deploy.
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'claude-gateway-oidc-client-secret',
      GenerateSecretString: Match.objectLike({ PasswordLength: 32 }),
      SecretString: Match.absent(),
    });
  });
});

describe('TLS: imported ACM cert', () => {
  test('the cert is imported (no in-stack cert resource) and the fingerprint hint is output', () => {
    // fromCertificateArn imports an existing cert, so the stack synthesizes NO
    // AWS::CertificateManager::Certificate. The CLI pins the leaf by SHA-256 on
    // first /login, so the stack emits the command to read that fingerprint.
    const template = synth(PASS2);
    template.resourceCountIs('AWS::CertificateManager::Certificate', 0);
    template.hasOutput('CertFingerprintHint', {});
  });

  test('pass 2 fails fast without certArn', () => {
    expect(() => synth({ ...PASS2, certArn: undefined })).toThrow(/certArn/);
  });
});

describe('createVpcEndpoints opt-out (VPC reuse)', () => {
  test('createVpcEndpoints: false synthesizes zero VPC endpoints', () => {
    const template = synth({ ...PASS2, createVpc: undefined, vpcId: 'vpc-0123456789abcdef0', createVpcEndpoints: false });
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 0);
  });

  test('omitting the flag defaults to creating the endpoints', () => {
    const template = synth(PASS2);
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 7);
  });
});

describe('gatewayName parameterization (must match setup.sh PROJECT / deploy.sh GATEWAY_NAME)', () => {
  test('a custom gatewayName renames the repo, cluster, service, secret, and log group', () => {
    // Guards the bug where deploy.sh honored GATEWAY_NAME but the stack hardcoded
    // 'claude-gateway', so a renamed gateway pushed to a repo the IAM policy didn't cover.
    const t = synth({ ...PASS2, gatewayName: 'claude-gateway2' });
    t.hasResourceProperties('AWS::ECR::Repository', { RepositoryName: 'claude-gateway2' });
    t.hasResourceProperties('AWS::ECS::Cluster', { ClusterName: 'claude-gateway2' });
    t.hasResourceProperties('AWS::ECS::Service', { ServiceName: 'claude-gateway2' });
    t.hasResourceProperties('AWS::SecretsManager::Secret', { Name: 'claude-gateway2-oidc-client-secret' });
    t.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/claude-gateway2/gateway' });
  });

  test('defaults to claude-gateway when gatewayName is omitted', () => {
    const t = synth(PASS2);
    t.hasResourceProperties('AWS::ECR::Repository', { RepositoryName: 'claude-gateway' });
  });
});

describe('edge protection (WAF + ALB hardening)', () => {
  const template = synth(PASS2);
  test('a regional WAF is associated with the ALB', () => {
    template.resourceCountIs('AWS::WAFv2::WebACL', 1);
    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
    template.hasResourceProperties('AWS::WAFv2::WebACL', { Scope: 'REGIONAL', DefaultAction: { Allow: {} } });
  });
  test('IP reputation and known-bad-inputs managed rules, and no body-inspecting Core rule set', () => {
    const acl = Object.values(template.findResources('AWS::WAFv2::WebACL'))[0] as { Properties: { Rules: Array<{ Name: string; Statement: { ManagedRuleGroupStatement?: { Name: string } } }> } };
    const groups = acl.Properties.Rules.map((r) => r.Statement.ManagedRuleGroupStatement?.Name).filter(Boolean);
    expect(groups).toEqual(['AWSManagedRulesAmazonIpReputationList', 'AWSManagedRulesKnownBadInputsRuleSet', 'AWSManagedRulesAnonymousIpList']);
    expect(groups).not.toContain('AWSManagedRulesCommonRuleSet');
  });
  test('only requests without a bearer token are rate limited, per IP, and never the admin API (mutual TLS / 403 on 443)', () => {
    const noBearer = { NotStatement: { Statement: { ByteMatchStatement: Match.objectLike({ FieldToMatch: { SingleHeader: { Name: 'authorization' } }, PositionalConstraint: 'STARTS_WITH', SearchString: 'Bearer ' }) } } };
    const notAdminPath = { NotStatement: { Statement: { ByteMatchStatement: Match.objectLike({ FieldToMatch: { UriPath: {} }, PositionalConstraint: 'STARTS_WITH', SearchString: '/v1/organizations' }) } } };
    for (const [name, limit] of [['UnauthenticatedPerIp', 300], ['UnauthenticatedPerIpStrict', 100]] as const) {
      template.hasResourceProperties('AWS::WAFv2::WebACL', { Rules: Match.arrayWith([Match.objectLike({
        Name: name, Action: { Block: {} },
        Statement: { RateBasedStatement: Match.objectLike({ AggregateKeyType: 'IP', Limit: limit, ScopeDownStatement: { AndStatement: { Statements: [noBearer, notAdminPath] } } }) },
      })]) });
    }
    // While -c adminApiPublic keeps admin paths open on 443 (no client certificate), they stay counted.
    const pub = Template.fromStack(new GatewayStack(new cdk.App(), 'AdminPublicStack', { ...PASS2, adminApiPublic: true }));
    pub.hasResourceProperties('AWS::WAFv2::WebACL', { Rules: Match.arrayWith([Match.objectLike({
      Name: 'UnauthenticatedPerIpStrict', Statement: { RateBasedStatement: Match.objectLike({ ScopeDownStatement: noBearer }) },
    })]) });
  });
  test('unknown paths, a stricter unauthenticated rate and the anonymous IP list block by default', () => {
    const rules = (t: Template) => (Object.values(t.findResources('AWS::WAFv2::WebACL'))[0] as { Properties: { Rules: Array<Record<string, any>> } }).Properties.Rules;
    const byName = (t: Template) => Object.fromEntries(rules(t).map((r) => [r.Name, r]));
    const r = byName(template);
    expect(r.UnknownPath.Action).toEqual({ Block: {} });
    expect(r.UnauthenticatedPerIpStrict.Action).toEqual({ Block: {} });
    expect(r.UnauthenticatedPerIpStrict.Statement.RateBasedStatement.Limit).toBe(100);
    expect(r.AwsAnonymousIp.OverrideAction).toEqual({ None: {} });
    expect(r.UnauthenticatedPerIp.Action).toEqual({ Block: {} }); // the existing 300 limit keeps blocking
    // The route allowlist: exactly the routes the gateway serves, and not / (the landing page). 2.1.290+ adds the
    // sign-in page's Deny (POST /device/deny) and serves Claude Code's spend-limit bar (GET /api/oauth/usage); 2.1.317+
    // the admin cost report (GET /v1/organizations/analytics/cost).
    const allowed = r.UnknownPath.Statement.NotStatement.Statement.OrStatement.Statements.map((x: any) => `${x.ByteMatchStatement.PositionalConstraint} ${x.ByteMatchStatement.SearchString}`);
    expect(allowed).toEqual(['EXACTLY /device', 'EXACTLY /device/deny', 'EXACTLY /healthz', 'EXACTLY /readyz', 'EXACTLY /api/hello', 'EXACTLY /api/oauth/usage', 'EXACTLY /.well-known/oauth-authorization-server',
      'EXACTLY /oauth/device_authorization', 'EXACTLY /oauth/token', 'EXACTLY /oauth/callback', 'EXACTLY /user/bootstrap', 'EXACTLY /managed/settings',
      'EXACTLY /v1/messages', 'EXACTLY /v1/messages/count_tokens', 'EXACTLY /v1/models', 'EXACTLY /v1/logs', 'EXACTLY /v1/metrics', 'EXACTLY /v1/traces',
      'EXACTLY /v1/organizations/spend_limits', 'EXACTLY /v1/organizations/analytics/cost', 'STARTS_WITH /v1/organizations/spend_limits/']);
    expect(allowed.some((x: string) => / \/$/.test(x))).toBe(false);
    // The hosting-provider sub-list never blocks (cloud desktops and CI run there), even when enforced.
    expect(r.AwsAnonymousIp.Statement.ManagedRuleGroupStatement.RuleActionOverrides).toEqual([{ Name: 'HostingProviderIPList', ActionToUse: { Count: {} } }]);
    // No admin lock unless asked for.
    expect(r.AdminApiAllowlist).toBeUndefined();
    // -c wafEnforce=false puts all three back in count.
    const app = new cdk.App({ context: { wafEnforce: 'false' } });
    const e = byName(Template.fromStack(new GatewayStack(app, 'CountStack', PASS2)));
    expect(e.UnknownPath.Action).toEqual({ Count: {} });
    expect(e.UnauthenticatedPerIpStrict.Action).toEqual({ Count: {} });
    expect(e.AwsAnonymousIp.OverrideAction).toEqual({ Count: {} });
  });
  test('-c adminApiAllowCidrs locks /v1/organizations to those sources, normalised, and exempts them from the unauthenticated rate limits', () => {
    const app = new cdk.App({ context: { adminApiAllowCidrs: '203.0.113.7/32, 198.51.100.0/24' } });
    const t = Template.fromStack(new GatewayStack(app, 'AdminLockStack', PASS2));
    t.hasResourceProperties('AWS::WAFv2::IPSet', { Scope: 'REGIONAL', IPAddressVersion: 'IPV4', Addresses: ['203.0.113.7/32', '198.51.100.0/24'] });
    const r = Object.fromEntries((Object.values(t.findResources('AWS::WAFv2::WebACL'))[0] as any).Properties.Rules.map((x: any) => [x.Name, x]));
    expect(r.AdminApiAllowlist.Action).toEqual({ Block: {} });
    expect(r.AdminApiAllowlist.Priority).toBeLessThan(r.UnknownPath.Priority);
    const [pathMatch, notAllowed] = r.AdminApiAllowlist.Statement.AndStatement.Statements;
    expect(pathMatch.ByteMatchStatement).toMatchObject({ PositionalConstraint: 'STARTS_WITH', SearchString: '/v1/organizations' });
    expect(pathMatch.ByteMatchStatement.TextTransformations.map((x: any) => x.Type)).toEqual(['URL_DECODE', 'NORMALIZE_PATH', 'LOWERCASE']);
    expect(notAllowed.NotStatement.Statement.IPSetReferenceStatement).toBeDefined();
    for (const n of ['UnauthenticatedPerIp', 'UnauthenticatedPerIpStrict']) {
      const scope = r[n].Statement.RateBasedStatement.ScopeDownStatement.AndStatement.Statements;
      expect(scope[1].NotStatement.Statement.IPSetReferenceStatement).toBeDefined();
      expect(scope[2].NotStatement.Statement.ByteMatchStatement.SearchString).toBe('/v1/organizations');
    }
    expect(new Set(Object.values(r).map((x: any) => x.Priority)).size).toBe(Object.keys(r).length);
    expect(() => new GatewayStack(new cdk.App({ context: { adminApiAllowCidrs: '203.0.113.7' } }), 'BadCidr', PASS2)).toThrow(/isn't an IPv4 CIDR/);
  });
  test('WAF logs go to an aws-waf-logs- group with tokens, cookies and API keys redacted', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: 'aws-waf-logs-claude-gateway', RetentionInDays: 30 });
    template.hasResourceProperties('AWS::WAFv2::LoggingConfiguration', {
      RedactedFields: [{ SingleHeader: { Name: 'authorization' } }, { SingleHeader: { Name: 'cookie' } }, { SingleHeader: { Name: 'x-api-key' } }],
    });
  });
  test('ALB drops invalid header fields; the HTTPS listener (not the LB) sends HSTS', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { LoadBalancerAttributes: Match.arrayWith([
      { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
    ]) });
    const lb = Object.values(template.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer'))[0] as { Properties: { LoadBalancerAttributes: Array<{ Key: string }> } };
    expect(lb.Properties.LoadBalancerAttributes.map((a) => a.Key)).not.toContain('routing.http.response.strict_transport_security.header_value');
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 443, ListenerAttributes: [
      { Key: 'routing.http.response.strict_transport_security.header_value', Value: 'max-age=31536000; includeSubDomains' },
    ] });
  });
  test('ingressCidr 0.0.0.0/0 opens 443 only (no port 80, and not 8443) and keeps the WAF', () => {
    // 8443 (the admin API) follows adminIngressCidrs, not ingressCidr.
    const open = synth({ ...PASS2, ingressCidr: '0.0.0.0/0' });
    const sgs = Object.values(open.findResources('AWS::EC2::SecurityGroup')) as Array<{ Properties: { SecurityGroupIngress?: Array<{ CidrIp?: string; FromPort?: number; ToPort?: number }> } }>;
    const ingress = sgs.flatMap((s) => s.Properties.SecurityGroupIngress ?? []).filter((r) => r.CidrIp === '0.0.0.0/0');
    expect(ingress.map((r) => [r.FromPort, r.ToPort]).sort()).toEqual([[443, 443]]);
    open.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
  });
});

// The admin API (/v1/organizations/*) is served only on a mutual-TLS listener.
describe('admin API over mutual TLS', () => {
  const template = synth(PASS2);
  type Listener = { Properties: Record<string, any> };
  const listeners = () => Object.entries(template.findResources('AWS::ElasticLoadBalancingV2::Listener')) as Array<[string, Listener]>;
  const listenerOn = (port: number) => listeners().find(([, l]) => l.Properties.Port === port)!;
  const rulesOf = (listenerId: string) => Object.values(template.findResources('AWS::ElasticLoadBalancingV2::ListenerRule'))
    .filter((r: any) => r.Properties.ListenerArn?.Ref === listenerId) as Array<{ Properties: Record<string, any> }>;
  const ADMIN_PATHS = ['/v1/organizations', '/v1/organizations/*'];
  test('a trust store is built from the committed CA bundle (a CDK asset, no extra bucket or deployment Lambda)', () => {
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::TrustStore', 1);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TrustStore', {
      Name: 'claude-gateway-admin-mtls',
      CaCertificatesBundleS3Bucket: Match.stringLikeRegexp(`^cdk-.*-assets-${ACCOUNT}-${REGION}$`),
      CaCertificatesBundleS3Key: Match.stringLikeRegexp('^[0-9a-f]{64}\\.pem$'),
    });
    // The one bucket is the load balancer's access log bucket.
    template.resourceCountIs('AWS::S3::Bucket', 1);
    template.resourceCountIs('Custom::CDKBucketDeployment', 0);
  });
  test('the 8443 listener verifies client certificates against it, shares the ACM cert and TLS policy, sends HSTS and answers 404 by default', () => {
    const [, l] = listenerOn(8443);
    const [, main] = listenerOn(443);
    expect(l.Properties.Protocol).toBe('HTTPS');
    expect(l.Properties.MutualAuthentication).toEqual({ Mode: 'verify', IgnoreClientCertificateExpiry: false, TrustStoreArn: { 'Fn::GetAtt': [expect.stringMatching(/^AdminTrustStore/), 'TrustStoreArn'] } });
    expect(l.Properties.Certificates).toEqual(main.Properties.Certificates);
    expect(l.Properties.SslPolicy).toBe(main.Properties.SslPolicy);
    expect(l.Properties.ListenerAttributes).toEqual(main.Properties.ListenerAttributes);
    expect(l.Properties.DefaultActions).toEqual([{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '404', ContentType: 'application/json', MessageBody: JSON.stringify({ error: { type: 'not_found_error', message: 'Not found' } }) } }]);
  });
  test('only /v1/organizations and /v1/organizations/* are forwarded on 8443, to the gateway target group', () => {
    const [id] = listenerOn(8443);
    const rules = rulesOf(id);
    expect(rules).toHaveLength(1);
    expect(rules[0].Properties.Conditions).toEqual([{ Field: 'path-pattern', PathPatternConfig: { Values: ADMIN_PATHS } }]);
    expect(rules[0].Properties.Actions).toEqual([{ Type: 'forward', TargetGroupArn: { Ref: expect.stringMatching(/^GatewayLBPublicListenerECSGroup/) } }]);
    const [, main] = listenerOn(443);
    expect(main.Properties.DefaultActions[0].TargetGroupArn).toEqual(rules[0].Properties.Actions[0].TargetGroupArn); // the same group 443 forwards to
  });
  test('443 answers 403 on admin paths before forwarding, unless adminApiPublic keeps them open for the migration deploy', () => {
    const [id] = listenerOn(443);
    const rules = rulesOf(id);
    expect(rules).toHaveLength(1);
    expect(rules[0].Properties.Priority).toBe(1);
    expect(rules[0].Properties.Conditions).toEqual([{ Field: 'path-pattern', PathPatternConfig: { Values: ADMIN_PATHS } }]);
    expect(rules[0].Properties.Actions[0]).toMatchObject({ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '403', ContentType: 'application/json' } });
    expect(JSON.parse(rules[0].Properties.Actions[0].FixedResponseConfig.MessageBody).error.type).toBe('permission_error');
    const open = synth({ ...PASS2, adminApiPublic: true });
    const openId = (Object.entries(open.findResources('AWS::ElasticLoadBalancingV2::Listener')) as Array<[string, Listener]>).find(([, l]) => l.Properties.Port === 443)![0];
    const openRules = Object.values(open.findResources('AWS::ElasticLoadBalancingV2::ListenerRule')).filter((r: any) => r.Properties.ListenerArn?.Ref === openId);
    expect(openRules).toHaveLength(0);
    open.resourceCountIs('AWS::ElasticLoadBalancingV2::TrustStore', 1); // 8443 is there either way
  });
  // 8443 has its own source list: public defaults to nobody (or the WAF admin allowlist).
  const ingress8443 = (t: Template) => (Object.values(t.findResources('AWS::EC2::SecurityGroup')) as Array<{ Properties: { SecurityGroupIngress?: Array<{ CidrIp?: string; FromPort?: number; ToPort?: number }> } }>)
    .flatMap((s) => s.Properties.SecurityGroupIngress ?? []).filter((r) => r.FromPort === 8443);
  test('connectivity=public: 8443 admits no CIDR by default, and synth warns that the Admin Center can\'t reach it', () => {
    expect(ingress8443(template)).toEqual([]);
    const app = new cdk.App();
    const stack = new GatewayStack(app, 'WarnStack', { ...PASS2 });
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('no adminIngressCidrs'));
  });
  test('adminIngressCidrs sets 8443\'s sources; 0.0.0.0/0 only when given on purpose', () => {
    expect(ingress8443(synth({ ...PASS2, adminIngressCidrs: ['203.0.113.7/32'] }))).toEqual([expect.objectContaining({ CidrIp: '203.0.113.7/32', ToPort: 8443 })]);
    expect(ingress8443(synth({ ...PASS2, adminIngressCidrs: ['0.0.0.0/0'] }))).toEqual([expect.objectContaining({ CidrIp: '0.0.0.0/0', ToPort: 8443 })]);
    expect(() => synth({ ...PASS2, adminIngressCidrs: ['203.0.113.7'] })).toThrow(/adminIngressCidrs: '203\.0\.113\.7' isn't an IPv4 CIDR/);
  });
  test('the WAF admin allowlist (adminApiAllowCidrs) doubles as 8443\'s sources when adminIngressCidrs is unset', () => {
    const app = new cdk.App({ context: { adminApiAllowCidrs: '198.51.100.9/32' } });
    const t = Template.fromStack(new GatewayStack(app, 'AllowStack', { ...PASS2 }));
    expect(ingress8443(t)).toEqual([expect.objectContaining({ CidrIp: '198.51.100.9/32', ToPort: 8443 })]);
  });
  test('connectivity=internal: 8443 admits ingressCidr (private ranges), never 0.0.0.0/0', () => {
    expect(ingress8443(synth({ ...PASS2, connectivity: 'internal' }))).toEqual([expect.objectContaining({ CidrIp: PASS2.ingressCidr, ToPort: 8443 })]);
    expect(() => synth({ ...PASS2, connectivity: 'internal', adminIngressCidrs: ['0.0.0.0/0'] })).toThrow(/adminIngressCidrs 0\.0\.0\.0\/0 with connectivity=internal/);
  });
  test('the admin API origin is output', () => {
    template.hasOutput('AdminApiUrl', { Value: 'https://claude-gateway.example.com:8443' });
  });
  test('synth fails with a pointer to the README when the CA file is missing', () => {
    expect(() => synth({ ...PASS2, adminCaFile: '/nonexistent/admin-ca.pem' })).toThrow(/Admin API mutual TLS needs the CA certificate at \/nonexistent\/admin-ca\.pem/);
  });
});

// TLS on the ALB → task hop and certificate checks on the database connection.
describe('TLS inside the VPC', () => {
    const template = synth(PASS2);
    const taskDefs = () => Object.values(template.findResources('AWS::ECS::TaskDefinition'));
    const containers = () => taskDefs().flatMap((td) => (td.Properties?.ContainerDefinitions ?? []) as Array<Record<string, any>>);
    test('the ALB forwards to the gateway over HTTPS on 8443 and health-checks it over HTTPS', () => {
      // The group's own Port is the pattern's default for the protocol (443); ECS registers each task on the
      // container port, and the health check uses the traffic port, so 8443 is what the ALB connects to.
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        Protocol: 'HTTPS',
        HealthCheckProtocol: 'HTTPS',
        HealthCheckPath: '/healthz',
        HealthCheckIntervalSeconds: 10,
        HealthyThresholdCount: 2,
      });
      const web = containers().find((c) => c.Name === 'web')!;
      expect(web.PortMappings.map((p: any) => p.ContainerPort)).toEqual([8443]);
    });
    test('a tls-init container writes the cert and key from Secrets Manager into a volume the gateway mounts read-only', () => {
      const init = containers().find((c) => c.Name === 'tls-init')!;
      expect(init).toBeDefined();
      expect(init.Essential).toBe(false);
      expect(String(init.Image)).toMatch(/^public\.ecr\.aws\/docker\/library\/alpine:[0-9.]+@sha256:[0-9a-f]{64}$/); // pinned by digest
      expect(init.Secrets.map((s: any) => s.Name).sort()).toEqual(['TLS_CERT', 'TLS_KEY']);
      for (const s of init.Secrets) expect(JSON.stringify(s.ValueFrom)).toContain('claude-gateway-backend-tls');
      expect(init.MountPoints).toEqual([{ ContainerPath: '/tls', SourceVolume: 'tls', ReadOnly: false }]);
      const web = containers().find((c) => c.Name === 'web')!;
      expect(web.MountPoints).toEqual([{ ContainerPath: '/etc/claude/tls', SourceVolume: 'tls', ReadOnly: true }]);
      // The collector sidecar is pinned by digest too.
      const otel = containers().find((c) => c.Name === 'otel-collector')!;
      expect(String(otel.Image)).toMatch(/^public\.ecr\.aws\/aws-observability\/aws-otel-collector@sha256:[0-9a-f]{64}$/);
      expect(web.DependsOn).toEqual([{ ContainerName: 'tls-init', Condition: 'SUCCESS' }]);
      // Client events: a logs pipeline that keeps only five Claude Code events, removes content
      // fields, and writes one stream of the client-events log group. (Checked against the pinned ADOT image locally on
      // 2026-12-01 with a real Claude Code 2.1.277 run: prompt and tool_input gone, assistant_response dropped.)
      const cfg = String(otel.Environment.find((e: any) => e.Name === 'AOT_CONFIG_CONTENT').Value);
      expect(cfg).toContain('logs_endpoint: https://logs.us-east-1.amazonaws.com/v1/logs');
      expect(cfg).toContain('x-aws-log-group: /claude-gateway/client-events');
      expect(cfg).toContain('processors: [filter/client-events, attributes/no-content, attributes/no-tool-errors, batch]');
      expect(cfg).toContain('^(user_prompt|api_request|api_error|tool_result|tool_decision)$');
      for (const k of ['prompt', 'prompt_text', 'response', 'tool_parameters', 'tool_input', 'workspace.host_paths']) expect(cfg).toContain(`- { key: ${k}, action: delete }`);
      // the metrics pipeline is unchanged
      expect(cfg).toContain('metrics:\n      receivers: [otlp]\n      processors: [batch]\n      exporters: [otlp_http]');
      // the cert and key never reach the gateway container as environment
      expect((web.Secrets ?? []).map((s: any) => s.Name)).not.toEqual(expect.arrayContaining(['TLS_CERT', 'TLS_KEY']));
      expect(taskDefs()[0].Properties.Volumes).toEqual(expect.arrayContaining([expect.objectContaining({ Name: 'tls' })]));
    });
  });

// How the gateway is reached: connectivity=public (Option 1) or connectivity=internal (Option 2).
describe('connectivity', () => {
  const INTERNAL: GatewayStackProps = { ...PASS2, connectivity: 'internal' };
  type Ingress = { CidrIp?: string; FromPort?: number; ToPort?: number; Description?: string };
  const inline = (t: Template) => (Object.values(t.findResources('AWS::EC2::SecurityGroup')) as Array<{ Properties: { SecurityGroupIngress?: Ingress[] } }>)
    .flatMap((g) => g.Properties.SecurityGroupIngress ?? []);
  const sgRules = (t: Template) => Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')) as Array<{ Properties: Record<string, any> }>;
  const sgId = (t: Template, description: string) => Object.entries(t.findResources('AWS::EC2::SecurityGroup'))
    .find(([, g]: [string, any]) => g.Properties.GroupDescription === description)?.[0];

  test('pass 2 needs an explicit connectivity: there is no default', () => {
    expect(() => synth({ ...PASS2, connectivity: undefined })).toThrow(/connectivity.*-c connectivity=public.*-c connectivity=internal/s);
    expect(() => synth({ ...PASS2, connectivity: 'private' as any })).toThrow(/invalid context "connectivity"/);
  });

  describe('internal (Option 2)', () => {
    const t = synth(INTERNAL);
    test('the load balancer is internal and IPv4-only, in the private subnets', () => {
      t.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal', IpAddressType: 'ipv4' });
      const lb = Object.values(t.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer'))[0] as any;
      expect(lb.Properties.Subnets.map((s: any) => s.Ref)).toEqual([expect.stringMatching(/^VpcprivateSubnet1/), expect.stringMatching(/^VpcprivateSubnet2/)]);
    });
    test('tasks run in the private subnets without public IPs', () => {
      const svc = Object.values(t.findResources('AWS::ECS::Service'))[0] as any;
      const net = svc.Properties.NetworkConfiguration.AwsvpcConfiguration;
      expect(net.AssignPublicIp).toBe('DISABLED');
      expect(net.Subnets.map((s: any) => s.Ref)).toEqual([expect.stringMatching(/^VpcprivateSubnet1/), expect.stringMatching(/^VpcprivateSubnet2/)]);
    });
    test('one NAT gateway, and both private subnets route to it', () => {
      t.resourceCountIs('AWS::EC2::NatGateway', 1);
      const natRoutes = Object.values(t.findResources('AWS::EC2::Route')).filter((r: any) => r.Properties.NatGatewayId);
      expect(natRoutes).toHaveLength(2);
    });
    test('no WAF unless -c waf=true', () => {
      t.resourceCountIs('AWS::WAFv2::WebACL', 0);
      t.resourceCountIs('AWS::WAFv2::WebACLAssociation', 0);
      t.resourceCountIs('AWS::WAFv2::LoggingConfiguration', 0);
      const withWaf = synth({ ...INTERNAL, waf: true });
      withWaf.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
    });
    test('the console security group reaches the admin API on 8443, and only that port on the load balancer', () => {
      const consoleSg = sgId(t, 'Gateway console API: the admin API on 8443')!;
      expect(consoleSg).toBeDefined();
      const fromConsole = sgRules(t).filter((r) => r.Properties.SourceSecurityGroupId?.['Fn::GetAtt']?.[0] === consoleSg);
      expect(fromConsole.map((r) => [r.Properties.FromPort, r.Properties.ToPort])).toEqual([[8443, 8443]]);
      expect(fromConsole[0].Properties.GroupId['Fn::GetAtt'][0]).toMatch(/^GatewayLBSecurityGroup/);
    });
    test('the VPC endpoints accept the VPC range on 443, so the console needs no rule of its own', () => {
      const vpce = Object.values(t.findResources('AWS::EC2::SecurityGroup')).find((g: any) => g.Properties.GroupDescription === 'VPC endpoints: 443 from the gateway task SG') as any;
      expect(vpce.Properties.SecurityGroupIngress).toEqual([expect.objectContaining({ CidrIp: { 'Fn::GetAtt': [expect.stringMatching(/^Vpc/), 'CidrBlock'] }, FromPort: 443, ToPort: 443 })]);
    });
    test('443 and 8443 admit the ingress CIDRs', () => {
      expect(inline(t).filter((r) => r.CidrIp === PASS2.ingressCidr).map((r) => r.FromPort).sort()).toEqual([443, 8443]);
    });
    test('outputs what the console needs to run its API in the VPC', () => {
      t.hasOutput('Connectivity', { Value: 'internal' });
      t.hasOutput('VpcId', {});
      t.hasOutput('PrivateSubnetIds', {});
      t.hasOutput('ConsoleSecurityGroupId', {});
    });
    test('0.0.0.0/0 is refused: list the ranges people connect from', () => {
      expect(() => synth({ ...INTERNAL, ingressCidr: '0.0.0.0/0' })).toThrow(/0\.0\.0\.0\/0 with connectivity=internal/);
    });
  });

  describe('public (Option 1)', () => {
    const t = synth(PASS2);
    test('no NAT gateway, tasks with public IPs, and the WAF on by default', () => {
      t.resourceCountIs('AWS::EC2::NatGateway', 0);
      const svc = Object.values(t.findResources('AWS::ECS::Service'))[0] as any;
      expect(svc.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp).toBe('ENABLED');
      t.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
    });
    test('no console security group and none of the internal outputs', () => {
      expect(sgId(t, 'Gateway console API: the admin API on 8443')).toBeUndefined();
      for (const o of ['Connectivity', 'VpcId', 'PrivateSubnetIds', 'ConsoleSecurityGroupId']) expect(t.findOutputs(o)).toEqual({});
    });
    test('-c waf=false drops the WAF and its log group', () => {
      const t2 = synth({ ...PASS2, waf: false });
      t2.resourceCountIs('AWS::WAFv2::WebACL', 0);
      expect(Object.values(t2.findResources('AWS::Logs::LogGroup')).some((g: any) => String(g.Properties.LogGroupName).startsWith('aws-waf-logs-'))).toBe(false);
    });
    // VPC Block Public Access: off by default, an exclusion for this VPC on request.
    test('no VPC Block Public Access exclusion by default', () => {
      t.resourceCountIs('AWS::EC2::VPCBlockPublicAccessExclusion', 0);
    });
    test('bpaExclusion: one bidirectional exclusion for the stack\'s VPC, made before the service and the load balancer', () => {
      const t2 = synth({ ...PASS2, bpaExclusion: true });
      const ex = t2.findResources('AWS::EC2::VPCBlockPublicAccessExclusion');
      const [id, res] = Object.entries(ex)[0] as [string, any];
      expect(Object.keys(ex)).toHaveLength(1);
      expect(res.Properties.InternetGatewayExclusionMode).toBe('allow-bidirectional');
      expect(res.Properties.VpcId).toEqual({ Ref: Object.keys(t2.findResources('AWS::EC2::VPC'))[0] });
      const svc = Object.values(t2.findResources('AWS::ECS::Service'))[0] as any;
      const lb = Object.values(t2.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer'))[0] as any;
      expect(svc.DependsOn).toContain(id);
      expect(lb.DependsOn).toContain(id);
    });
    test('bpaExclusion with connectivity=internal is refused', () => {
      expect(() => synth({ ...PASS2, connectivity: 'internal', bpaExclusion: true })).toThrow(/bpaExclusion is for connectivity=public/);
    });
  });

  describe('ingress CIDRs', () => {
    test('a list gives each CIDR its own 443 and 8443 rule', () => {
      const t = synth({ ...INTERNAL, ingressCidrs: ['10.100.0.0/16', '172.20.0.0/22'] });
      const rules = inline(t).filter((r) => typeof r.CidrIp === 'string' && r.CidrIp !== '0.0.0.0/0');
      expect(rules.map((r) => `${r.CidrIp}:${r.FromPort}`).sort()).toEqual(['10.100.0.0/16:443', '10.100.0.0/16:8443', '172.20.0.0/22:443', '172.20.0.0/22:8443']);
    });
    test('a range inside the VPC is accepted (clients that run inside the VPC)', () => {
      const t = synth({ ...INTERNAL, ingressCidr: '10.30.0.0/16' });
      expect(inline(t).filter((r) => r.CidrIp === '10.30.0.0/16').map((r) => r.FromPort).sort()).toEqual([443, 8443]);
    });
    test('a malformed CIDR is refused', () => {
      expect(() => synth({ ...INTERNAL, ingressCidrs: ['10.100.0.0'] })).toThrow(/isn't an IPv4 CIDR/);
    });
  });

  test('-c adminApiAllowCidrs needs the WAF', () => {
    const app = new cdk.App({ context: { adminApiAllowCidrs: '203.0.113.7/32' } });
    expect(() => new GatewayStack(app, 'NoWafLock', { ...INTERNAL, adminCaFile: CA_FILE })).toThrow(/adminApiAllowCidrs is a WAF rule/);
  });
});

// Which VPC: an existing one (vpcId, the usual case) or a new one (createVpc).
describe('VPC choice', () => {
  const EXISTING: GatewayStackProps = { ...PASS2, createVpc: undefined, vpcId: 'vpc-0123456789abcdef0' };
  test('pass 2 needs exactly one of vpcId and createVpc', () => {
    expect(() => synth({ ...PASS2, createVpc: undefined })).toThrow(/Choose the VPC: -c vpcId=vpc-\.\.\. .* -c createVpc=true/);
    expect(() => synth({ ...PASS2, vpcId: 'vpc-0123456789abcdef0' })).toThrow(/not both/);
  });
  test('createVpc creates the VPC; vpcId creates none', () => {
    synth(PASS2).resourceCountIs('AWS::EC2::VPC', 1);
    synth(EXISTING).resourceCountIs('AWS::EC2::VPC', 0);
  });
  describe('internal in an existing VPC', () => {
    const t = synth({ ...EXISTING, connectivity: 'internal' });
    test('creates no VPC, subnets or NAT gateway', () => {
      for (const type of ['AWS::EC2::VPC', 'AWS::EC2::Subnet', 'AWS::EC2::NatGateway', 'AWS::EC2::InternetGateway']) t.resourceCountIs(type, 0);
    });
    test('an internal load balancer, the console security group and the outputs the console reads', () => {
      t.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal' });
      t.hasResourceProperties('AWS::EC2::SecurityGroup', { GroupDescription: 'Gateway console API: the admin API on 8443' });
      for (const o of ['Connectivity', 'VpcId', 'PrivateSubnetIds', 'ConsoleSecurityGroupId']) expect(Object.keys(t.findOutputs(o))).toHaveLength(1);
    });
    test('tasks run without public IPs', () => {
      const svc = Object.values(t.findResources('AWS::ECS::Service'))[0] as any;
      expect(svc.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp).toBe('DISABLED');
    });
  });
});

// Logging and the opt-in settings behind the cdk-nag findings (see lib/nag.ts).
describe('logs and opt-in settings', () => {
  const template = synth(PASS2);
  test('a created VPC gets a flow log (all traffic) in a CloudWatch log group kept three months', () => {
    template.hasResourceProperties('AWS::EC2::FlowLog', { TrafficType: 'ALL', ResourceType: 'VPC', LogDestinationType: 'cloud-watch-logs' });
    template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/claude-gateway/vpc-flow-logs', RetentionInDays: 90 });
  });
  test('the load balancer writes access logs to a private, SSL-only bucket that expires them after 90 days', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
      LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 90, Status: 'Enabled' })] },
    });
    template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([{ Key: 'access_logs.s3.enabled', Value: 'true' }]),
    });
  });
  test('PutMetricData is limited by a cloudwatch:namespace condition that lets OTLP ingest through', () => {
    template.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({
      Action: 'cloudwatch:PutMetricData', Resource: '*', Condition: { StringEqualsIfExists: { 'cloudwatch:namespace': 'claude-gateway' } },
    })]) } });
  });
  // Client events (telemetry.forward_to logs: true): one log group kept as long as the audit log,
  // indexed for one-person reads, that the task role may write one stream of and nothing else.
  test('client events: a 90-day log group with field indexes, one stream, and a write grant on that stream only', () => {
    const groups = Object.values(template.findResources('AWS::Logs::LogGroup')).filter((g: any) => g.Properties.LogGroupName === '/claude-gateway/client-events') as any[];
    expect(groups).toHaveLength(1);
    expect(groups[0].Properties.RetentionInDays).toBe(90);
    const fields = groups[0].Properties.FieldIndexPolicies[0].Fields as string[];
    expect(fields).toEqual(expect.arrayContaining(['attributes.event.name', 'resource.attributes.user.email', 'attributes.request_id']));
    expect(fields.length).toBeLessThanOrEqual(20);
    template.hasResourceProperties('AWS::Logs::LogStream', { LogStreamName: 'claude-clients' });
    const writes = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[])
      .filter((s) => [s.Action].flat().includes('logs:PutLogEvents') && JSON.stringify(s.Resource).includes('client-events'));
    expect(writes).toEqual([{ Action: 'logs:PutLogEvents', Effect: 'Allow', Resource: 'arn:aws:logs:us-east-1:111122223333:log-group:/claude-gateway/client-events:log-stream:claude-clients' }]);
    template.hasOutput('ClientEventsLogGroupName', { Value: '/claude-gateway/client-events' });
  });
  test('Multi-AZ and Container Insights are off by default and on when asked', () => {
    template.hasResourceProperties('AWS::RDS::DBInstance', { MultiAZ: false });
    expect(JSON.stringify(template.findResources('AWS::ECS::Cluster'))).not.toContain('containerInsights');
    const on = synth({ ...PASS2, dbMultiAz: true, containerInsights: true });
    on.hasResourceProperties('AWS::RDS::DBInstance', { MultiAZ: true });
    on.hasResourceProperties('AWS::ECS::Cluster', { ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }] });
  });
});
