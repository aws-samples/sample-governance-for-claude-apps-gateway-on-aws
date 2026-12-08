// cdk-nag (AwsSolutions pack) on both add-on stacks: any finding without a reason in lib/nag.ts fails.
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { DEFAULT_PII_TYPES, DEFAULT_TOPICS, GuardrailStack, MBI_REGEX } from '../lib/guardrail-stack';
import { WebSearchStack } from '../lib/websearch-stack';
import { addNagSuppressions } from '../lib/nag';
const env = { account: '111111111111', region: 'us-east-1' };
const check = (build: (app: cdk.App) => cdk.Stack) => {
  const app = new cdk.App();
  const stack = build(app);
  addNagSuppressions(stack);
  cdk.Aspects.of(app).add(new AwsSolutionsChecks());
  const a = Annotations.fromStack(stack);
  const show = (xs: ReturnType<typeof a.findError>) => xs.map((x) => `${x.id}: ${String(x.entry.data).split('\n')[0]}`);
  expect(show(a.findError('*', Match.stringLikeRegexp('AwsSolutions-.*')))).toEqual([]);
  expect(show(a.findWarning('*', Match.stringLikeRegexp('(AwsSolutions|CdkNagValidationFailure).*')))).toEqual([]);
};
const guardrail = { env, enforcedModels: ['anthropic.claude-opus-5-5'], piiTypes: DEFAULT_PII_TYPES, regexes: [{ name: 'medicare-beneficiary-id', pattern: MBI_REGEX }],
  topics: DEFAULT_TOPICS, blockedInputMessage: 'in', blockedOutputMessage: 'out', callerRoleArns: ['arn:aws:iam::111111111111:role/GatewayTaskRole', 'arn:aws:iam::111111111111:role/ConsoleApiRole'] };
describe('cdk-nag AwsSolutions', () => {
  test('guardrail, enforced, Standard tier: every finding has a reason', () => check((app) => new GuardrailStack(app, 'G', { ...guardrail, enforce: true })));
  test('guardrail, not enforced, Classic tier: every finding has a reason', () => check((app) => new GuardrailStack(app, 'G', { ...guardrail, enforce: false, tier: 'CLASSIC' })));
  test('web search: every finding has a reason', () => check((app) => new WebSearchStack(app, 'W', { env, cognitoUserPoolId: 'us-east-1_TESTPOOL1', allowedGroups: ['gw-users'], callbackPort: 53280, excludeDomains: [] })));
});
