import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { getCtx } from '../core/ctx.js';
import { loadConfig } from '../core/config.js';
import { ok, notFound, bad, q1, route, type Req, type Res, type Route } from '../core/http.js';
import { cached, invalidate, TTL } from '../core/cache.js';
import { stackOutputs, accountId } from './config.js';
import { awsPrice, dataRetention, groupProfiles, inferenceProfiles, readiness, RETENTION_REQUIRED, simulateInvoke } from '../core/catalog.js';
import { RATE_KEYS, type RawPriceRow } from '../shared/policyEdit.js';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const PROFILE_RE = /^([a-z]{2,6}\.)?anthropic\.[A-Za-z0-9.:_-]{1,120}$/;

/** The upstream a request names (by name, or provider when unnamed), with the region its calls go to. */
async function upstreamOf(name: string | undefined) {
  const { aws, s } = getCtx();
  const cfg = await loadConfig(aws, s);
  const ups = cfg.upstreams.map((u) => ({ id: String(u.name ?? u.provider ?? ''), provider: String(u.provider ?? ''), region: u.region == null ? s.region : String(u.region) }));
  return name ? ups.find((u) => u.id === name) ?? null : ups[0] ?? null;
}
/** Test calls spend tokens: admins only, whatever the route (GET or not). */
const adminsOnly = (req: Req): Res | null => (req.access?.role === 'admin' ? null : { status: 403, body: { error: 'view_only', message: 'Test calls are for admins only: they spend tokens.' } });
/** ?fresh=1 skips the 10-minute result cache (Run again). */
const wantsFresh = (req: Req) => ['1', 'true'].includes(q1(req.query, 'fresh') ?? '');
const MAX_PAIRS = 200;
/** AWS Price List rates for one (profile, upstream); the body /models/price returns. */
async function priceFor(profile: string, upstreamName: string | undefined) {
  const u = await upstreamOf(upstreamName);
  if (!u) return null;
  if (u.provider !== 'bedrock') return { profile, upstream: u.id, status: 'unsupported', message: `Only Bedrock upstreams are priced from the AWS Price List; enter the ${u.provider} rates.` };
  const name = (await inferenceProfiles().catch(() => [])).find((p) => p.id === profile)?.name ?? null;
  return { profile, upstream: u.id, ...(await awsPrice(profile, u.region, name)) };
}
/** pricing.overrides from the saved config, as rows. */
function pricingRows(pricing: Dict | null): RawPriceRow[] {
  const rows = isObj(pricing) && Array.isArray(pricing.overrides) ? pricing.overrides.filter(isObj) : [];
  return rows.map((r) => { const o: RawPriceRow = { upstream: String(r.upstream ?? ''), model: String(r.model ?? '') }; for (const k of RATE_KEYS) if (typeof r[k] === 'number') o[k] = r[k] as number; return o; });
}

export const modelRoutes: Route[] = [
  route('GET', '/models', async () => {
    const { aws, s } = getCtx();
    const [cfg, profiles, retention, outputs, acct] = await Promise.all([loadConfig(aws, s), inferenceProfiles(), dataRetention(), stackOutputs(), accountId()]);
    const roleArn = outputs.TaskRoleArn;
    const arnOf = (profileId: string) => `arn:aws:bedrock:${s.region}:${acct}:inference-profile/${profileId}`;
    const sim = roleArn ? await simulateInvoke(roleArn, cfg.models.map((m) => arnOf(Object.values(m.upstreamModel)[0]))) : {};
    const rows = cfg.models.map((m) => {
      const profileId = Object.values(m.upstreamModel)[0];
      const prof = profiles.find((p) => p.id === profileId);
      return {
        ...m,
        profile: prof ? { status: prof.status, regions: prof.regions } : null,
        iamDecision: sim[arnOf(profileId)] ?? 'unknown',
        retentionRequirement: RETENTION_REQUIRED.test(profileId) ? 'aws_review' : 'default',
        retentionSatisfied: RETENTION_REQUIRED.test(profileId) ? (retention.mode ? ['aws_review', 'provider_data_share'].includes(retention.mode) : null) : true,
      };
    });
    return ok({ models: rows, accountRetention: retention, autoIncludeBuiltinModels: cfg.autoIncludeBuiltinModels, upstreams: cfg.upstreams, pricing: pricingRows(cfg.pricing) });
  }),
  // Bedrock system-defined inference profiles (read-only list), for the catalog editor's profile picker.
  route('GET', '/models/profiles', async () => ok({ profiles: (await inferenceProfiles()).filter((p) => /anthropic\./.test(p.id)) })),
  // Discover: Anthropic profiles grouped by model with their geo / global variants.
  route('GET', '/models/discover', async () => {
    const { s } = getCtx();
    try { return ok({ available: true, region: s.region, models: groupProfiles(await inferenceProfiles()) }); }
    catch (e) { return ok({ available: false, region: s.region, reason: `${(e as Error).name}: ${(e as Error).message}`, models: [] }); }
  }),
  // Readiness of one profile on one upstream: profile active, task role allowed, retention mode.
  route('GET', '/models/readiness', async (req) => {
    const profile = q1(req.query, 'profile') ?? '';
    if (!PROFILE_RE.test(profile)) return bad('profile must be an Anthropic Bedrock inference profile id.');
    const u = await upstreamOf(q1(req.query, 'upstream'));
    if (!u) return notFound('upstream');
    if (u.provider !== 'bedrock') return ok({ profile, upstream: u.id, region: u.region, checks: [{ id: 'profile', state: 'unknown', blocking: false, text: `The ${u.provider} upstream isn't checked against Bedrock.` }] });
    const [outputs, account] = await Promise.all([stackOutputs().catch(() => ({} as Record<string, string>)), accountId().catch(() => 'unknown')]);
    return ok({ profile, upstream: u.id, region: u.region, checks: await readiness(profile, u.region, { roleArn: outputs.TaskRoleArn, account }) });
  }),
  // AWS Price List rates for a profile on an upstream: Standard tier, the profile's scope, the upstream's region.
  route('GET', '/models/price', async (req) => {
    const profile = q1(req.query, 'profile') ?? '';
    if (!PROFILE_RE.test(profile)) return bad('profile must be an Anthropic Bedrock inference profile id.');
    const r = await priceFor(profile, q1(req.query, 'upstream'));
    return r ? ok(r) : notFound('upstream');
  }),
  // Many prices in one request (the catalog editor): ?pairs=<profile>|<upstream>,… → { prices: [<the /models/price body>, …] }
  // in the order asked. A malformed profile or unknown upstream answers for that pair only (status unsupported).
  route('GET', '/models/prices', async (req) => {
    const raw = req.query.pairs;
    const list = (Array.isArray(raw) ? raw : [raw ?? '']).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
    if (!list.length) return bad('pairs must list <profile>|<upstream>, comma separated.');
    if (list.length > MAX_PAIRS) return bad(`At most ${MAX_PAIRS} pairs per request.`);
    const pairs = [...new Set(list)].map((x) => { const at = x.lastIndexOf('|'); return at < 0 ? { profile: x, upstream: '' } : { profile: x.slice(0, at), upstream: x.slice(at + 1) }; });
    const prices = await Promise.all(pairs.map(async ({ profile, upstream }) => {
      if (!PROFILE_RE.test(profile)) return { profile, upstream, status: 'unsupported', message: 'Not an Anthropic Bedrock inference profile id.' };
      return (await priceFor(profile, upstream || undefined)) ?? { profile, upstream, status: 'unsupported', message: `No upstream named ${upstream}.` };
    }));
    return ok({ prices });
  }),
  // Model × upstream routing matrix from the saved config. Registered before /models/:id/probe.
  route('GET', '/models/routing', async () => {
    const { aws, s } = getCtx();
    const cfg = await loadConfig(aws, s);
    const upstreams = cfg.upstreams.map((u) => ({ id: String(u.name ?? u.provider), provider: String(u.provider ?? ''), region: u.region == null ? null : String(u.region) }));
    const rows = cfg.models.map((m) => ({ model: m.id, cells: Object.fromEntries(upstreams.map((u) => [u.id, m.upstreamModel[u.id] ?? null])) as Record<string, string | null> }));
    return ok({ upstreams, rows });
  }),
  // 5-token test request for a profile not yet in the catalog (Add model). Same cache and cost as the per-model probe.
  // Admins only (403 for viewers); ?fresh=1 makes a new call instead of returning the cached result.
  route('GET', '/models/probe', async (req) => {
    const denied = adminsOnly(req); if (denied) return denied;
    const profile = q1(req.query, 'profile') ?? '';
    if (!PROFILE_RE.test(profile)) return bad('profile must be an Anthropic Bedrock inference profile id.');
    return ok({ profileId: profile, ...(await probe(profile, wantsFresh(req))) });
  }),
  // 5-token reachability probe. Rate-limited by cache (10 min per model) unless ?fresh=1. Costs a few tokens; admins only.
  route('GET', '/models/:id/probe', async (req, p) => {
    const denied = adminsOnly(req); if (denied) return denied;
    const { aws, s } = getCtx();
    const cfg = await loadConfig(aws, s);
    const m = cfg.models.find((x) => x.id === p.id);
    if (!m) return notFound('model');
    const profileId = Object.values(m.upstreamModel)[0];
    return ok({ id: m.id, profileId, ...(await probe(profileId, wantsFresh(req))) });
  }),
];

function probe(profileId: string, fresh = false) {
  const { aws } = getCtx();
  // A fresh call replaces the cached result, so the next plain read shows the newest one.
  if (fresh) invalidate('probe:' + profileId);
  return cached('probe:' + profileId, TTL.long, async () => {
    const t0 = Date.now();
    try {
      const r = await aws.bedrockRuntime.send(new ConverseCommand({ modelId: profileId, messages: [{ role: 'user', content: [{ text: 'ping' }] }], inferenceConfig: { maxTokens: 5 } }));
      return { ok: true, ms: Date.now() - t0, stopReason: r.stopReason, at: new Date().toISOString() };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, error: (e as Error).name + ': ' + (e as Error).message, at: new Date().toISOString() };
    }
  });
}
