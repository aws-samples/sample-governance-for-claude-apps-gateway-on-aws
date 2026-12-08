import { useEffect, useMemo, useState } from 'react';
import type { ModelEntry } from '@shared/types';
import type { RawPriceRow } from '@shared/policyEdit';
import { useApi, type ConfigResp, type RecordedQuery } from './api';

/** /models row: catalog entry plus the Bedrock profile, IAM simulation and retention checks. */
export type ModelRow = ModelEntry & { profile: { status: string; regions: string[] } | null; iamDecision: string; retentionRequirement: string; retentionSatisfied: boolean | null };
export type ModelsResp = { models: ModelRow[]; accountRetention: { mode: string | null; note?: string }; autoIncludeBuiltinModels: boolean; upstreams: Array<Record<string, unknown>>; pricing?: RawPriceRow[] };
export type Traffic = { byModel: Array<{ model: string; n: number; errors: number; p50: number | null }>; queries?: RecordedQuery[] };
export type BedrockModel = { id: string; profileId: string; invocations: number; throttles: number; inputTokens: number; outputTokens: number; avgLatencyMs: number | null };
export type BedrockResp = { note: string; perModel: BedrockModel[]; quotas: unknown };

/** One catalog row; `checks` is null when only the saved config is known (/models needs AWS and failed). */
export type CatalogModel = ModelEntry & { checks: Pick<ModelRow, 'profile' | 'iamDecision' | 'retentionRequirement' | 'retentionSatisfied'> | null };

/**
 * The model catalog from /models, falling back to the saved config's models list when /models fails
 * (Bedrock / IAM checks then read as unknown instead of the whole page going blank). Same keys as Sidebar.
 */
export function useModelCatalog() {
  const m = useApi<ModelsResp>('/models', undefined, { ranged: false, refetchInterval: 300_000 });
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  // A refetch of a query that never had data resets it to pending; keep the fallback while it retries (no flicker, no loading loop).
  const mFailed = !m.data && (!!m.error || m.errorUpdatedAt > 0);
  const models = useMemo<CatalogModel[] | null>(() => {
    if (m.data) return m.data.models.map((x) => ({ ...x, checks: { profile: x.profile, iamDecision: x.iamDecision, retentionRequirement: x.retentionRequirement, retentionSatisfied: x.retentionSatisfied } }));
    if (mFailed && c.data) return c.data.models.map((x) => ({ ...x, checks: null }));
    return null;
  }, [m.data, mFailed, c.data]);
  const failed = mFailed && !!c.error;
  return {
    models, resp: m.data, config: c.data, checksError: mFailed, failed,
    /** The API's own words when the whole catalog is unavailable. */
    error: failed ? (m.error ?? c.error) : null,
    retry: () => { void m.refetch(); void c.refetch(); },
  };
}

/**
 * Whether a request to this model would go through, from the checks /models ran when the page loaded. A plain fact:
 * `ok` true = callable, false = the named check would stop the request (shown red), null = not known (grey, never
 * green), with the reason in `note`.
 */
export function readiness(x: CatalogModel, retention?: { note?: string } | null): { ok: boolean | null; text: string; note?: string } {
  const k = x.checks;
  if (!k) return { ok: null, text: 'Unknown', note: 'Bedrock checks unavailable' };
  if (!k.profile) return { ok: false, text: 'Profile not found' };
  if (k.profile.status !== 'ACTIVE') return { ok: false, text: `Profile ${k.profile.status.toLowerCase()}` };
  if (k.iamDecision !== 'allowed') return k.iamDecision === 'unknown' ? { ok: null, text: 'IAM unknown', note: "the task role couldn't be simulated" } : { ok: false, text: 'IAM denies InvokeModel' };
  if (k.retentionRequirement !== 'default') {
    if (k.retentionSatisfied === false) return { ok: false, text: `Needs ${k.retentionRequirement}`, note: 'account retention mode not set' };
    if (k.retentionSatisfied == null) return { ok: null, text: 'Retention mode unknown', note: retention?.note ?? "the Admin Center's IAM role can't read it (bedrock:GetAccountDataRetention)" };
    return { ok: true, text: 'Callable', note: `needs ${k.retentionRequirement} · set` };
  }
  return { ok: true, text: 'Callable' };
}

/** Viewport width, live. Layout decisions that change what's rendered (not just how) use this, not CSS. */
export function useViewportWidth(): number {
  const [w, setW] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth));
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return w;
}
/** ≥1024 wide (all columns) · 768–1023 tablet (three columns) · <768 phone (row cards). */
export type Layout = 'wide' | 'tablet' | 'phone';
export const layoutFor = (w: number): Layout => (w >= 1024 ? 'wide' : w >= 768 ? 'tablet' : 'phone');
export const useLayout = (): Layout => layoutFor(useViewportWidth());
