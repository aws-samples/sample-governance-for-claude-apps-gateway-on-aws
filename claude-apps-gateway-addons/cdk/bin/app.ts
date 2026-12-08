#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { addNagSuppressions } from '../lib/nag';
import { WebSearchStack } from '../lib/websearch-stack';
import { DEFAULT_PII_TYPES, DEFAULT_TOPICS, GuardrailStack, MBI_REGEX, type GuardrailTier } from '../lib/guardrail-stack';
/**
 * Opt-in add-ons for the Claude apps gateway. Each add-on is its own stack; nothing here changes ClaudeGatewayStack
 * or ClaudeConsoleStack. Context (-c key=value), normally passed by scripts/deploy.sh from .env:
 *   region             default us-east-1
 *   cognitoUserPoolId  required (the gateway's pool)
 *   websearchAllowedGroups  comma-separated Cognito groups allowed to search; empty = anyone in the pool
 *   websearchCallbackPort   OAuth loopback port on users' machines; default 53280
 *   websearchExcludeDomains comma-separated root domains never returned in search results (max 100)
 */
const app = new cdk.App();
const ctx = (k: string) => app.node.tryGetContext(k) as string | undefined;
const need = (k: string) => { const v = ctx(k); if (!v) throw new Error(`Missing context -c ${k}=...`); return v; };
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: ctx('region') ?? process.env.CDK_DEFAULT_REGION ?? 'us-east-1' };

new WebSearchStack(app, 'ClaudeAddonWebSearch', {
  env,
  description: 'Claude apps gateway add-on: web search (AgentCore Gateway + Web Search connector)',
  cognitoUserPoolId: need('cognitoUserPoolId'),
  allowedGroups: (ctx('websearchAllowedGroups') ?? '').split(',').map((g) => g.trim()).filter(Boolean),
  callbackPort: Number(ctx('websearchCallbackPort') || 53280),
  excludeDomains: (ctx('websearchExcludeDomains') ?? '').split(',').map((d) => d.trim()).filter(Boolean),
});

// Guardrail add-on. Synthesized only when the deploy script passes the Claude model list (it resolves them with
// list-foundation-models), so deploying web search alone never needs it.
const list = (k: string) => (ctx(k) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
if (ctx('guardrailModels')) {
  new GuardrailStack(app, 'ClaudeAddonGuardrail', {
    env,
    description: 'Claude apps gateway add-on: Bedrock guardrail enforced on Claude models (PHI on input, denied topics)',
    enforcedModels: list('guardrailModels'),
    piiTypes: ctx('guardrailPiiTypes') ? list('guardrailPiiTypes') : DEFAULT_PII_TYPES,
    // name=regex;name=regex  (MBI is on unless guardrailMbi=false)
    regexes: [
      ...(ctx('guardrailMbi') === 'false' ? [] : [{ name: 'medicare-beneficiary-id', pattern: MBI_REGEX }]),
      ...(ctx('guardrailRegexes') ?? '').split(';').map((p) => p.trim()).filter(Boolean).map((p) => { const i = p.indexOf('='); if (i < 1) throw new Error(`guardrailRegexes entry "${p}" must be name=regex`); return { name: p.slice(0, i).trim(), pattern: p.slice(i + 1).trim() }; }),
    ],
    topics: DEFAULT_TOPICS,
    // How the deploy script chose guardrailModels (gateway | all | list).
    scope: (['gateway', 'all', 'list'] as const).find((x) => x === ctx('guardrailScope')) ?? 'list',
    // STANDARD unless guardrailTier=CLASSIC; the profile defaults to the Region's (GUARDRAIL_PROFILES).
    tier: (ctx('guardrailTier') || 'STANDARD').toUpperCase() as GuardrailTier,
    guardrailProfileId: ctx('guardrailProfile') || undefined,
    enforce: ctx('guardrailEnforce') === 'true',
    callerRoleArns: list('guardrailCallerRoles'),
    blockedInputMessage: ctx('guardrailBlockedInput') || 'Blocked by your organization\'s AI policy: this request appears to contain protected health information (PHI) or a restricted topic (stock recommendations, politics). Remove it and try again.',
    blockedOutputMessage: ctx('guardrailBlockedOutput') || 'Blocked by your organization\'s AI policy: the answer touched a restricted topic (stock recommendations, politics).',
  });
}
// -c nag=true: run the cdk-nag AwsSolutions checks at synth (reasons for accepted findings: lib/nag.ts).
if (ctx('nag') === 'true') {
  for (const s of app.node.children) if (s instanceof cdk.Stack) addNagSuppressions(s);
  cdk.Aspects.of(app).add(new AwsSolutionsChecks());
}
