#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { Connectivity, GatewayStack } from '../lib/claude-gateway-stack';
import { addNagSuppressions } from '../lib/nag';

/**
 * CDK entry point for the Claude apps gateway on ECS Fargate (Bedrock upstream).
 *
 * This is a WORKED EXAMPLE, not a supported production artifact. It provisions
 * the SAME Fargate deployment as setup.sh; the two are kept in sync.
 *
 * Two-pass deploy (the only forced ordering is image-must-exist-before-service):
 *   Pass 1:  cdk deploy --context imageReady=false   # creates the ECR repo only
 *   build + push the image (binary download + SHA-verify happens OUTSIDE CDK)
 *   Pass 2:  cdk deploy --context imageReady=true    # full stack incl. the service
 *
 * Context vars (pass with -c key=value, or set in cdk.json / cdk.context.json):
 *   RUNTIME / INFRA (consumed by the stack):
 *     region          region the STACK deploys into — VPC/ALB/RDS/ECR/ECS
 *                     (default: CDK_DEFAULT_REGION or us-east-1)
 *     bedrockRegion   region of the Bedrock endpoint the task calls — the upstream
 *                     `region:` + inference-profile ARN (default: region). A US Region:
 *                     the gateway uses us.anthropic.* (US geo) inference profiles
 *     gatewayName     name prefix for repo/cluster/service/secrets/log group (default: claude-gateway)
 *     connectivity        how the gateway is reached, no default   (required for pass 2)
 *                       public    internet-facing ALB, tasks with public IPs, no NAT gateway, WAF on (Option 1)
 *                       internal  internal ALB, tasks in private subnets, one NAT gateway, WAF off (Option 2)
 *     publicUrl       the gateway's https origin, e.g. https://claude-gateway.example.com   (required)
 *     imageTag        default of the ImageTag stack parameter, used when the stack is CREATED (default: the
 *                     claudeVersion below). An existing stack keeps its deployed tag on `cdk deploy`; move it with
 *                     `cdk deploy --parameters ImageTag=<tag>` or the console's Deploy.
 *     certArn         ACM cert ARN for publicUrl's hostname — IMPORTED   (required for pass 2)
 *     zoneName        Route 53 hosted-zone name (holds the A-record)   (required for pass 2)
 *     zoneId          hosted-zone id (optional; without it a PRIVATE zone named zoneName is looked up)
 *     ingressCidr     VPN/corp CLIENT CIDRs developers connect from, comma-separated — NOT the VPC CIDR
 *                     (required for pass 2; connectivity=public may use 0.0.0.0/0). ingressCidrs is the same.
 *     waf             "true"/"false": AWS WAF in front of the ALB (default: on for public, off for internal)
 *     vpcId           the existing VPC the gateway runs in   (pass 2: this or createVpc)
 *     createVpc       "true": create a new VPC (10.30.0.0/16, two AZs) instead of using vpcId
 *     createVpcEndpoints  "false" to skip VPC endpoint creation when reusing a VPC
 *                     (`vpcId`) that already has them; default true (optional)
 *     imageReady      "false" for pass 1 (repo only), "true"/unset for pass 2
 *     wafEnforce      "false": the unknown-path, strict rate and anonymous-IP WAF rules only count (default: block)
 *     adminApiAllowCidrs  comma-separated IPv4 CIDRs allowed to call the admin API /v1/organizations/* (e.g. the
 *                     console's egress IP); unset = no WAF restriction on the admin API (its keys still apply)
 *     adminCaFile     PEM of the CA that signs admin API client certificates; trust store of the mutual-TLS
 *                     listener on 8443 (default: cdk/mtls/admin-ca.pem, created by setup.sh / README)
 *     adminApiPublic  "true": /v1/organizations/* also answers on 443 without a client certificate. Migration
 *                     aid for switching the console to 8443 without a gap; default false (443 answers 403)
 *     adminIngressCidrs  comma-separated sources admitted on 8443 (admin API, mutual TLS).
 *                     Default: ingressCidr with connectivity=internal; with public, adminApiAllowCidrs or nobody.
 *                     0.0.0.0/0 only on purpose (mutual TLS and the admin keys are then the only lock)
 *     dbMultiAz       "true": the database runs Multi-AZ (default false)
 *     containerInsights  "true": CloudWatch Container Insights on the cluster (default false)
 *     bpaExclusion    "true": a VPC Block Public Access exclusion for the gateway's VPC
 *                     (connectivity=public in an account with BPA on; default false)
 *     nag             "true": run the cdk-nag AwsSolutions checks at synth (reasons for accepted findings: lib/nag.ts)
 *   BUILD-TIME (stamped into the image by stamp-config.sh; shown here for parity,
 *   not passed to the running task — changing them means a new image, by design):
 *     claudeVersion   default 2.1.319
 *     oidcIssuer, oidcClientId, allowedEmailDomains
 */
const app = new cdk.App();

const ctx = (k: string): string | undefined => app.node.tryGetContext(k);
const region = ctx('region') ?? process.env.CDK_DEFAULT_REGION ?? 'us-east-1';
// Region of the Bedrock endpoint the task calls. Defaults to the deploy region
// (the common single-region case); set -c bedrockRegion to point the upstream +
// the inference-profile IAM ARN at a different region. NOTE: cross-region Bedrock
// also needs the VPC Bedrock interface endpoint reworked — see the stack.
const bedrockRegion = ctx('bedrockRegion') ?? region;
const claudeVersion = ctx('claudeVersion') ?? '2.1.319';   // same pin as scripts/setup.sh
// Comma-separated lists, and the WAF switch (the stack validates the values).
const list = (v: string | undefined): string[] | undefined => v?.split(',').map((x) => x.trim()).filter(Boolean);
const waf = ctx('waf');
if (waf !== undefined && waf !== 'true' && waf !== 'false') throw new Error(`-c waf=${waf}: use true or false`);
const createVpc = ctx('createVpc');
if (createVpc !== undefined && createVpc !== 'true' && createVpc !== 'false') throw new Error(`-c createVpc=${createVpc}: use true or false`);
// -c imageTag no longer moves a deployed stack's image (see ImageTag in the stack). Say so,
// so nobody waits for a rollout that won't happen.
if (ctx('imageTag')) console.warn(`note: -c imageTag=${ctx('imageTag')} only sets the ImageTag parameter's default (stack creation). An existing stack keeps its deployed tag; to move it: cdk deploy --parameters ImageTag=${ctx('imageTag')}`);

new GatewayStack(app, 'ClaudeGatewayStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region },
  description: 'Claude apps gateway on ECS Fargate with Amazon Bedrock (worked example)',
  gatewayName: ctx('gatewayName'),
  bedrockRegion,
  publicUrl: ctx('publicUrl'),
  imageTag: ctx('imageTag') ?? claudeVersion,
  certArn: ctx('certArn'),
  zoneName: ctx('zoneName'),
  zoneId: ctx('zoneId'),
  connectivity: ctx('connectivity') as Connectivity | undefined,
  ingressCidrs: list(ctx('ingressCidrs') ?? ctx('ingressCidr')),
  waf: waf === undefined ? undefined : waf === 'true',
  vpcId: ctx('vpcId'),
  createVpc: createVpc === 'true',
  // Default true; only 'false' opts out (for a reused VPC that already has endpoints).
  createVpcEndpoints: ctx('createVpcEndpoints') !== 'false',
  // Pass 1 sets imageReady=false to create just the ECR repo; pass 2 (default)
  // deploys the full stack including the Fargate service.
  imageReady: ctx('imageReady') !== 'false',
  adminCaFile: ctx('adminCaFile'),
  adminApiPublic: ctx('adminApiPublic') === 'true',
  adminIngressCidrs: list(ctx('adminIngressCidrs')),
  dbMultiAz: ctx('dbMultiAz') === 'true',
  containerInsights: ctx('containerInsights') === 'true',
  bpaExclusion: ctx('bpaExclusion') === 'true',
});
// -c nag=true: the cdk-nag AwsSolutions checks, with the reasons in lib/nag.ts.
if (ctx('nag') === 'true') {
  for (const s of app.node.children) if (s instanceof cdk.Stack) addNagSuppressions(s);
  cdk.Aspects.of(app).add(new AwsSolutionsChecks());
}
app.synth();
