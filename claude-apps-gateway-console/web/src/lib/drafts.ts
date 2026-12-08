// Edit mode client: drafts, presence, review and publish (see api/src/routes/drafts.ts). Local editing writes local
// files only; managed editing keeps drafts in the config bucket and publishes a new S3 version of gateway.yaml.
// A console without an edit mode is GET-only for config and never shows these.
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Meta } from '@shared/types';
import type { Change, Conflict, Lint, RawModel, RawPolicy, RawPriceRow, RawTelemetry } from '@shared/policyEdit';
import type { InsightValues } from '@shared/insights';
import { ApiError, api, authedFetch, useApi, type DiffLine } from './api';
import { useIsAdmin } from './access';
import { confirmAction, notify } from '@/components/feedback';

/** One id per browser tab, so two tabs editing the same draft see each other. */
export function sessionId(): string {
  let s = sessionStorage.getItem('console.session');
  if (!s) { s = crypto.randomUUID(); sessionStorage.setItem('console.session', s); }
  return s;
}

export async function apiSend<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, opts: { version?: number } = {}): Promise<T> {
  const headers: Record<string, string> = { 'x-console-session': sessionId() };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (opts.version !== undefined) headers['if-match'] = String(opts.version);
  const r = await authedFetch('/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const out = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, out);
  return out as T;
}

export type DraftKind = 'policies' | 'catalog' | 'telemetry' | 'insights';
export type DraftOrigin = 'edit' | 'new' | 'delete' | 'reorder' | 'restore' | 'duplicate' | 'import' | 'catalog' | 'telemetry' | 'insights';
export interface Holder { session: string; email: string; at: string }
export interface Draft {
  id: string; kind: DraftKind; title: string; origin: DraftOrigin; focus: string | null; author: string;
  createdAt: string; updatedAt: string; version: number; baseSha: string;
  basePolicies: RawPolicy[]; baseModels: RawModel[]; policies: RawPolicy[]; ids: string[]; models: RawModel[]; holder: Holder | null;
  baseTelemetry?: RawTelemetry; telemetry?: RawTelemetry;
  /** Insights drafts: the switches asked for. */
  insights?: Partial<InsightValues>;
  /** Catalog drafts: pricing.overrides rows and auto_include_builtin_models. */
  basePricing?: RawPriceRow[]; pricing?: RawPriceRow[]; baseAutoInclude?: boolean; autoInclude?: boolean;
}
export interface DraftView { draft: Draft; stale: boolean; held: Holder | null; mine: boolean; lints: Lint[]; errors: number; warnings: number; changes: Change[] }
export interface DraftSummary { id: string; kind: DraftKind; title: string; origin: DraftOrigin; focus: string | null; author: string; createdAt: string; updatedAt: string; version: number; stale: boolean; held: Holder | null; errors: number; warnings: number; changes: number }
export type EditMode = 'local' | 'managed';
export interface DraftsResp { editMode: EditMode; publishedSha: string; drafts: DraftSummary[] }
export interface DiffPart { added: number; removed: number; lines: DiffLine[] }
export interface DraftDiff {
  draftId: string; version: number; stale: boolean;
  /** Where publish writes: local files, or a new S3 version (managed). Older servers omit it (local). */
  mode?: EditMode;
  files: { config: string; template: { file: string | null; ok: boolean; reason?: string } };
  yaml: DiffPart;
  /** desktopSessions: present when the draft changes whether Claude Desktop sessions (Cowork) get the
   *  policy's Claude Code settings, on the gateway version the draft ships on (serve_to_desktop, gateway 2.1.309). */
  clients: Array<{ policy: string; status: 'added' | 'removed' | 'changed'; desktop: DiffPart; code: DiffPart; desktopSessions?: { gatewayVersion: string | null; before: boolean; after: boolean } }>;
  impact: { available: boolean; reason?: string; people: number; moves: Array<{ email: string | null; from: string; to: string }> };
  note: string;
}
export type PublishResult = LocalPublishResult | ManagedPublishResult;
interface PublishBase { published: true; at: string; draftId?: string; title: string; kind: DraftKind; beforeSha: string; afterSha: string; changes: number }
export interface LocalPublishResult extends PublishBase {
  mode?: 'local'; backup: string;
  files: { config: string; template: { file: string | null; written: boolean; reason?: string } };
  deploy: { note: string; commands: string[]; undo: string };
}
/** Saved as a new S3 version; nothing runs it until it's built and deployed. */
export interface ManagedPublishResult extends PublishBase {
  mode: 'managed'; versionId: string | null; location: string; author: string; publishedBy: string;
  deploy: { note: string; commands: string[] };
}
export interface RebaseResp extends Partial<DraftView> { rebased: boolean; upToDate?: boolean; conflicts?: Conflict[]; orderConflict?: boolean }

/** True when this console has an edit mode on (CONSOLE_EDIT_MODE=local or managed) and the caller is the admin. */
export const isEditMode = (m: Meta['editMode'] | undefined): m is EditMode => m === 'local' || m === 'managed';
export function useEditMode(): { editable: boolean; mode: EditMode | null; loading: boolean; meta: Meta | undefined } {
  const meta = useApi<Meta>('/meta', undefined, { ranged: false });
  const admin = useIsAdmin();
  const mode = isEditMode(meta.data?.editMode) ? meta.data!.editMode as EditMode : null;
  return { editable: !!mode && admin, mode, loading: meta.isLoading, meta: meta.data };
}

export const useDrafts = (kind?: DraftKind, enabled = true) =>
  useQuery<DraftsResp>({ queryKey: ['drafts', kind ?? 'all'], queryFn: () => api<DraftsResp>('/drafts', { kind }), enabled, refetchInterval: 15_000 });
export const useDraft = (id: string | null) =>
  useQuery<DraftView>({ queryKey: ['draft', id], queryFn: () => api<DraftView>(`/drafts/${id}`), enabled: !!id, refetchInterval: false, staleTime: Infinity, retry: false });
export const useDraftDiff = (id: string | null, version: number | undefined, enabled = true) =>
  useQuery<DraftDiff>({ queryKey: ['draft-diff', id, version], queryFn: () => api<DraftDiff>(`/drafts/${id}/diff`), enabled: !!id && enabled, staleTime: Infinity });

export const createDraft = (body: { kind: DraftKind; title?: string; origin?: DraftOrigin; focus?: string | null; policies?: RawPolicy[]; ids?: string[]; models?: RawModel[]; telemetry?: RawTelemetry; insights?: Partial<InsightValues>; fromVersion?: string; policyId?: string }) => apiSend<DraftView>('POST', '/drafts', body);
/** copyOf: for a duplicated policy, { <its new id>: <the id it was copied from> } (its secrets come from the source). */
export const saveDraft = (id: string, version: number, body: { title?: string; policies?: RawPolicy[]; ids?: string[]; copyOf?: Record<string, string>; models?: RawModel[]; pricing?: RawPriceRow[]; autoInclude?: boolean; telemetry?: RawTelemetry; insights?: Partial<InsightValues>; focus?: string | null }) => apiSend<DraftView>('PUT', `/drafts/${id}`, body, { version });
export const discardDraft = (id: string) => apiSend<{ deleted: string }>('DELETE', `/drafts/${id}`);
export const takeOver = (id: string) => apiSend<DraftView & { previousHolder: Holder | null }>('POST', `/drafts/${id}/takeover`);
export const releaseDraft = (id: string) => apiSend<{ released: true }>('POST', `/drafts/${id}/release`);
export const rebaseDraft = (id: string, resolutions: Record<string, 'mine' | 'theirs' | 'union'> = {}) => apiSend<RebaseResp>('POST', `/drafts/${id}/rebase`, { resolutions });
export const publishDraft = (id: string, version: number) => apiSend<PublishResult>('POST', `/drafts/${id}/publish`, {}, { version });

/** Gateway check: the draft's exact gateway.yaml booted on the running image's gateway (api/src/core/gatewayCheck.ts). */
export interface CheckIssue { path: string; policyIndex: number | null; block: 'cli' | 'desktop' | null; key: string | null; message: string }
/** running: the deployed console checks in its CodeBuild project; the result is read back by polling. */
/** warnings: the gateway's boot warnings about the file; a pass can carry them (2.1.309 accepts an unknown Desktop key
 *  with a warning and sends it to Claude Desktop as written). Absent on results recorded before the field existed. */
export interface CheckResult { status: 'passed' | 'rejected' | 'error' | 'running'; sha: string; image: string | null; gatewayVersion: string | null; ms: number; at: string; message: string | null; issues: CheckIssue[]; warnings?: CheckIssue[]; log: string[] }
export interface CheckResp { sha: string; result: CheckResult | null }
/** Result for the draft as it is now (null: never checked, or changed since the last check). */
export const useDraftCheck = (id: string | null, version: number | undefined, enabled = true) =>
  useQuery<CheckResp>({ queryKey: ['draft-check', id, version], queryFn: () => api<CheckResp>(`/drafts/${id}/check`), enabled: !!id && enabled, staleTime: Infinity,
    refetchInterval: (q) => (q.state.data?.result?.status === 'running' ? 5_000 : false) });
export const runDraftCheck = (id: string) => apiSend<CheckResp>('POST', `/drafts/${id}/check`);

/** Re-fetch everything that reads the config after a publish. */
export function useInvalidateAfterPublish() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ predicate: (q) => { const k = String(q.queryKey[0]); return k.startsWith('/config') || k.startsWith('/policies') || k.startsWith('/models') || k === '/users' || k === '/meta' || k === 'drafts' || k === 'publishes'; } });
}

/**
 * Presence: heartbeats every 15 s while the editor is open. `mine` false means another tab or person is editing.
 * Releases the draft when the editor unmounts, so the next person doesn't wait for the hold to lapse.
 */
export function usePresence(id: string | null): { mine: boolean | null; holder: Holder | null; version: number | null; error: string | null; refresh: () => void } {
  const [state, setState] = useState<{ mine: boolean | null; holder: Holder | null; version: number | null; error: string | null }>({ mine: null, holder: null, version: null, error: null });
  const tick = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    // A failed heartbeat keeps the last known holder and says why; the next beat (15 s) tries again.
    const beat = () => apiSend<{ mine: boolean; holder: Holder | null; version: number }>('POST', `/drafts/${id}/heartbeat`)
      .then((r) => { if (alive) setState({ mine: r.mine, holder: r.holder, version: r.version, error: null }); })
      .catch((e) => { if (alive) setState((s) => ({ ...s, error: draftErrorMessage(e) })); });
    tick.current = beat;
    beat();
    const t = setInterval(beat, 15_000);
    return () => {
      alive = false; clearInterval(t);
      // The page is gone; if the release fails the hold lapses on its own (HOLD_MS), so log it rather than show it.
      void releaseDraft(id).catch((e) => { console.warn(`[drafts] release of ${id} failed: ${draftErrorMessage(e)}`); });
    };
  }, [id]);
  return { ...state, refresh: () => tick.current() };
}

/** Message for a failed draft call, by the API's error code. */
export function draftErrorMessage(e: unknown): string {
  if (!(e instanceof ApiError)) return (e as Error)?.message ?? 'Something went wrong.';
  const b = (e.body ?? {}) as { error?: string; message?: string; detail?: unknown };
  switch (b.error) {
    case 'version_conflict': return 'This draft changed in another tab since you opened it. Reload to see the latest version.';
    case 'held': return 'Someone else is editing this draft.';
    case 'stale': return 'Someone published since this draft started. Update the draft first.';
    case 'lint_errors': return 'Fix the errors before publishing.';
    case 'check_required': return b.message ?? 'Run the gateway check on this version of the draft first.';
    case 'no_changes': return 'This draft matches what\'s published, so there\'s nothing to publish.';
    case 'no_local_config': return 'Local editing needs GATEWAY_CONFIG_FILE pointing at the gateway\'s cdk/gateway.yaml.';
    case 'no_config_bucket': return 'Managed editing needs CONFIG_S3_URI pointing at the config bucket\'s gateway.yaml.';
    case 'read_only': return 'The Admin Center is read-only.';
    case 'build_in_progress': return 'A build is running in the Admin Center\'s build project. One runs at a time; try again when it finishes.';
    case 'no_build_runner': return b.message ?? 'The Admin Center has no build path.';
    default: {
      const d = b.detail as { message?: unknown } | null | undefined;
      return b.message ?? (typeof b.detail === 'string' ? b.detail : null) ?? (d && typeof d === 'object' && typeof d.message === 'string' ? d.message : null) ?? b.error ?? `Request failed (${e.status}).`;
    }
  }
}

/**
 * Discard a draft through the console's confirm dialog (replaces window.confirm). The dialog stays open and busy until
 * the API answers; a failure (e.g. held by another admin, 423) is shown in the dialog and nothing navigates away.
 * Resolves true only when the draft is gone.
 */
export async function discardWithConfirm(qc: ReturnType<typeof useQueryClient>, d: { id: string; title: string; changes?: number }, what = 'draft'): Promise<boolean> {
  const changes = d.changes != null ? ` and its ${d.changes} change${d.changes === 1 ? '' : 's'}` : '';
  const ok = await confirmAction({
    title: `Discard this ${what}?`,
    body: `"${d.title}"${changes} will be deleted. Nothing that is running changes.`,
    confirmLabel: 'Discard draft', cancelLabel: 'Keep draft', busyLabel: 'Discarding…', danger: true,
    run: async () => { try { await discardDraft(d.id); } catch (e) { throw new Error(draftErrorMessage(e)); } },
  });
  if (ok) {
    qc.removeQueries({ queryKey: ['draft', d.id] });
    await qc.invalidateQueries({ queryKey: ['drafts'] });
    notify({ tone: 'ok', title: `Discarded "${d.title}"` });
  }
  return ok;
}
