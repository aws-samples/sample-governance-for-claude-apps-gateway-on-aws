import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { createHash } from 'crypto';
import { DEFAULT_PII_TYPES, DEFAULT_TOPICS, GUARDRAIL_PARAM, GuardrailStack, GuardrailStackProps, MBI_REGEX } from '../lib/guardrail-stack';

const MODELS = ['anthropic.claude-opus-5-5', 'anthropic.claude-haiku-4-5-20251001-v1:0'];
const base: GuardrailStackProps = {
  env: { account: '111111111111', region: 'us-east-1' }, enforcedModels: MODELS, piiTypes: DEFAULT_PII_TYPES,
  regexes: [{ name: 'medicare-beneficiary-id', pattern: MBI_REGEX }], topics: DEFAULT_TOPICS, blockedInputMessage: 'in', blockedOutputMessage: 'out', enforce: true,
  callerRoleArns: ['arn:aws:iam::111111111111:role/GatewayTaskRole', 'arn:aws:iam::111111111111:role/ConsoleApiRole'],
};
const synth = (over: Partial<GuardrailStackProps> = {}) => Template.fromStack(new GuardrailStack(new cdk.App(), 'G', { ...base, ...over }));

describe('GuardrailStack', () => {
  test('PHI identifiers and patterns are blocked on input only', () => {
    const t = synth();
    const g = Object.values(t.findResources('AWS::Bedrock::Guardrail'))[0] as { Properties: { SensitiveInformationPolicyConfig: { PiiEntitiesConfig: Array<Record<string, unknown>>; RegexesConfig: Array<Record<string, unknown>> } } };
    const pii = g.Properties.SensitiveInformationPolicyConfig.PiiEntitiesConfig;
    expect(pii.map((p) => p.Type)).toEqual(DEFAULT_PII_TYPES);
    for (const p of [...pii, ...g.Properties.SensitiveInformationPolicyConfig.RegexesConfig]) {
      expect(p).toMatchObject({ InputEnabled: true, InputAction: 'BLOCK', OutputEnabled: false });
    }
  });

  test('stock recommendations and politics are denied in prompts and answers', () => {
    synth().hasResourceProperties('AWS::Bedrock::Guardrail', { TopicPolicyConfig: { TopicsConfig: [
      Match.objectLike({ Name: 'Stock recommendations', Type: 'DENY', InputAction: 'BLOCK', OutputAction: 'BLOCK' }),
      Match.objectLike({ Name: 'Politics', Type: 'DENY', InputAction: 'BLOCK', OutputAction: 'BLOCK' }),
    ] } });
  });

  test('enforced on the Claude models only, skipping the system prompt but scanning every message', () => {
    synth().hasResourceProperties('AWS::Bedrock::EnforcedGuardrailConfiguration', {
      GuardrailVersion: { 'Fn::GetAtt': [Match.stringLikeRegexp('^Version'), 'Version'] },
      ModelEnforcement: { IncludedModels: MODELS, ExcludedModels: [] },
      SelectiveContentGuarding: { System: 'SELECTIVE', Messages: 'COMPREHENSIVE' },
    });
  });

  test('enforcement is opt-in', () => {
    expect(Object.keys(synth({ enforce: false }).findResources('AWS::Bedrock::EnforcedGuardrailConfiguration'))).toHaveLength(0);
    expect(Object.keys(synth().findResources('AWS::Bedrock::EnforcedGuardrailConfiguration'))).toHaveLength(1);
    expect(Object.keys(synth().findResources('AWS::Bedrock::ResourcePolicy'))).toHaveLength(0);
  });

  test('each caller role gets ApplyGuardrail on this guardrail and its guardrail profile only, before enforcement starts', () => {
    const t = synth();
    const pols = t.findResources('AWS::IAM::Policy');
    expect(Object.values(pols).map((p) => (p as { Properties: { Roles: string[] } }).Properties.Roles)).toEqual([['GatewayTaskRole'], ['ConsoleApiRole']]);
    t.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: [Match.objectLike({ Action: 'bedrock:ApplyGuardrail',
      Resource: [{ 'Fn::GetAtt': ['Guardrail', 'GuardrailArn'] }, Match.anyValue(), 'arn:aws:bedrock:*:111111111111:guardrail-profile/us.guardrail.v1:0'] })] } });
    const enf = Object.values(t.findResources('AWS::Bedrock::EnforcedGuardrailConfiguration'))[0] as { DependsOn: string[] };
    expect(enf.DependsOn).toEqual(expect.arrayContaining(Object.keys(pols)));
    expect(() => synth({ callerRoleArns: [] })).toThrow(/callerRoleArns/);
  });

  test('a config change creates a new guardrail version; the same config keeps it', () => {
    const v = (t: Template) => Object.keys(t.findResources('AWS::Bedrock::GuardrailVersion'));
    expect(v(synth())).toEqual(v(synth()));
    expect(v(synth({ piiTypes: [...DEFAULT_PII_TYPES, 'NAME'] }))).not.toEqual(v(synth()));
    // The tier is part of the version. Classic hashes exactly what the stack hashed before tiers existed, so a guardrail
    // deployed then keeps its version (and enforcement doesn't move) when it stays on Classic.
    expect(v(synth({ tier: 'CLASSIC' }))).not.toEqual(v(synth()));
    const before = createHash('sha256').update(JSON.stringify([base.piiTypes, base.regexes, base.topics, base.blockedInputMessage, base.blockedOutputMessage])).digest('hex').slice(0, 10);
    expect(v(synth({ tier: 'CLASSIC' }))).toEqual([`Version${before}`]);
  });

  describe('safeguard tier', () => {
    const g = (t: Template) => (Object.values(t.findResources('AWS::Bedrock::Guardrail'))[0] as { Properties: Record<string, any> }).Properties;
    const PROFILE = 'arn:aws:bedrock:us-east-1:111111111111:guardrail-profile/us.guardrail.v1:0';
    test('Standard by default: denied topics on the Standard tier through the Region\'s guardrail profile', () => {
      const p = g(synth());
      expect(p.TopicPolicyConfig.TopicsTierConfig).toEqual({ TierName: 'STANDARD' });
      expect(p.CrossRegionConfig).toEqual({ GuardrailProfileArn: PROFILE });
    });
    test('the profile follows the Region\'s geography, or GUARDRAIL_PROFILE', () => {
      const at = (region: string, over: Partial<GuardrailStackProps> = {}) => g(synth({ env: { account: '111111111111', region }, ...over })).CrossRegionConfig.GuardrailProfileArn;
      expect(at('eu-west-1')).toBe('arn:aws:bedrock:eu-west-1:111111111111:guardrail-profile/eu.guardrail.v1:0');
      expect(at('eu-west-2')).toBe('arn:aws:bedrock:eu-west-2:111111111111:guardrail-profile/uk.guardrail.v1:0');
      expect(at('ap-southeast-2', { guardrailProfileId: 'apac.guardrail.v1:0' })).toBe('arn:aws:bedrock:ap-southeast-2:111111111111:guardrail-profile/apac.guardrail.v1:0');
      expect(() => synth({ env: { account: '111111111111', region: 'sa-east-1' } })).toThrow(/no(ne)? .*known for sa-east-1|GUARDRAIL_PROFILE/);
      expect(() => synth({ guardrailProfileId: 'us-east-1' })).toThrow(/guardrail profile ID/);
    });
    test('Classic sets neither the tier nor cross-Region inference (the guardrail as deployed before)', () => {
      const p = g(synth({ tier: 'CLASSIC' }));
      expect(p.TopicPolicyConfig.TopicsTierConfig).toBeUndefined();
      expect(p).not.toHaveProperty('CrossRegionConfig');
      expect(() => synth({ tier: 'FAST' as never })).toThrow(/STANDARD or CLASSIC/);
    });
    test('callers can apply the guardrail through the profile in any Region it routes to, on both tiers', () => {
      for (const tier of ['STANDARD', 'CLASSIC'] as const) {
        const pols = Object.values(synth({ tier }).findResources('AWS::IAM::Policy')) as Array<{ Properties: { PolicyDocument: { Statement: Array<{ Resource: unknown[] }> } } }>;
        for (const p of pols) expect(p.Properties.PolicyDocument.Statement[0].Resource).toContainEqual('arn:aws:bedrock:*:111111111111:guardrail-profile/us.guardrail.v1:0');
      }
    });
    test('topic definitions: up to 1,000 characters on Standard, 200 on Classic', () => {
      const long = [{ name: 'x', definition: 'd'.repeat(600), examples: [] }];
      expect(() => synth({ topics: long })).not.toThrow();
      expect(() => synth({ topics: long, tier: 'CLASSIC' })).toThrow(/max 200 on the CLASSIC tier/);
      expect(() => synth({ topics: [{ name: 'x', definition: 'd'.repeat(1001), examples: [] }] })).toThrow(/max 1000/);
    });
    test('the model list and how it was chosen reach the parameter; the list alone never changes the guardrail version', () => {
    const v = (t: Template) => Object.keys(t.findResources('AWS::Bedrock::GuardrailVersion'));
    const gw = synth({ enforcedModels: ['anthropic.claude-opus-5-5'], scope: 'gateway' });
    expect(v(gw)).toEqual(v(synth()));
    gw.hasResourceProperties('AWS::Bedrock::EnforcedGuardrailConfiguration', { ModelEnforcement: { IncludedModels: ['anthropic.claude-opus-5-5'], ExcludedModels: [] } });
    const param = JSON.stringify((Object.values(gw.findResources('AWS::SSM::Parameter'))[0] as { Properties: { Value: unknown } }).Properties.Value);
    expect(param).toContain('\\"modelScope\\":\\"gateway\\"');
  });
  test('the add-on parameter says which tier and profile', () => {
      const t = synth();
      const v = (Object.values(t.findResources('AWS::SSM::Parameter'))[0] as { Properties: { Value: unknown } }).Properties.Value;
      expect(JSON.stringify(v)).toContain('\\"tier\\":\\"STANDARD\\"');
      expect(JSON.stringify(v)).toContain('\\"guardrailProfile\\":\\"us.guardrail.v1:0\\"');
    });
  });

  test('publishes the add-on parameter', () => {
    synth().hasResourceProperties('AWS::SSM::Parameter', { Name: GUARDRAIL_PARAM });
  });

  test('MBI pattern matches the CMS format and not ordinary tokens', () => {
    const re = new RegExp(MBI_REGEX.replace(/\\\\/g, '\\'));
    expect(re.test('1EG4TE5MK73')).toBe(true);
    for (const s of ['1SG4TE5MK73', 'ABCDEFGHIJK', 'deadbeef123', '12345678901']) expect(re.test(s)).toBe(false);
  });

  test('rejects non-Claude models, unknown PII types and over-long topics', () => {
    expect(() => synth({ enforcedModels: ['amazon.titan-text-express-v1'] })).toThrow(/Anthropic/);
    expect(() => synth({ enforcedModels: ['us.anthropic.claude-opus-5-5'] })).toThrow(/Anthropic foundation-model/);
    expect(() => synth({ enforcedModels: [] })).toThrow(/empty/);
    expect(() => synth({ piiTypes: ['MRN'] })).toThrow(/Unknown PII/);
    expect(() => synth({ tier: 'CLASSIC', topics: [{ name: 'x', definition: 'd'.repeat(201), examples: [] }] })).toThrow(/max 200/);
  });
});
