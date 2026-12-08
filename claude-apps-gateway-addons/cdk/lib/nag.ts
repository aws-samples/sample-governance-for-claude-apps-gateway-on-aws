// cdk-nag (AwsSolutions pack): why each finding the add-on stacks still raise is accepted. Applied by bin/app.ts when you
// synth with `-c nag=true`, and by test/nag.test.ts, which fails on any finding without a reason here. Deployed
// templates don't carry these. The web search stack raises none.
import type { Stack } from 'aws-cdk-lib';
import { NagSuppressions } from 'cdk-nag';

export function addNagSuppressions(stack: Stack): void {
  for (const c of stack.node.findAll()) {
    if (!/^CallerApplyGuardrail\d+$/.test(c.node.id)) continue;
    NagSuppressions.addResourceSuppressions(c, [{
      id: 'AwsSolutions-IAM5',
      reason: 'bedrock:ApplyGuardrail on this stack\'s guardrail, including its versions (the :* suffix).',
      appliesTo: [{ regex: '/^Resource::<[A-Za-z0-9]+\\.GuardrailArn>:\\*$/g' }],
    }, {
      id: 'AwsSolutions-IAM5',
      reason: 'bedrock:ApplyGuardrail on the guardrail profile in every Region (the * Region): the Standard tier routes guardrail ' +
        'checks across Regions through that one profile.',
      appliesTo: [{ regex: '/^Resource::arn:[a-z-]+:bedrock:\\*:[^:]*:guardrail-profile\\/[a-z]+\\.guardrail\\.v\\d+:\\d+$/g' }],
    }]);
  }
}
