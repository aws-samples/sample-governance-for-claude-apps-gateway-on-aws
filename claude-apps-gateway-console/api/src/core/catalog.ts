// Model catalog lookups: Bedrock inference profiles, readiness of a profile on the
// gateway's upstream, and the AWS Price List rates for it. All read-only. Nothing here is stored: results are
// cached in memory for a few minutes and recomputed when the page asks again.
import { GetAccountDataRetentionCommand, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock';
import { SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { GetProductsCommand } from '@aws-sdk/client-pricing';
import { getCtx } from './ctx.js';
import { cached, TTL } from './cache.js';
import { enforcedGuardrails, type EnforcedGuardrail } from './guardrail.js';
import { modelDisplayName, parsePriceList, priceListService, profileBase, profileScope, type ProfileScope, type RateKey, type Rates } from '../shared/policyEdit.js';

/** `models`: the foundation-model IDs the profile routes to (what an enforced guardrail lists). */
export interface Profile { id: string; name: string | null; status: string; regions: string[]; models: string[] }

/** System-defined inference profiles in the console's region (every page). */
export async function inferenceProfiles(): Promise<Profile[]> {
  const { aws } = getCtx();
  return cached('bedrock:profiles', TTL.long, async () => {
    const out: Profile[] = [];
    let token: string | undefined;
    do {
      const r = await aws.bedrock.send(new ListInferenceProfilesCommand({ typeEquals: 'SYSTEM_DEFINED', nextToken: token, maxResults: 100 }));
      for (const p of r.inferenceProfileSummaries ?? []) {
        out.push({ id: p.inferenceProfileId!, name: p.inferenceProfileName ?? null, status: p.status ?? '',
          regions: [...new Set((p.models ?? []).map((m) => m.modelArn?.split(':')[3] ?? '').filter(Boolean))],
          models: [...new Set((p.models ?? []).map((m) => m.modelArn?.split('foundation-model/')[1] ?? '').filter(Boolean))] });
      }
      token = r.nextToken;
    } while (token);
    return out;
  });
}

/** One model as Discover shows it: its profiles grouped by where they route. */
export interface DiscoveredModel { base: string; name: string; variants: Array<{ profileId: string; scope: ProfileScope; status: string; regions: string[] }> }
/** Anthropic profiles grouped by model. The caller drops what its catalog already maps. */
export function groupProfiles(profiles: Profile[]): DiscoveredModel[] {
  const groups = new Map<string, DiscoveredModel>();
  for (const p of profiles.filter((x) => /(^|\.)anthropic\./.test(x.id))) {
    const base = profileBase(p.id);
    const g = groups.get(base) ?? { base, name: modelDisplayName(p.id, p.name), variants: [] };
    g.variants.push({ profileId: p.id, scope: profileScope(p.id), status: p.status, regions: p.regions });
    groups.set(base, g);
  }
  const order: Record<ProfileScope, number> = { geo: 0, global: 1, region: 2 };
  for (const g of groups.values()) g.variants.sort((a, b) => order[a.scope] - order[b.scope] || a.profileId.localeCompare(b.profileId));
  // Newest families first is what people look for; Bedrock's own names sort well enough by version number.
  return [...groups.values()].sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
}

/* ---------- readiness ---------- */

/** Models whose Bedrock card requires a retention mode that lets AWS review prompts (verified for Fable 5 on 2026-10-06). */
export const RETENTION_REQUIRED = /claude-fable-5|claude-mythos-5/;
const RETENTION_OK = ['aws_review', 'provider_data_share'];

/** Account data-retention mode in `region`. Null mode with a note when the console can't read it. */
export async function dataRetention(region?: string): Promise<{ mode: string | null; note?: string }> {
  const { aws, s } = getCtx();
  const r = region ?? s.region;
  if (r !== s.region) return { mode: null, note: `The Admin Center reads the setting in ${s.region} only; the upstream is in ${r}.` };
  return cached('bedrock:retention:' + r, TTL.long, async () => {
    try {
      const out = await aws.bedrock.send(new GetAccountDataRetentionCommand({}));
      return { mode: out.mode ?? null };
    } catch (e) {
      const err = e as Error;
      return { mode: null, note: err.name === 'AccessDeniedException' ? 'The Admin Center\'s IAM role can\'t read it (needs bedrock:GetAccountDataRetention).' : `${err.name}: ${err.message}` };
    }
  });
}

/** IAM simulation for the gateway task role on each resource ARN. Unknown when the role can't be simulated. */
export async function simulateInvoke(roleArn: string, arns: string[]): Promise<Record<string, string>> {
  const { aws } = getCtx();
  if (!arns.length) return {};
  return cached('iam:sim:' + roleArn + ':' + arns.join(','), TTL.long, async () => {
    const r = await aws.iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: roleArn, ActionNames: ['bedrock:InvokeModelWithResponseStream'], ResourceArns: arns }));
    // With several ResourceArns, IAM reports per-resource decisions under ResourceSpecificResults.
    const out: Record<string, string> = {};
    for (const e of r.EvaluationResults ?? []) {
      if (e.ResourceSpecificResults?.length) for (const rs of e.ResourceSpecificResults) out[rs.EvalResourceName!] = rs.EvalResourceDecision!;
      else if (e.EvalResourceName) out[e.EvalResourceName] = e.EvalDecision!;
    }
    return out;
  });
}

/** The foundation models a gateway upstream_model value reaches: a foundation-model ID (or ARN) itself, or a profile's. */
export function foundationModelsOf(target: string, profiles: Profile[]): string[] | null {
  const fm = /^(?:arn:aws[a-z-]*:bedrock:[a-z0-9-]*::foundation-model\/)?(anthropic\..+)$/.exec(target);
  if (fm) return [fm[1]];
  return profiles.find((p) => p.id === target || target.endsWith(`/${p.id}`))?.models ?? null;
}

/**
 * Whether an enforced guardrail checks every one of `models`: it lists them (an empty list or ALL means every model)
 * and excludes none of them. The add-on enforces only on the gateway's catalog models, so other Claude callers in the
 * account are left alone; a model added to the catalog is checked once its deploy runs again.
 */
export function guardrailCovers(g: Pick<EnforcedGuardrail, 'includedModels' | 'excludedModels'>, models: string[]): boolean {
  const all = !g.includedModels.length || g.includedModels.includes('ALL');
  return models.every((m) => (all || g.includedModels.includes(m)) && !g.excludedModels.includes(m));
}

export const GUARDRAIL_FIX = 'After you publish, run the guardrail add-on\'s deploy again (scripts/deploy.sh guardrail deploy in claude-apps-gateway-addons) before deploying the gateway. It adds every model in the published catalog.';

export type CheckState = 'ok' | 'fail' | 'unknown';
export interface ReadinessCheck { id: 'profile' | 'iam' | 'retention' | 'guardrail'; state: CheckState; blocking: boolean; text: string; fix?: string }
/**
 * Readiness of a Bedrock profile on an upstream. Blocking: the profile is
 * missing or inactive, or the gateway task role is denied (every call would fail). Warnings: retention mode, and checks
 * that couldn't run (unknown); those can be fixed in AWS after publishing.
 */
export async function readiness(profileId: string, upstreamRegion: string, ctx: { roleArn: string | undefined; account: string }): Promise<ReadinessCheck[]> {
  const { s } = getCtx();
  const out: ReadinessCheck[] = [];
  if (upstreamRegion !== s.region) {
    out.push({ id: 'profile', state: 'unknown', blocking: false, text: `Not checked: the upstream is in ${upstreamRegion} and the Admin Center reads Bedrock in ${s.region}.` });
  } else {
    let profiles: Profile[] | null = null, err = '';
    try { profiles = await inferenceProfiles(); } catch (e) { err = (e as Error).message; }
    const p = profiles?.find((x) => x.id === profileId);
    if (!profiles) out.push({ id: 'profile', state: 'unknown', blocking: false, text: `Couldn't list Bedrock profiles: ${err}` });
    else if (!p) out.push({ id: 'profile', state: 'fail', blocking: true, text: `${profileId} isn't a system-defined inference profile in ${s.region}.`, fix: 'Check the id, or pick a profile from the list.' });
    else if (p.status !== 'ACTIVE') out.push({ id: 'profile', state: 'fail', blocking: true, text: `The profile is ${p.status.toLowerCase()} in ${s.region}.` });
    else out.push({ id: 'profile', state: 'ok', blocking: false, text: `Profile active in ${s.region}${p.regions.length ? ` · routes to ${p.regions.join(', ')}` : ''}.` });
  }
  if (!ctx.roleArn) out.push({ id: 'iam', state: 'unknown', blocking: false, text: 'The gateway stack has no TaskRoleArn output, so the task role wasn\'t simulated.' });
  else {
    const arn = `arn:aws:bedrock:${upstreamRegion}:${ctx.account}:inference-profile/${profileId}`;
    try {
      const d = (await simulateInvoke(ctx.roleArn, [arn]))[arn];
      out.push(d === 'allowed'
        ? { id: 'iam', state: 'ok', blocking: false, text: 'The gateway task role may invoke it (IAM policy simulation).' }
        : d ? { id: 'iam', state: 'fail', blocking: true, text: `The gateway's task role can't call this model (IAM simulation: ${d}).`, fix: 'Allow bedrock:InvokeModel and bedrock:InvokeModelWithResponseStream on the profile and its foundation models in the gateway stack.' }
          : { id: 'iam', state: 'unknown', blocking: false, text: 'IAM simulation returned no decision for this profile.' });
    } catch (e) { out.push({ id: 'iam', state: 'unknown', blocking: false, text: `Couldn't simulate the task role: ${(e as Error).message}` }); }
  }
  if (!RETENTION_REQUIRED.test(profileId)) out.push({ id: 'retention', state: 'ok', blocking: false, text: 'No special data retention mode needed.' });
  else {
    const r = await dataRetention(upstreamRegion);
    const fix = `Set the account's Bedrock data retention mode in ${upstreamRegion} to aws_review. It's account-wide: AWS keeps prompts and outputs up to 30 days for human review.`;
    if (!r.mode) out.push({ id: 'retention', state: 'unknown', blocking: false, text: `Needs data retention mode aws_review; the Admin Center can't read the current mode. ${r.note ?? ''}`.trim(), fix });
    else if (RETENTION_OK.includes(r.mode)) out.push({ id: 'retention', state: 'ok', blocking: false, text: `Needs aws_review; the account is on ${r.mode}.` });
    else out.push({ id: 'retention', state: 'fail', blocking: false, text: `Needs aws_review; the account is on ${r.mode}, so Bedrock rejects every request.`, fix });
  }
  const g = await guardrailCheck(profileId, upstreamRegion);
  if (g) out.push(g);
  return out;
}

/** Readiness row for the enforced Bedrock guardrail; none when no guardrail is enforced (nothing to cover). */
async function guardrailCheck(profileId: string, upstreamRegion: string): Promise<ReadinessCheck | null> {
  const { s } = getCtx();
  if (upstreamRegion !== s.region) return { id: 'guardrail', state: 'unknown', blocking: false, text: `Guardrail not checked: the upstream is in ${upstreamRegion} and the Admin Center reads the enforced guardrail in ${s.region}.` };
  let enforced: EnforcedGuardrail[];
  try { enforced = await enforcedGuardrails(); } catch (e) { return { id: 'guardrail', state: 'unknown', blocking: false, text: `Couldn't read the enforced Bedrock guardrail: ${(e as Error).message}` }; }
  if (!enforced.length) return null;
  let models: string[] | null = null;
  try { models = foundationModelsOf(profileId, await inferenceProfiles()); } catch { /* reported below */ }
  if (!models?.length) return { id: 'guardrail', state: 'unknown', blocking: false, text: 'Guardrail not checked: the Admin Center couldn\'t tell which Bedrock models this profile reaches.' };
  const g = enforced.find((x) => !guardrailCovers(x, models!));
  return g
    ? { id: 'guardrail', state: 'fail', blocking: false, text: `The enforced Bedrock guardrail (${g.guardrailId} v${g.version}) doesn't list ${models.join(', ')}, so calls to this model aren't checked for PHI or restricted topics.`, fix: GUARDRAIL_FIX }
    : { id: 'guardrail', state: 'ok', blocking: false, text: `The enforced Bedrock guardrail checks this model (${enforced.map((x) => `${x.guardrailId} v${x.version}`).join(', ')}).` };
}

/* ---------- AWS Price List ---------- */

export type PriceResult =
  | { status: 'found'; rates: Rates; source: PriceSource }
  | { status: 'not_listed'; rates: Partial<Rates>; missing: RateKey[]; source: PriceSource }
  | { status: 'unreachable'; message: string; source: PriceSource };
export interface PriceSource { service: string; region: string; scope: ProfileScope; tier: 'Standard'; publishedAt: string | null; readAt: string }

/** The four AWS rates for a profile on an upstream region, $ per million tokens. */
export async function awsPrice(profileId: string, region: string, profileName?: string | null): Promise<PriceResult> {
  const { aws } = getCtx();
  const scope = profileScope(profileId);
  const service = priceListService(modelDisplayName(profileId, profileName));
  const base = { service, region, scope, tier: 'Standard' as const };
  try {
    const got = await cached(`pricing:${service}:${region}`, TTL.long, async () => {
      const entries: string[] = [];
      let token: string | undefined;
      do {
        const r = await aws.pricing.send(new GetProductsCommand({ ServiceCode: 'AmazonBedrockFoundationModels', NextToken: token, MaxResults: 100, Filters: [{ Type: 'TERM_MATCH', Field: 'regionCode', Value: region }, { Type: 'TERM_MATCH', Field: 'servicename', Value: service }] }));
        entries.push(...((r.PriceList ?? []) as string[]));
        token = r.NextToken;
      } while (token);
      return { entries, readAt: new Date().toISOString() };
    });
    const p = parsePriceList(got.entries, scope);
    const source: PriceSource = { ...base, publishedAt: p.publishedAt, readAt: got.readAt };
    if (!p.missing.length) return { status: 'found', rates: p.rates as Rates, source };
    return { status: 'not_listed', rates: p.rates, missing: p.missing, source };
  } catch (e) {
    const err = e as Error;
    return { status: 'unreachable', message: err.name === 'AccessDeniedException' ? 'The Admin Center\'s IAM role can\'t read the AWS Price List (needs pricing:GetProducts).' : `${err.name}: ${err.message}`, source: { ...base, publishedAt: null, readAt: new Date().toISOString() } };
  }
}
