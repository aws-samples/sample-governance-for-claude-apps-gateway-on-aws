// Per-person monthly spend caps, the default for new people, and the Spend limits page's writes and export.
// See api/src/routes/caps.ts and api/src/routes/quotas.ts.
import { useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { apiSend } from './drafts';
import { ApiError, authedFetch, type SpendQuery } from './api';
import { useWrite } from './write';
import { dismiss, errorText, notify } from '@/components/feedback';

export interface CapResult { sub: string; ok: boolean; capUsd: number | null; message: string }
export interface ConsoleSettings { defaultMonthlyCapUsd: number | null; updatedAt: string | null; updatedBy: string | null; version?: string }

/** Anything that reads spend or caps refetches after a change. */
const touches = (k: unknown) => typeof k === 'string' && (k.startsWith('/users') || k.startsWith('/quotas') || k === '/onboarding' || k === '/settings/console');

export function useSetMonthlyCaps() {
  const qc = useQueryClient();
  return async (subs: string[], monthlyUsd: number | null) => {
    const r = await apiSend<{ capUsd: number | null; results: CapResult[] }>('PUT', '/quotas/users', { users: subs, monthlyUsd });
    await qc.invalidateQueries({ predicate: (q) => touches(q.queryKey[0]) });
    return r;
  };
}

/** A save refused because someone saved first: what they saved, so the panel can show both values. */
export class SettingsConflict extends Error { constructor(public current: ConsoleSettings) { super('changed'); } }
/**
 * Save the cap new people get, carrying the version it was read at (09 B). Busy + double-submit guard via useWrite;
 * refreshes quotas and onboarding only; success notification "New people now get $X / month".
 */
export function useSaveDefaultCap() {
  return useWrite({
    run: async (defaultMonthlyCapUsd: number | null, version: string | undefined) => {
      try { return await apiSend<ConsoleSettings>('PUT', '/settings/console', { defaultMonthlyCapUsd, ...(version ? { version } : {}) }); }
      catch (e) { if (e instanceof ApiError && e.status === 409 && (e.body as { current?: ConsoleSettings })?.current) throw new SettingsConflict((e.body as { current: ConsoleSettings }).current); throw e; }
    },
    refresh: ['/quotas', '/onboarding', '/settings/console'],
    success: (r) => ({ title: r.defaultMonthlyCapUsd == null ? 'New people now get no cap' : `New people now get ${money(r.defaultMonthlyCapUsd)} / month`, detail: 'People already in the pool keep their cap.' }),
  });
}

/* ---------- a write refused with 403: the role changed to viewer ---------- */
let viewOnly = false; const subs = new Set<() => void>();
/** True once a write came back view_only: the page turns read-only without waiting for a refetch. */
export const useViewOnly = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => viewOnly);
export const isViewOnlyError = (e: unknown) => e instanceof ApiError && e.status === 403 && (e.body as { error?: string } | null)?.error === 'view_only';
/** Call from a write's catch: on view_only, notify once and latch read-only. Returns true when it handled it. */
export function handleViewOnly(e: unknown): boolean {
  if (!isViewOnlyError(e)) return false;
  if (!viewOnly) { viewOnly = true; subs.forEach((f) => f()); }
  notify({ id: 'view-only', tone: 'bad', title: "You're now a viewer; nothing was changed", detail: 'An admin changed your Admin Center role. The page is read-only now.' });
  return true;
}
/** Test helper. */
export function __resetViewOnly() { viewOnly = false; subs.forEach((f) => f()); }

/* ---------- CSV export (built by the API for every matching row) ---------- */
export interface ExportResp { filename: string; rows: number; truncated: boolean; csv: string }
let exports = 0;
/**
 * GET /quotas/export with the page's period, filter, search and sort; a progress notification with Cancel while the
 * API builds it, then the download and a success notification; a failure stays with Retry. The object URL is revoked.
 */
export async function exportSpendCsv(p: Omit<SpendQuery, 'page' | 'limit'>, expected?: number): Promise<void> {
  const id = `export-${++exports}`;
  const ctl = new AbortController();
  notify({ id, tone: 'progress', title: expected ? `Preparing CSV · ${expected.toLocaleString('en-US')} ${expected === 1 ? 'person' : 'people'}` : 'Preparing CSV…', detail: `All matching rows for ${p.period}, built by the API.`, action: { label: 'Cancel', onClick: () => { ctl.abort(); dismiss(id); } } });
  try {
    const u = new URL('/api/quotas/export', window.location.origin);
    for (const [k, v] of Object.entries({ period: p.period, sort: p.sort, q: p.q, filter: p.filter && p.filter !== 'all' ? p.filter : undefined })) if (v) u.searchParams.set(k, String(v));
    const r = await authedFetch(u.toString(), { signal: ctl.signal });
    const body = await r.json().catch(() => null);
    if (!r.ok) throw new ApiError(r.status, body);
    const out = body as ExportResp;
    const url = URL.createObjectURL(new Blob([out.csv], { type: 'text/csv;charset=utf-8' }));
    try { const a = document.createElement('a'); a.href = url; a.download = out.filename; document.body.appendChild(a); a.click(); a.remove(); }
    finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
    notify({ id, tone: 'ok', title: `CSV downloaded · ${out.rows.toLocaleString('en-US')} ${out.rows === 1 ? 'row' : 'rows'}`, detail: out.truncated ? `${out.filename} · the gateway list was cut at its read limit` : out.filename });
  } catch (e) {
    if (ctl.signal.aborted) return;
    notify({ id, tone: 'bad', title: "Couldn't export the CSV", detail: errorText(e), action: { label: 'Retry', onClick: () => { void exportSpendCsv(p, expected); } } });
  }
}

/** Who made a cap change, as the history shows it: the console's write key reads as "console". */
export const actorLabel = (a: string | null | undefined) => (a === 'admin-key:operator' ? 'console' : a || 'unknown');

/** "12.5" → 12.5; "" → null (no cap); anything else → NaN, so callers can show the field's error. */
export const parseUsd = (s: string): number | null => (s.trim() === '' ? null : /^\$?\s*\d+(\.\d{1,2})?$/.test(s.trim()) ? Number(s.trim().replace(/^\$\s*/, '')) : NaN);
export const usd = (n: number | null | undefined) => (n == null ? 'No cap' : `$${n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`);
/** $1,234.50: always two decimals (amounts on the Spend limits page). */
export const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** First moment of next month, UTC: when monthly caps reset. */
export const monthlyReset = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
