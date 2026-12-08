// Security page "Bedrock guardrail": enforced config + policy facts from Bedrock, block counts from CloudWatch.
import { describe, expect, it } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';

const ARN = 'arn:aws:bedrock:us-east-1:111122223333:guardrail/gr1';
const ENFORCED = {
  guardrailsConfig: [{
    configId: 'cfg1', guardrailArn: ARN, guardrailId: 'gr1', guardrailVersion: '2', owner: 'ACCOUNT',
    selectiveContentGuarding: { system: 'SELECTIVE', messages: 'COMPREHENSIVE' },
    modelEnforcement: { includedModels: ['anthropic.claude-opus-5-5', 'anthropic.claude-sonnet-5-5'], excludedModels: [] },
  }],
};
const POLICY = {
  name: 'claude-gateway-guardrail', version: '2', status: 'READY',
  blockedInputMessaging: 'Prompt blocked.', blockedOutputsMessaging: 'Answer blocked.',
  topicPolicy: { topics: [{ name: 'Stock recommendations', definition: 'Advice.', examples: ['Buy NVDA?'], inputEnabled: true, inputAction: 'BLOCK', outputEnabled: true, outputAction: 'BLOCK' }] },
  sensitiveInformationPolicy: {
    piiEntities: [{ type: 'US_SOCIAL_SECURITY_NUMBER', action: 'BLOCK', inputEnabled: true, inputAction: 'BLOCK', outputEnabled: false, outputAction: 'NONE' }],
    regexes: [{ name: 'medicare-beneficiary-id', pattern: 'x', action: 'BLOCK', inputEnabled: true, inputAction: 'BLOCK', outputEnabled: false, outputAction: 'NONE' }],
  },
};
type Q = { Id: string; Expression: string };

/** GetMetricData fake: `vals[id]` lands in the first bin of the requested range. Records the queries. */
function cw(vals: Record<string, number>, seen: Q[]) {
  return (input: unknown) => {
    const i = input as { MetricDataQueries: Q[]; StartTime: Date };
    seen.push(...i.MetricDataQueries);
    return { MetricDataResults: i.MetricDataQueries.map((q) => ({ Id: q.Id, Timestamps: vals[q.Id] ? [i.StartTime] : [], Values: vals[q.Id] ? [vals[q.Id]] : [] })) };
  };
}

describe('GET /security/guardrail', () => {
  it('reports the enforced guardrail, what it blocks and the blocks in the range', async () => {
    const seen: Q[] = [];
    installHarness({ awsOverrides: {
      'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => ENFORCED,
      'bedrock.GetGuardrailCommand': () => POLICY,
      'cw.GetMetricDataCommand': cw({ requests: 40, checks: 70, blocked: 9, prompts: 7, answers: 2, sensitive: 3, topics: 6 }, seen),
    } });
    const res = await get('/security/guardrail', { range: '24h' });
    expect(res.status).toBe(200);
    const b = res.body as Record<string, any>;
    expect(b.error).toBeNull();
    expect(b.enforced[0]).toMatchObject({ guardrailId: 'gr1', version: '2', owner: 'ACCOUNT', scan: { system: 'SELECTIVE', messages: 'COMPREHENSIVE' } });
    expect(b.enforced[0].includedModels).toHaveLength(2);
    expect(b.guardrail).toMatchObject({ id: 'gr1', arn: ARN, name: 'claude-gateway-guardrail', blockedInputMessage: 'Prompt blocked.', blockedOutputMessage: 'Answer blocked.' });
    expect(b.guardrail.topics[0]).toMatchObject({ name: 'Stock recommendations', input: 'BLOCK', output: 'BLOCK' });
    expect(b.guardrail.pii[0]).toEqual({ type: 'US_SOCIAL_SECURITY_NUMBER', input: 'BLOCK', output: null });
    expect(b.guardrail.regexes[0]).toEqual({ name: 'medicare-beneficiary-id', input: 'BLOCK', output: null });
    expect(b.activity.totals).toMatchObject({ requests: 40, checks: 70, blocked: 9, prompts: 7, answers: 2, sensitive: 3, topics: 6, content: 0, words: 0 });
    // 24 h at 15-minute bins, every bin present (zeros included), first bin carries the values.
    expect(b.activity.period).toBe(900);
    expect(b.activity.series.length).toBeGreaterThanOrEqual(96);
    expect(b.activity.series[0]).toMatchObject({ prompts: 7, answers: 2 });
    expect(b.activity.series.slice(1).every((p: { prompts: number; answers: number }) => p.prompts === 0 && p.answers === 0)).toBe(true);
    // Per-guardrail counts are scoped to the ARN; prompt/answer splits are account-wide sums over every Operation.
    expect(seen.find((q) => q.Id === 'blocked')!.Expression).toContain(`GuardrailArn="${ARN}"`);
    expect(seen.find((q) => q.Id === 'prompts')!.Expression).toMatch(/^SUM\(SEARCH\('\{AWS\/Bedrock\/Guardrails,GuardrailContentSource,Operation\} MetricName="InvocationsIntervened" GuardrailContentSource="Input"', 'Sum', 900\)\)$/);
  });

  it('says so when nothing is enforced', async () => {
    installHarness({ awsOverrides: { 'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => ({ guardrailsConfig: [] }) } });
    const res = await get('/security/guardrail', { range: '24h' });
    expect(res.body).toEqual({ enforced: [], guardrail: null, activity: null, coverage: null, error: null, activityError: null });
  });

  it('names the missing permission when the Admin Center\'s IAM role is denied', async () => {
    installHarness({ awsOverrides: {
      'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => ENFORCED,
      'bedrock.GetGuardrailCommand': () => { const e = new Error('denied'); e.name = 'AccessDeniedException'; throw e; },
      'cw.GetMetricDataCommand': () => ({ MetricDataResults: [] }),
    } });
    const res = await get('/security/guardrail', { range: '7d' });
    const b = res.body as Record<string, any>;
    expect(b.guardrail).toBeNull();
    expect(b.error).toBe("The Admin Center's IAM role can't read it (needs bedrock:GetGuardrail).");
    expect(b.activity.totals.blocked).toBe(0);
  });
});

describe('which gateway models the guardrail checks', () => {
  const run = async (included: string[]) => {
    installHarness({ awsOverrides: {
      'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => ({ guardrailsConfig: [{ ...ENFORCED.guardrailsConfig[0], modelEnforcement: { includedModels: included, excludedModels: [] } }] }),
      'bedrock.GetGuardrailCommand': () => POLICY,
      'cw.GetMetricDataCommand': () => ({ MetricDataResults: [] }),
    } });
    return (await get('/security/guardrail', { range: '24h' })).body as Record<string, any>;
  };
  // The fixture catalog: opus-5-5, opus-5, fable-5, haiku-4-5 on the us-east-1 Bedrock upstream (US profiles).
  const ALL4 = ['anthropic.claude-opus-5-5', 'anthropic.claude-opus-5', 'anthropic.claude-fable-5', 'anthropic.claude-haiku-4-5-20251001-v1:0'];
  it('every catalog model resolved through its profile and checked when the guardrail lists them all', async () => {
    const c = (await run(ALL4)).coverage;
    expect(c.models.map((m: Record<string, unknown>) => [m.id, m.foundationModels, m.covered])).toEqual([
      ['claude-opus-5-5', ['anthropic.claude-opus-5-5'], true], ['claude-opus-5', ['anthropic.claude-opus-5'], true],
      ['claude-fable-5', ['anthropic.claude-fable-5'], true], ['claude-haiku-4-5', ['anthropic.claude-haiku-4-5-20251001-v1:0'], true],
    ]);
    expect(c).toMatchObject({ otherRegions: [], error: null, fix: null });
  });
  it('a catalog model the guardrail doesn\'t list is reported, with the add-on deploy as the fix', async () => {
    const c = (await run(ALL4.filter((m) => m !== 'anthropic.claude-fable-5'))).coverage;
    expect(c.models.filter((m: Record<string, unknown>) => m.covered === false).map((m: Record<string, unknown>) => m.id)).toEqual(['claude-fable-5']);
    expect(c.fix).toMatch(/scripts\/deploy\.sh guardrail deploy/);
  });
  it('an "every model" enforcement covers the whole catalog', async () => {
    for (const inc of [[], ['ALL']]) expect((await run(inc)).coverage.models.every((m: Record<string, unknown>) => m.covered === true)).toBe(true);
  });
});

describe('posture enforcement map', () => {
  it('lists the guardrail as enforced by Bedrock', async () => {
    installHarness({ awsOverrides: { 'bedrock.ListEnforcedGuardrailsConfigurationCommand': () => ENFORCED } });
    const res = await get('/security/posture');
    const row = (res.body as { enforcement: Array<Record<string, string>> }).enforcement.find((e) => e.control === 'PHI & restricted topics');
    expect(row).toEqual({ control: 'PHI & restricted topics', enforcement: 'bedrock', bypassable: 'No (Bedrock checks every call to the models listed)', state: 'gr1 v2 · 2 models' });
  });
});
