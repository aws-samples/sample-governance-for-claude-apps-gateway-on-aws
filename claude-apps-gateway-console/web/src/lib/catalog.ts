// Model catalog lookups (api/src/core/catalog.ts): Discover, readiness, AWS Price List rates, test request.
// All read-only. Results are computed when asked (the API caches them for a few minutes); nothing is stored.
import { useQuery } from '@tanstack/react-query';
import { RATE_KEYS, priceKey, type ProfileScope, type RateKey, type Rates, type RawModel, type RawPriceRow } from '@shared/policyEdit';
import { api } from './api';
import { errorText } from '@/components/feedback';

export interface DiscoverVariant { profileId: string; scope: ProfileScope; status: string; regions: string[] }
export interface DiscoveredModel { base: string; name: string; variants: DiscoverVariant[] }
export interface DiscoverResp { available: boolean; region: string; reason?: string; models: DiscoveredModel[] }

export interface PriceSource { service: string; region: string; scope: ProfileScope; tier: 'Standard'; publishedAt: string | null; readAt: string }
export type PriceResp = { profile: string; upstream: string } & (
  | { status: 'found'; rates: Rates; source: PriceSource }
  | { status: 'not_listed'; rates: Partial<Rates>; missing: RateKey[]; source: PriceSource }
  | { status: 'unreachable'; message: string; source: PriceSource }
  | { status: 'unsupported'; message: string });

export interface ReadinessCheck { id: 'profile' | 'iam' | 'retention' | 'guardrail'; state: 'ok' | 'fail' | 'unknown'; blocking: boolean; text: string; fix?: string }
export interface ReadinessResp { profile: string; upstream: string; region: string; checks: ReadinessCheck[] }
export interface ProbeResp { profileId: string; ok: boolean; ms: number; stopReason?: string; error?: string; at: string }

/** An Anthropic Bedrock inference profile id (same rule as the API). */
export const PROFILE_RE = /^([a-z]{2,6}\.)?anthropic\.[A-Za-z0-9.:_-]{1,120}$/;
const FIVE_MIN = 300_000;
export const useDiscover = (enabled = true) =>
  useQuery<DiscoverResp>({ queryKey: ['/models/discover'], queryFn: () => api<DiscoverResp>('/models/discover'), enabled, staleTime: FIVE_MIN, retry: false });
export const useReadiness = (profile: string | null, upstream: string | null) =>
  useQuery<ReadinessResp>({ queryKey: ['/models/readiness', profile, upstream], queryFn: () => api<ReadinessResp>('/models/readiness', { profile: profile!, upstream: upstream! }), enabled: !!profile && !!upstream, staleTime: FIVE_MIN, retry: false });
const priceQuery = (profile: string, upstream: string) => ({ queryKey: ['/models/price', profile, upstream], queryFn: () => api<PriceResp>('/models/price', { profile, upstream }), staleTime: FIVE_MIN, retry: false });
export const usePrice = (profile: string | null, upstream: string | null) =>
  useQuery<PriceResp>({ ...priceQuery(profile ?? '', upstream ?? ''), enabled: !!profile && !!upstream });

export interface PriceEntry { data?: PriceResp; loading: boolean; error?: string }
/**
 * AWS rates for many (profile, upstream) pairs, keyed `profile|upstream`: ONE request to /models/prices for the lot
 * (it used to be one request per model and upstream). Pairs that aren't Anthropic profile ids are left out.
 */
export function usePrices(pairs: Array<{ profile: string; upstream: string }>): Map<string, PriceEntry> {
  const keys = [...new Set(pairs.filter((p) => p.profile && p.upstream && PROFILE_RE.test(p.profile)).map((p) => `${p.profile}|${p.upstream}`))].sort();
  const q = useQuery<{ prices: PriceResp[] }>({
    queryKey: ['/models/prices', keys.join(',')], queryFn: () => api<{ prices: PriceResp[] }>('/models/prices', { pairs: keys.join(',') }),
    enabled: keys.length > 0, staleTime: FIVE_MIN, retry: false, placeholderData: (prev) => prev,
  });
  const got = new Map((q.data?.prices ?? []).map((p) => [`${p.profile}|${p.upstream}`, p]));
  return new Map(keys.map((k) => [k, { data: got.get(k), loading: q.isLoading || (q.isFetching && !got.has(k)), error: q.error ? errorText(q.error) : undefined }]));
}
/** Test call for a profile not yet in the catalog (Add model). `fresh` skips the API's 10-minute cache. */
export const runProbe = (profile: string, fresh = false) => api<ProbeResp>('/models/probe', fresh ? { profile, fresh: '1' } : { profile });
/** Test call for a catalog model. */
export const runModelProbe = (id: string, fresh = false) => api<ProbeResp & { id: string }>(`/models/${encodeURIComponent(id)}/probe`, fresh ? { fresh: '1' } : undefined);

/** Rates rounded the way the editor shows them; equal within a hundredth of a cent. */
export const sameRate = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && Math.abs(a - b) < 1e-6;
export const fmtRate = (n: number | undefined) => (n === undefined ? '—' : n.toFixed(2));
export const SCOPE_LABEL: Record<ProfileScope, string> = { geo: 'Geographic', global: 'Global', region: 'In-region' };
/** AWS rates in a price answer, when it has any. */
export const awsRatesOf = (p: PriceResp | undefined): Partial<Rates> | null => (p && (p.status === 'found' || p.status === 'not_listed') ? p.rates : null);
/** Rates in `row` that differ from AWS's (only rates AWS lists). */
export const differingRates = (row: RawPriceRow, aws: Partial<Rates>) => RATE_KEYS.filter((k) => aws[k] !== undefined && !sameRate(row[k] as number | undefined, aws[k]));

/** The catalog state a draft saves. */
export interface CatalogState { models: RawModel[]; pricing: RawPriceRow[]; autoInclude: boolean }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/**
 * Someone saved a newer version (409): put my unsaved edit on top of theirs. My edit is what changed between the
 * version I last saved (`saved`) and what's on my page (`mine`), per model id and per price row; everything else is
 * theirs. A model or row I removed stays removed; one I added is appended.
 */
export function reapply(saved: CatalogState, mine: CatalogState, theirs: CatalogState): CatalogState {
  const byId = (l: RawModel[]) => new Map(l.map((m) => [m.id, m]));
  const s = byId(saved.models), m = byId(mine.models);
  const models: RawModel[] = [];
  for (const t of theirs.models) {
    const touched = !same(s.get(t.id), m.get(t.id));
    if (!touched) models.push(t);
    else if (m.has(t.id)) models.push(m.get(t.id)!);
  }
  for (const x of mine.models) if (!theirs.models.some((t) => t.id === x.id) && !same(s.get(x.id), x)) models.push(x);
  const byKey = (l: RawPriceRow[]) => new Map(l.map((r) => [priceKey(r), r]));
  const sp = byKey(saved.pricing), mp = byKey(mine.pricing);
  const pricing: RawPriceRow[] = [];
  for (const t of theirs.pricing) {
    const k = priceKey(t); const touched = !same(sp.get(k), mp.get(k));
    if (!touched) pricing.push(t);
    else if (mp.has(k)) pricing.push(mp.get(k)!);
  }
  for (const r of mine.pricing) if (!theirs.pricing.some((t) => priceKey(t) === priceKey(r)) && !same(sp.get(priceKey(r)), r)) pricing.push(r);
  return { models, pricing, autoInclude: saved.autoInclude !== mine.autoInclude ? mine.autoInclude : theirs.autoInclude };
}
/** What another tab or admin changed between `before` and `after`: one line per model, price row or switch. */
export function catalogDelta(before: CatalogState, after: CatalogState): string[] {
  const out: string[] = [];
  for (const a of after.models) { const b = before.models.find((x) => x.id === a.id); if (!b) out.push(`Added ${a.label ?? a.id}`); else if (!same(a, b)) out.push(`Changed ${a.label ?? a.id}`); }
  for (const b of before.models) if (!after.models.some((x) => x.id === b.id)) out.push(`Removed ${b.label ?? b.id}`);
  for (const a of after.pricing) { const b = before.pricing.find((x) => priceKey(x) === priceKey(a)); if (!b) out.push(`Added a price for ${a.model} on ${a.upstream}`); else if (!same(a, b)) out.push(`Changed the price of ${a.model} on ${a.upstream}`); }
  for (const b of before.pricing) if (!after.pricing.some((x) => priceKey(x) === priceKey(b))) out.push(`Removed the price of ${b.model} on ${b.upstream}`);
  if (before.autoInclude !== after.autoInclude) out.push(after.autoInclude ? 'Turned on the gateway built-ins' : 'Turned off the gateway built-ins');
  return out;
}
