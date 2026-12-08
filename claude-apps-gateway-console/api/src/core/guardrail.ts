// Bedrock guardrails enforced on this account's model calls (account- or organization-level enforcement), what they
// block, and how often they blocked over a range. Read-only: the guardrail is managed by the add-on stack
// (claude-apps-gateway-addons `scripts/deploy.sh guardrail`), not by the console.
import { GetGuardrailCommand, ListEnforcedGuardrailsConfigurationCommand } from '@aws-sdk/client-bedrock';
import { GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { getCtx } from './ctx.js';
import { cached, TTL } from './cache.js';

export interface EnforcedGuardrail {
  configId: string | null;
  guardrailId: string;
  guardrailArn: string;
  version: string;
  /** ACCOUNT (this account's setting) or ORGANIZATION (an AWS Organizations Bedrock policy). */
  owner: string | null;
  updatedAt: string | null;
  /** Model IDs it applies to; ['ALL'] or [] mean every model. */
  includedModels: string[];
  excludedModels: string[];
  /** COMPREHENSIVE = everything scanned; SELECTIVE = only content the caller tags (system: nothing when untagged). */
  scan: { system: string; messages: string };
}

export interface GuardrailPolicy {
  name: string;
  version: string;
  status: string | null;
  blockedInputMessage: string | null;
  blockedOutputMessage: string | null;
  topics: Array<{ name: string; definition: string; examples: string[]; input: string | null; output: string | null }>;
  pii: Array<{ type: string; input: string | null; output: string | null }>;
  regexes: Array<{ name: string; input: string | null; output: string | null }>;
  contentFilters: Array<{ type: string; input: string | null; output: string | null }>;
  words: number;
  managedWordLists: string[];
  grounding: boolean;
}

/** Action on one side, or null when that side isn't checked. */
const side = (enabled: boolean | undefined, action: string | undefined, fallback?: string) => (enabled === false ? null : action ?? fallback ?? null);

export async function enforcedGuardrails(): Promise<EnforcedGuardrail[]> {
  const { aws } = getCtx();
  return cached('bedrock:enforced-guardrails', TTL.medium, async () => {
    const out: EnforcedGuardrail[] = [];
    let nextToken: string | undefined;
    do {
      const r = await aws.bedrock.send(new ListEnforcedGuardrailsConfigurationCommand({ nextToken }));
      for (const c of r.guardrailsConfig ?? []) {
        out.push({
          configId: c.configId ?? null,
          guardrailId: c.guardrailId ?? c.guardrailArn?.split('/').pop() ?? '',
          guardrailArn: c.guardrailArn ?? '',
          version: c.guardrailVersion ?? '',
          owner: c.owner ?? null,
          updatedAt: c.updatedAt ? new Date(c.updatedAt).toISOString() : null,
          includedModels: c.modelEnforcement?.includedModels ?? [],
          excludedModels: c.modelEnforcement?.excludedModels ?? [],
          scan: { system: c.selectiveContentGuarding?.system ?? 'COMPREHENSIVE', messages: c.selectiveContentGuarding?.messages ?? 'COMPREHENSIVE' },
        });
      }
      nextToken = r.nextToken;
    } while (nextToken);
    return out;
  });
}

export async function guardrailPolicy(id: string, version: string): Promise<GuardrailPolicy> {
  const { aws } = getCtx();
  return cached(`bedrock:guardrail:${id}:${version}`, TTL.long, async () => {
    const g = await aws.bedrock.send(new GetGuardrailCommand({ guardrailIdentifier: id, guardrailVersion: version }));
    return {
      name: g.name ?? id,
      version: g.version ?? version,
      status: g.status ?? null,
      blockedInputMessage: g.blockedInputMessaging ?? null,
      blockedOutputMessage: g.blockedOutputsMessaging ?? null,
      topics: (g.topicPolicy?.topics ?? []).map((t) => ({ name: t.name ?? '', definition: t.definition ?? '', examples: t.examples ?? [], input: side(t.inputEnabled, t.inputAction, 'BLOCK'), output: side(t.outputEnabled, t.outputAction, 'BLOCK') })),
      pii: (g.sensitiveInformationPolicy?.piiEntities ?? []).map((p) => ({ type: p.type ?? '', input: side(p.inputEnabled, p.inputAction, p.action), output: side(p.outputEnabled, p.outputAction, p.action) })),
      regexes: (g.sensitiveInformationPolicy?.regexes ?? []).map((x) => ({ name: x.name ?? '', input: side(x.inputEnabled, x.inputAction, x.action), output: side(x.outputEnabled, x.outputAction, x.action) })),
      contentFilters: (g.contentPolicy?.filters ?? []).map((f) => ({ type: f.type ?? '', input: f.inputEnabled === false ? null : f.inputStrength ?? null, output: f.outputEnabled === false ? null : f.outputStrength ?? null })),
      words: (g.wordPolicy?.words ?? []).length,
      managedWordLists: (g.wordPolicy?.managedWordLists ?? []).map((w) => w.type ?? ''),
      grounding: (g.contextualGroundingPolicy?.filters ?? []).length > 0,
    };
  });
}

/** CloudWatch period for a range: about 60–170 bars whatever the length. */
export function guardrailPeriod(from: Date, to: Date): number {
  const h = (to.getTime() - from.getTime()) / 3600e3;
  return h <= 3 ? 60 : h <= 24 ? 900 : h <= 24 * 7 ? 3600 : 6 * 3600;
}

const NS = 'AWS/Bedrock/Guardrails';
const esc = (v: string) => v.replace(/"/g, '\\"');
/** Sum of every series matching the schema + filters, so any Operation value (ApplyGuardrail, InvokeModel, …) counts. */
const sumSearch = (id: string, schema: string[], metric: string, filters: Record<string, string>, period: number): MetricDataQuery => ({
  Id: id,
  Expression: `SUM(SEARCH('{${[NS, ...schema].join(',')}} MetricName="${metric}" ${Object.entries(filters).map(([k, v]) => `${k}="${esc(v)}"`).join(' ')}', 'Sum', ${period}))`,
  Period: period,
  ReturnData: true,
});

export interface GuardrailActivity {
  period: number;
  /** `requests` = prompts checked (account-wide); `checks` also counts answer checks for this guardrail. */
  /** One row per period across the whole range (zeros included); `prompts` / `answers` = checks that blocked the prompt / the answer. */
  series: Array<{ t: string; prompts: number; answers: number }>;
  totals: { checks: number; requests: number; blocked: number; prompts: number; answers: number; sensitive: number; topics: number; content: number; words: number };
}

/**
 * Blocks over the range. `checks` and `blocked` are per guardrail ARN (every version). The prompt/answer and
 * policy-type splits only exist account-wide in CloudWatch, so they include any other guardrail used in the account
 * and direct ApplyGuardrail calls (tests). CloudWatch has no per-topic or per-caller dimension.
 */
export async function guardrailActivity(arn: string, rangeFrom: Date, rangeTo: Date): Promise<GuardrailActivity> {
  const { aws } = getCtx();
  const period = guardrailPeriod(rangeFrom, rangeTo);
  // Whole periods (UTC multiples of the period) so bins land on the chart's hour grid; the last bin is the current one.
  const p = period * 1000;
  const from = new Date(Math.floor(rangeFrom.getTime() / p) * p);
  const to = new Date(Math.ceil(rangeTo.getTime() / p) * p);
  const key = `cw:guardrail:${arn}:${period}:${Math.floor(from.getTime() / 60e3)}:${Math.floor(to.getTime() / 60e3)}`;
  return cached(key, TTL.short, async () => {
    const queries: MetricDataQuery[] = [
      sumSearch('checks', ['GuardrailArn', 'GuardrailVersion'], 'Invocations', { GuardrailArn: arn }, period),
      sumSearch('blocked', ['GuardrailArn', 'GuardrailVersion'], 'InvocationsIntervened', { GuardrailArn: arn }, period),
      sumSearch('requests', ['GuardrailContentSource', 'Operation'], 'Invocations', { GuardrailContentSource: 'Input' }, period),
      sumSearch('prompts', ['GuardrailContentSource', 'Operation'], 'InvocationsIntervened', { GuardrailContentSource: 'Input' }, period),
      sumSearch('answers', ['GuardrailContentSource', 'Operation'], 'InvocationsIntervened', { GuardrailContentSource: 'Output' }, period),
      sumSearch('sensitive', ['GuardrailPolicyType', 'Operation'], 'InvocationsIntervened', { GuardrailPolicyType: 'SensitiveInformationPolicy' }, period),
      sumSearch('topics', ['GuardrailPolicyType', 'Operation'], 'InvocationsIntervened', { GuardrailPolicyType: 'TopicPolicy' }, period),
      sumSearch('content', ['GuardrailPolicyType', 'Operation'], 'InvocationsIntervened', { GuardrailPolicyType: 'ContentPolicy' }, period),
      sumSearch('words', ['GuardrailPolicyType', 'Operation'], 'InvocationsIntervened', { GuardrailPolicyType: 'WordPolicy' }, period),
    ];
    const byId = new Map<string, Map<string, number>>();
    let nextToken: string | undefined;
    do {
      const r = await aws.cw.send(new GetMetricDataCommand({ MetricDataQueries: queries, StartTime: from, EndTime: to, ScanBy: 'TimestampAscending', NextToken: nextToken }));
      for (const res of r.MetricDataResults ?? []) {
        const m = byId.get(res.Id ?? '') ?? new Map<string, number>();
        (res.Timestamps ?? []).forEach((t, i) => { const k = new Date(t).toISOString(); m.set(k, (m.get(k) ?? 0) + (res.Values?.[i] ?? 0)); });
        byId.set(res.Id ?? '', m);
      }
      nextToken = r.NextToken;
    } while (nextToken);
    const total = (id: string) => Math.round([...(byId.get(id)?.values() ?? [])].reduce((a, b) => a + b, 0));
    // Every bin in the range, zero when nothing was checked, so the chart covers the whole window.
    const times: string[] = [];
    for (let t = from.getTime(); t < to.getTime(); t += p) times.push(new Date(t).toISOString());
    const series = times.map((t) => ({ t, prompts: Math.round(byId.get('prompts')?.get(t) ?? 0), answers: Math.round(byId.get('answers')?.get(t) ?? 0) }));
    return {
      period,
      series,
      totals: { checks: total('checks'), requests: total('requests'), blocked: total('blocked'), prompts: total('prompts'), answers: total('answers'), sensitive: total('sensitive'), topics: total('topics'), content: total('content'), words: total('words') },
    };
  });
}
