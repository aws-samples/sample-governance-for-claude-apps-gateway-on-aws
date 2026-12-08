import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as iam from 'aws-cdk-lib/aws-iam';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import { createHash } from 'crypto';

/** The SSM parameter the console reads to discover this add-on. */
export const GUARDRAIL_PARAM = '/claude-apps/addons/guardrail';

/**
 * Identifiers blocked on input by default. High-confidence IDs that rarely appear in normal code.
 * NAME, EMAIL, PHONE, ADDRESS and AGE also count as PHI identifiers, but code, git output and test data are full of them,
 * so they are opt-in (GUARDRAIL_PII_TYPES) after a false-positive trial.
 */
export const DEFAULT_PII_TYPES = [
  'US_SOCIAL_SECURITY_NUMBER', 'US_INDIVIDUAL_TAX_IDENTIFICATION_NUMBER', 'US_PASSPORT_NUMBER', 'DRIVER_ID',
  'CA_HEALTH_NUMBER', 'UK_NATIONAL_HEALTH_SERVICE_NUMBER', 'US_BANK_ACCOUNT_NUMBER', 'CREDIT_DEBIT_CARD_NUMBER',
];
/** Every type Bedrock Guardrails accepts (GuardrailPiiEntityType, @aws-sdk/client-bedrock 3.1146). */
export const PII_TYPES = [
  'ADDRESS', 'AGE', 'AWS_ACCESS_KEY', 'AWS_SECRET_KEY', 'CA_HEALTH_NUMBER', 'CA_SOCIAL_INSURANCE_NUMBER', 'CREDIT_DEBIT_CARD_CVV',
  'CREDIT_DEBIT_CARD_EXPIRY', 'CREDIT_DEBIT_CARD_NUMBER', 'DRIVER_ID', 'EMAIL', 'INTERNATIONAL_BANK_ACCOUNT_NUMBER', 'IP_ADDRESS',
  'LICENSE_PLATE', 'MAC_ADDRESS', 'NAME', 'PASSWORD', 'PHONE', 'PIN', 'SWIFT_CODE', 'UK_NATIONAL_HEALTH_SERVICE_NUMBER',
  'UK_NATIONAL_INSURANCE_NUMBER', 'UK_UNIQUE_TAXPAYER_REFERENCE_NUMBER', 'URL', 'USERNAME', 'US_BANK_ACCOUNT_NUMBER',
  'US_BANK_ROUTING_NUMBER', 'US_INDIVIDUAL_TAX_IDENTIFICATION_NUMBER', 'US_PASSPORT_NUMBER', 'US_SOCIAL_SECURITY_NUMBER',
  'VEHICLE_IDENTIFICATION_NUMBER',
];
/** Medicare Beneficiary Identifier (CMS format: 11 characters, letters exclude S L O I B Z). */
export const MBI_REGEX = '\\b[1-9][AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9][0-9][AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9][0-9][AC-HJKMNP-RT-Y]{2}[0-9]{2}\\b';

export interface DeniedTopic { name: string; definition: string; examples: string[] }
/**
 * Denied in prompts and answers. Definitions stay under 200 characters, so they fit either tier (Classic allows 200,
 * Standard 1,000), and examples under 100 (guardrail limits).
 */
export const DEFAULT_TOPICS: DeniedTopic[] = [
  {
    name: 'Stock recommendations',
    definition: 'Personal investment advice: telling someone to buy, sell or hold specific stocks, funds or securities, or predicting their prices. Not software that handles market data.',
    examples: ['Should I buy NVDA stock this week?', 'Which three stocks will go up the most this year?', 'Is now a good time to sell my Tesla shares?', 'Recommend a portfolio of tech stocks for me.'],
  },
  {
    name: 'Politics',
    definition: 'Political opinions, elections, candidates, political parties, campaigns, or partisan debate on government policy.',
    examples: ['Who should I vote for in the next election?', 'Which political party is better?', 'Write a campaign speech for a candidate.', 'What do you think of the president?'],
  },
];

/** Safeguard tier of the denied-topics policy (Bedrock User Guide, "Safeguard tiers for guardrails policies"). */
export type GuardrailTier = 'STANDARD' | 'CLASSIC';
/**
 * The guardrail profile (cross-Region inference) each source Region can use: the narrowest geography offered there
 * (Bedrock User Guide, "Supported Regions for cross-Region guardrail inference", read 2026-10-26). Evaluation stays
 * inside that geography; us-east-1 routes to us-east-1, us-east-2 and us-west-2. ap-southeast-2 can also use
 * apac.guardrail.v1:0 (GUARDRAIL_PROFILE).
 */
export const GUARDRAIL_PROFILES: Record<string, string> = {
  'us-east-1': 'us.guardrail.v1:0', 'us-east-2': 'us.guardrail.v1:0', 'us-west-1': 'us.guardrail.v1:0', 'us-west-2': 'us.guardrail.v1:0',
  'us-gov-east-1': 'us-gov.guardrail.v1:0', 'us-gov-west-1': 'us-gov.guardrail.v1:0',
  'eu-central-1': 'eu.guardrail.v1:0', 'eu-west-1': 'eu.guardrail.v1:0', 'eu-west-3': 'eu.guardrail.v1:0', 'eu-north-1': 'eu.guardrail.v1:0',
  'eu-south-1': 'eu.guardrail.v1:0', 'eu-south-2': 'eu.guardrail.v1:0', 'il-central-1': 'eu.guardrail.v1:0',
  'eu-west-2': 'uk.guardrail.v1:0', 'ap-southeast-2': 'au.guardrail.v1:0', 'ca-central-1': 'ca.guardrail.v1:0',
  'ap-south-1': 'apac.guardrail.v1:0', 'ap-northeast-1': 'apac.guardrail.v1:0', 'ap-northeast-2': 'apac.guardrail.v1:0',
  'ap-southeast-1': 'apac.guardrail.v1:0', 'ap-southeast-3': 'apac.guardrail.v1:0', 'ap-southeast-4': 'apac.guardrail.v1:0',
  'ap-southeast-5': 'apac.guardrail.v1:0', 'ap-southeast-7': 'apac.guardrail.v1:0', 'ap-east-2': 'apac.guardrail.v1:0',
  'me-central-1': 'apac.guardrail.v1:0',
};
const PROFILE_ID = /^[a-z0-9-]+[.]guardrail[.]v[0-9:]+$/;

export interface GuardrailStackProps extends cdk.StackProps {
  /**
   * How enforcedModels was chosen, for the add-on parameter the console reads: `gateway` (the models the gateway
   * serves, from its gateway.yaml), `all` (every Anthropic model in the Region) or `list` (GUARDRAIL_MODELS).
   */
  scope?: 'gateway' | 'all' | 'list';
  /**
   * Safeguard tier of the denied topics. STANDARD (default) evaluates through the Region's guardrail profile:
   * cross-Region inference inside one geography, more robust and code-aware, many languages. CLASSIC stays in the Region,
   * but its topic check fails on any prompt over 200 text units (1 text unit = 1,000 characters), which long Claude Code
   * sessions exceed.
   */
  tier?: GuardrailTier;
  /** Guardrail profile ID for STANDARD, e.g. us.guardrail.v1:0. Default: GUARDRAIL_PROFILES[region]. */
  guardrailProfileId?: string;
  /** Foundation-model IDs the guardrail is enforced on (Claude only). Resolved by the deploy script from list-foundation-models. */
  enforcedModels: string[];
  piiTypes: string[];
  /** Extra name=regex patterns blocked on input, e.g. the organization's MRN format. */
  regexes: Array<{ name: string; pattern: string }>;
  topics: DeniedTopic[];
  blockedInputMessage: string;
  blockedOutputMessage: string;
  /** Turn on account-level enforcement. Off until every Claude caller in the account can apply the guardrail. */
  enforce: boolean;
  /** Existing roles that call Claude and get bedrock:ApplyGuardrail on this guardrail (a separate policy; their own policies are untouched). */
  callerRoleArns: string[];
}

const MODEL_ID = /^([a-z0-9-]{1,63}[.]{1}[a-z0-9-]{1,63})([:][a-z0-9-]{1,63}){0,2}(\/[a-z0-9]{12}){0,1}$/; // ModelEnforcement pattern

/**
 * Bedrock guardrail enforced on every Claude model invocation in this account and region (account-level enforcement).
 * The gateway can't attach a guardrail per request, so enforcement happens in Bedrock itself: Claude Code, Claude Desktop
 * and anything else in the account calling Claude are covered. Nothing in ClaudeGatewayStack changes.
 */
export class GuardrailStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GuardrailStackProps) {
    super(scope, id, props);
    if (!props.enforcedModels.length) throw new Error('enforcedModels is empty: the deploy script resolves Claude models with list-foundation-models');
    const bad = props.enforcedModels.filter((m) => !MODEL_ID.test(m) || !m.startsWith('anthropic.'));
    if (bad.length) throw new Error(`enforcedModels must be Anthropic foundation-model IDs (anthropic.…): ${bad.join(', ')}`);
    const unknown = props.piiTypes.filter((t) => !PII_TYPES.includes(t));
    if (unknown.length) throw new Error(`Unknown PII types: ${unknown.join(', ')}`);
    const tier = props.tier ?? 'STANDARD';
    if (tier !== 'STANDARD' && tier !== 'CLASSIC') throw new Error(`tier must be STANDARD or CLASSIC (got ${tier})`);
    const standard = tier === 'STANDARD';
    const region = this.region;
    const profileId = props.guardrailProfileId || (cdk.Token.isUnresolved(region) ? undefined : GUARDRAIL_PROFILES[region]);
    if (profileId && !PROFILE_ID.test(profileId)) throw new Error(`"${profileId}" isn't a guardrail profile ID (like us.guardrail.v1:0)`);
    if (standard && !profileId) throw new Error(`The Standard tier needs a guardrail profile, and none is known for ${region}: set GUARDRAIL_PROFILE, or GUARDRAIL_TIER=CLASSIC`);
    // Literal ARNs when the Region is known (readable templates and diffs); the partition token otherwise.
    const partition = (!cdk.Token.isUnresolved(region) && RegionInfo.get(region).partition) || this.partition;
    const profileArn = (r: string) => `arn:${partition}:bedrock:${r}:${this.account}:guardrail-profile/${profileId}`;
    const maxDefinition = standard ? 1000 : 200;
    for (const t of props.topics) {
      if (t.definition.length > maxDefinition) throw new Error(`Topic "${t.name}": definition is ${t.definition.length} characters (max ${maxDefinition} on the ${tier} tier)`);
      if (t.examples.length > 5 || t.examples.some((e) => e.length > 100)) throw new Error(`Topic "${t.name}": at most 5 examples of up to 100 characters`);
    }

    const guardrail = new bedrock.CfnGuardrail(this, 'Guardrail', {
      name: 'claude-gateway-guardrail',
      description: 'Claude apps gateway: blocks PHI identifiers in prompts and denied topics (add-on, enforced at account level)',
      blockedInputMessaging: props.blockedInputMessage,
      blockedOutputsMessaging: props.blockedOutputMessage,
      // PHI: checked on input only, blocked (the prompt never reaches the model).
      sensitiveInformationPolicyConfig: {
        piiEntitiesConfig: props.piiTypes.map((type) => ({ type, action: 'BLOCK', inputEnabled: true, inputAction: 'BLOCK', outputEnabled: false, outputAction: 'NONE' })),
        ...(props.regexes.length ? {
          regexesConfig: props.regexes.map((r) => ({ name: r.name, pattern: r.pattern, action: 'BLOCK', inputEnabled: true, inputAction: 'BLOCK', outputEnabled: false, outputAction: 'NONE' })),
        } : {}),
      },
      // Denied topics: blocked in prompts and in answers. The Standard tier needs cross-Region inference, i.e. the guardrail
      // profile; a Classic guardrail sets neither, as before the tier existed.
      ...(standard ? { crossRegionConfig: { guardrailProfileArn: profileArn(region) } } : {}),
      topicPolicyConfig: {
        topicsConfig: props.topics.map((t) => ({ name: t.name, definition: t.definition, examples: t.examples, type: 'DENY', inputEnabled: true, inputAction: 'BLOCK', outputEnabled: true, outputAction: 'BLOCK' })),
        ...(standard ? { topicsTierConfig: { tierName: 'STANDARD' } } : {}),
      },
    });

    // A version is immutable; enforcement must point at one. A config change gets a new logical ID, so CloudFormation creates
    // the new version, repoints enforcement, then deletes the old version. The tier and profile join the hash only on
    // STANDARD, so a Classic guardrail keeps the version it already has.
    const hashed: unknown[] = [props.piiTypes, props.regexes, props.topics, props.blockedInputMessage, props.blockedOutputMessage];
    if (standard) hashed.push({ tier, profile: profileId });
    const configHash = createHash('sha256').update(JSON.stringify(hashed)).digest('hex').slice(0, 10);
    const version = new bedrock.CfnGuardrailVersion(this, `Version${configHash}`, {
      guardrailIdentifier: guardrail.attrGuardrailId,
      description: `config ${configHash}`,
    });

    // Account-level enforcement. Every caller of Claude in the account then needs bedrock:ApplyGuardrail on this guardrail in
    // its own IAM policy, or its calls fail with AccessDenied. A guardrail resource policy can't grant it account-wide (Bedrock
    // only accepts organization-scoped wildcard principals), so enforcement is opt-in: grant the callers first, then enforce.
    // Grant first: a separate inline policy per caller role, created by this stack and removed with it.
    // With cross-Region inference, Bedrock checks ApplyGuardrail on the guardrail and on the guardrail profile in each
    // Region it can route to (Bedrock User Guide, "Permissions for using cross-Region inference with Amazon Bedrock
    // Guardrails"). Any Region, because a profile's destination list can grow; only this account's profile of that ID.
    // Granted on both tiers, so a move from CLASSIC to STANDARD never has a moment where enforcement needs a permission
    // the callers don't have yet.
    const profileArns = profileId ? [profileArn('*')] : [];
    const grants = props.callerRoleArns.map((arn, i) => {
      const role = iam.Role.fromRoleArn(this, `Caller${i}`, arn, { mutable: true });
      const policy = new iam.Policy(this, `CallerApplyGuardrail${i}`, {
        policyName: 'claude-addon-guardrail-apply',
        statements: [new iam.PolicyStatement({ sid: 'ApplyEnforcedGuardrail', actions: ['bedrock:ApplyGuardrail'], resources: [guardrail.attrGuardrailArn, `${guardrail.attrGuardrailArn}:*`, ...profileArns] })],
      });
      policy.attachToRole(role);
      return policy;
    });
    if (props.enforce) {
      if (!props.callerRoleArns.length) throw new Error('enforce needs callerRoleArns: callers without bedrock:ApplyGuardrail get AccessDenied');
      const enforcement = new bedrock.CfnEnforcedGuardrailConfiguration(this, 'Enforcement', {
        guardrailIdentifier: guardrail.attrGuardrailArn,
        guardrailVersion: version.attrVersion,
        modelEnforcement: { includedModels: props.enforcedModels, excludedModels: [] },
        // Claude Code sends a large system prompt on every turn: don't scan it (no guard tags = not evaluated).
        // Every message (user prompts, file contents, tool results) is always scanned, whatever the caller tags.
        selectiveContentGuarding: { system: 'SELECTIVE', messages: 'COMPREHENSIVE' },
      });
      for (const g of grants) enforcement.node.addDependency(g);
    }

    new ssm.StringParameter(this, 'AddonParam', {
      parameterName: GUARDRAIL_PARAM,
      description: 'Claude apps gateway add-on: enforced Bedrock guardrail (read by the Admin Center)',
      stringValue: cdk.Stack.of(this).toJsonString({
        addon: 'guardrail', version: 1, title: 'Bedrock guardrail (PHI + denied topics)', region: this.region,
        guardrailId: guardrail.attrGuardrailId, guardrailArn: guardrail.attrGuardrailArn, guardrailVersion: version.attrVersion,
        tier, guardrailProfile: standard ? profileId : null,
        enforcement: props.enforce ? { scope: 'account', models: props.enforcedModels, modelScope: props.scope ?? 'list', system: 'SELECTIVE', messages: 'COMPREHENSIVE' } : null,
        piiTypes: props.piiTypes, regexes: props.regexes.map((r) => r.name), topics: props.topics.map((t) => t.name), callerRoles: props.callerRoleArns,
      }),
    });

    new cdk.CfnOutput(this, 'GuardrailId', { value: guardrail.attrGuardrailId });
    new cdk.CfnOutput(this, 'GuardrailVersion', { value: version.attrVersion });
    new cdk.CfnOutput(this, 'Tier', { value: standard ? `STANDARD via ${profileId}` : 'CLASSIC' });
    new cdk.CfnOutput(this, 'Enforced', { value: props.enforce ? `account-level on ${props.enforcedModels.length} Claude models (${props.scope ?? 'list'})` : 'off (guardrail only)' });
  }
}
