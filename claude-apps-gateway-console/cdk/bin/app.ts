#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { ConsoleStack } from '../lib/console-stack';
import { addNagSuppressions } from '../lib/nag';

/**
 * Admin Center for the Claude apps gateway: an add-on stack beside claude-apps-gateway.
 * Context (-c key=value), normally passed by scripts/deploy.sh from .env:
 *   gatewayStackName   default ClaudeGatewayStack
 *   gatewayName        default claude-gateway
 *   gatewayPublicUrl   required
 *   gatewayVersion     optional, shown in the UI
 *   adminMtls          default true: the admin API is called on the gateway's mutual-TLS listener (<gatewayPublicUrl>:8443) with the
 *                      client certificate in Secrets Manager <gatewayName>-admin-mtls-client; "false" for a pre-2026-10-14 gateway
 *   cognitoUserPoolId  required (the gateway's pool)
 *   cognitoDomain      required (Hosted UI domain prefix of that pool)
 *   adminGroup         default console-admins
 *   viewerGroup        default console-viewers
 *   adminEmail         required: the one console admin (made the only admin-group member on every deploy)
 *   defaultMonthlyCapUsd  monthly spend cap for people the console invites ("none" for no cap); editable in the console
 *   auditLogRetentionDays  days the console audit log is kept (CloudWatch retention value, or "never"); default 365
 *   sessionIdleMinutes     console sign-out after this many minutes without activity (5–1440); default 60
 *   sessionMaxHours        console sessions end after this many hours however active (1–168); default 12
 *   fixedEgress        true: the API Lambda gets one fixed public IP (console subnets + NAT + EIP in the gateway VPC) for
 *                      the gateway's admin API allowlist; gatewayVpcId and egressSubnetCidrs (a/26,b/26) override the defaults
 *   gatewaySubnetIds, gatewaySecurityGroupId (with gatewayVpcId)   an internal gateway
 *                      (CONNECTIVITY=internal): run the API Lambda in these private subnets with this security group, from
 *                      the gateway stack's outputs PrivateSubnetIds, ConsoleSecurityGroupId and VpcId (deploy.sh passes them)
 *   managedEditing     true: drafts + publish in the config bucket and the CodeBuild build project (default off)
 *   invocationLogs     Bedrock model invocation logging, metadata only, for the tokens of each
 *                      request on a person's page (default on; false leaves the account setting alone). An existing
 *                      account setting is kept, never replaced; the InvocationLogging output says which happened
 *   invocationLogsCheck  any value that changes per deploy (deploy.sh: the time), so each deploy checks that setting again
 *   quotaRequests      true: spend cap requests and approvals, with an Aurora Serverless v2
 *                      PostgreSQL database in the gateway's VPC (Data API); every pool member can request (default off)
 *   quotaDbMaxAcu      highest capacity of that database in ACU (1–256, default 2)
 *   gatewayDockerfile  optional: the gateway's Dockerfile for builds (default ../claude-apps-gateway/cdk/Dockerfile)
 *   configBucketName   optional: existing versioned bucket holding gateway.yaml history (imported, not created)
 *   domainName, certArn (us-east-1), zoneId, zoneName   optional custom hostname
 *   nag                true: run the cdk-nag AwsSolutions checks at synth (reasons for accepted findings: lib/nag.ts)
 */
const app = new cdk.App();
const ctx = (k: string) => app.node.tryGetContext(k) as string | undefined;
const need = (k: string) => { const v = ctx(k); if (!v) throw new Error(`Missing context -c ${k}=...`); return v; };

const stack = new ConsoleStack(app, ctx('stackName') ?? 'ClaudeConsoleStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: ctx('region') ?? process.env.CDK_DEFAULT_REGION ?? 'us-east-1' },
  description: 'Admin Center for the Claude apps gateway (add-on)',
  gatewayStackName: ctx('gatewayStackName') ?? 'ClaudeGatewayStack',
  gatewayName: ctx('gatewayName') ?? 'claude-gateway',
  gatewayPublicUrl: need('gatewayPublicUrl'),
  gatewayVersion: ctx('gatewayVersion'),
  adminMtls: ctx('adminMtls') !== 'false',
  cognitoUserPoolId: need('cognitoUserPoolId'),
  cognitoDomainPrefix: need('cognitoDomain'),
  adminGroupName: ctx('adminGroup') ?? 'console-admins',
  viewerGroupName: ctx('viewerGroup') || 'console-viewers',
  adminEmail: (() => { const e = need('adminEmail').trim(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error(`-c adminEmail=${e} is not an email address`); return e; })(),
  configBucketName: ctx('configBucketName') || undefined,
  domainName: ctx('domainName') || undefined,
  certArn: ctx('certArn') || undefined,
  zoneId: ctx('zoneId') || undefined,
  zoneName: ctx('zoneName') || undefined,
  onboarding: ctx('onboarding') === 'true',
  managedEditing: ctx('managedEditing') === 'true',
  invocationLogs: (() => { const v = ctx('invocationLogs')?.trim(); if (v && v !== 'true' && v !== 'false') throw new Error(`-c invocationLogs=${v}: use true or false`); return v !== 'false'; })(),
  invocationLogsCheck: ctx('invocationLogsCheck') || undefined,
  quotaRequests: ctx('quotaRequests') === 'true',
  quotaDbMaxAcu: (() => { const v = ctx('quotaDbMaxAcu')?.trim(); if (!v) return undefined; const n = Number(v); if (!Number.isFinite(n)) throw new Error(`-c quotaDbMaxAcu=${v} is not a number`); return n; })(),
  fixedEgress: ctx('fixedEgress') === 'true',
  gatewayNetwork: (() => {
    const subnetIds = ctx('gatewaySubnetIds')?.split(',').map((x) => x.trim()).filter(Boolean);
    const securityGroupId = ctx('gatewaySecurityGroupId')?.trim(), vpcId = ctx('gatewayVpcId')?.trim();
    if (!subnetIds?.length && !securityGroupId) return undefined;
    if (!subnetIds?.length || !securityGroupId || !vpcId) throw new Error('-c gatewaySubnetIds, gatewaySecurityGroupId and gatewayVpcId go together (the gateway stack outputs PrivateSubnetIds, ConsoleSecurityGroupId and VpcId)');
    return { vpcId, subnetIds, securityGroupId };
  })(),
  gatewayVpcId: ctx('gatewayVpcId') || undefined,
  egressSubnetCidrs: (() => { const v = ctx('egressSubnetCidrs')?.split(',').map((x) => x.trim()).filter(Boolean); if (!v) return undefined; if (v.length !== 2) throw new Error('-c egressSubnetCidrs needs two CIDRs, one per AZ'); return v as [string, string]; })(),
  gatewayDockerfile: ctx('gatewayDockerfile') || undefined,
  defaultMonthlyCapUsd: (() => { const v = ctx('defaultMonthlyCapUsd'); if (!v || v === 'none') return null; const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error(`-c defaultMonthlyCapUsd=${v} is not an amount`); return n; })(),
  // Validated against CloudWatch's allowed values in the stack (auditRetention); a bad value fails synth, not the deploy.
  // Range-checked in the stack (consoleSession); a bad value fails synth.
  sessionIdleMinutes: (() => { const v = ctx('sessionIdleMinutes')?.trim(); if (!v) return undefined; const n = Number(v); if (!Number.isInteger(n)) throw new Error(`-c sessionIdleMinutes=${v} is not a whole number of minutes`); return n; })(),
  sessionMaxHours: (() => { const v = ctx('sessionMaxHours')?.trim(); if (!v) return undefined; const n = Number(v); if (!Number.isInteger(n)) throw new Error(`-c sessionMaxHours=${v} is not a whole number of hours`); return n; })(),
  auditLogRetentionDays: (() => { const v = ctx('auditLogRetentionDays')?.trim(); if (!v) return undefined; if (v === 'never') return 'never' as const; const n = Number(v); if (!Number.isInteger(n)) throw new Error(`-c auditLogRetentionDays=${v} is not a number of days`); return n; })(),
});
if (ctx('nag') === 'true') {
  addNagSuppressions(stack, { customDomain: !!ctx('domainName') });
  cdk.Aspects.of(app).add(new AwsSolutionsChecks());
}
