// Model catalog editor: the top-level `models:` list, its pricing.overrides rows and
// auto_include_builtin_models, all in one catalog draft. One collapsible row per model with its price on the row;
// expanding shows label, the fixed gateway id, the upstream model and the four rates against AWS. Search and filters
// (All, Changed, New, With errors) keep 100 models scannable. Remove has no dialog: the row reads "Removed · Undo" until
// publish (blocked while a policy offers the model). Add a model goes through AddModelSheet.
//
// Saving: edits autosave 0.7 s after the last change. The status bar is always visible and names the state: Saving… /
// Saved · vN / Not saved + Retry now (edits kept) / 409 changed elsewhere (Show what changed, Load vN and re-apply my
// edit) / 423 or another tab holding it: read-only + Take over / errors block publish (Go to it) / stale (Update draft
// to the latest). Leaving while Saving, Not saved or Publishing asks first. The editor keeps its state across saves.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight, Plus, Undo2, X } from 'lucide-react';
import { MODEL_ID_RE, lintModels, matchKey, policyLabel, priceKey, RATE_KEYS, suggestModelId, type Lint, type RateKey, type RawModel, type RawPolicy, type RawPriceRow } from '@shared/policyEdit';
import { ApiError, api, useApi, type ConfigResp } from '@/lib/api';
import { createDraft, discardWithConfirm, draftErrorMessage, saveDraft, takeOver, useEditMode, type DraftView, type Holder, type PublishResult } from '@/lib/drafts';
import { awsRatesOf, catalogDelta, differingRates, fmtRate, reapply, SCOPE_LABEL, usePrices, type CatalogState, type PriceEntry } from '@/lib/catalog';
import { useLayout } from '@/lib/models';
import { refreshes } from '@/lib/write';
import { useLeaveGuard } from '@/lib/leaveGuard';
import { confirmAction, notify } from '@/components/feedback';
import { Badge, Panel, Pills, Seg, Sheet, cn } from '@/components/ui';
import { Menu } from '@/components/Menu';
import { modelColor } from '@/lib/colors';
import { FIELD } from '@/components/policy/edit/inputs';
import { Review } from '@/components/policy/edit/Review';
import { FLOW_BTN, FLOW_PRIMARY, FlowBar, type FlowStep } from '@/components/flow/FlowBar';
import { SavedFlow, type OfferStep } from '@/components/flow/SavedFlow';
import { BTN, PRIMARY, draftHref } from '@/components/policy/edit/DraftsPanel';
import { StaleBanner } from '@/pages/access/StaleBanner';
import { keepRange } from '@/shell/nav';
import { ago } from '@/lib/format';
import { RateInput } from './Pricing';
import { hhmm } from './TestCall';
import { AddModelSheet, type AddResult } from './AddModelSheet';

type Profiles = { profiles: Array<{ id: string; status: string; regions: string[] }> };
/** us.anthropic.claude-haiku-4-5-20251001-v1:0 → claude-haiku-4-5 (a suggestion; the id is yours to choose). */
export const suggestId = suggestModelId;
type Dict = Record<string, unknown>;
const RATE_LABEL: Record<RateKey, string> = { input: 'Input', output: 'Output', cache_read: 'Cache read', cache_write: 'Cache write (1 h)' };
const RATE_SHORT: Record<RateKey, string> = { input: 'in', output: 'out', cache_read: 'cache r', cache_write: 'cache w' };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const AUTOSAVE_MS = 700;

/** Models to offer once the catalog publishes, per policy identity. Kept in the browser with the draft id. */
interface Offer { model: string; policies: string[] }
const offerKey = (draftId: string) => `console.catalogOffers.${draftId}`;
const readOffers = (draftId: string): Offer[] => { try { return JSON.parse(localStorage.getItem(offerKey(draftId)) ?? '[]') as Offer[]; } catch { return []; } };

/**
 * After the catalog saves: open a policy draft that appends the new models to the chosen policies. If saving the
 * policy draft fails after it was created, Retry reuses that draft instead of creating a second one, also after a
 * reload: the created draft's id is kept in the browser next to the offers.
 */
function useOfferInPolicies(draftId: string, offers: Offer[], onOpened: () => void): OfferStep {
  const nav = useNavigate();
  const qc = useQueryClient();
  const created = useRef<DraftView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const open = async () => {
    if (busy) return;
    setBusy(true); setErr(null);
    try {
      const keptKey = `${offerKey(draftId)}.policyDraft`;
      const kept = localStorage.getItem(keptKey);
      const reuse = created.current ?? (kept ? await api<DraftView>(`/drafts/${kept}`).catch(() => null) : null);
      const v = reuse ?? await createDraft({ kind: 'policies', title: `Offer ${offers.map((o) => o.model).join(', ')}` });
      created.current = v; localStorage.setItem(keptKey, v.draft.id);
      const policies: RawPolicy[] = v.draft.policies.map((p, i) => {
        const add = offers.filter((o) => o.policies.includes(v.draft.ids[i])).map((o) => o.model);
        const list = Array.isArray(p.cli?.availableModels) ? (p.cli!.availableModels as string[]) : null;
        if (!add.length || !list) return p;
        return { ...p, cli: { ...p.cli, availableModels: [...list, ...add.filter((m) => !list.includes(m))] } };
      });
      const focus = v.draft.ids.find((id) => offers.some((o) => o.policies.includes(id))) ?? null;
      const saved = await saveDraft(v.draft.id, v.draft.version, { policies, ids: v.draft.ids, focus });
      qc.setQueryData(['draft', v.draft.id], saved);
      await qc.invalidateQueries({ queryKey: ['drafts'] });
      localStorage.removeItem(keptKey);
      onOpened();
      nav(draftHref(v.draft.id));
    } catch (e) { setErr(`${draftErrorMessage(e)}${created.current ? ' The policy draft exists; Retry fills it in.' : ''}`); setBusy(false); }
  };
  return {
    text: <><b className="text-fg">{offers.map((o) => `${o.model} → ${o.policies.length} polic${o.policies.length === 1 ? 'y' : 'ies'}`).join(' · ')}.</b> The catalog has {offers.length === 1 ? 'it' : 'them'} now; offer {offers.length === 1 ? 'it' : 'them'} first so one build covers both changes.</>,
    label: 'Offer the new model in policies…', busy, err, run: () => { void open(); }, skip: onOpened,
  };
}

interface Row { key: string; model: RawModel; isNew: boolean }
let seq = 0;
const newKey = () => `row-${++seq}`;
type Save = 'saved' | 'pending' | 'saving' | 'error' | 'conflict' | 'held';
type Filter = 'all' | 'changed' | 'new' | 'errors';
export interface EditorPresence { mine: boolean | null; holder: Holder | null; refresh: () => void }

/** What today's AWS price list says about one (model, upstream) line, with Reset / Use AWS price. */
function RateCompare({ row, price, profile, onUse, disabled }: { row: RawPriceRow | null; price: PriceEntry | undefined; profile: string | null; onUse: (rates: RawPriceRow) => void; disabled: boolean }) {
  if (!profile) return <span className="text-xs text-fg-3">Not mapped</span>;
  if (!price || price.loading) return <span className="text-xs text-fg-3">{price?.error ? `Can't compare: ${price.error}` : 'Reading the AWS price list…'}</span>;
  if (price.error && !price.data) return <span className="text-xs text-fg-3">Can't compare: {price.error}</span>;
  const p = price.data;
  if (!p) return <span className="text-xs text-fg-3">Can't compare</span>;
  if (p.status === 'unsupported' || p.status === 'unreachable') return <span className="text-xs text-fg-3" title={p.message}>Can't compare: {p.message}</span>;
  const aws = p.rates;
  const complete = RATE_KEYS.every((k) => aws[k] !== undefined);
  if (p.status === 'not_listed' && !Object.keys(aws).length) return <span className="text-xs text-fg-3">Not in the AWS price list</span>;
  const use = (label: string) => complete && <button type="button" className="text-xs text-accent underline disabled:opacity-50" disabled={disabled} onClick={() => onUse({ ...(row ?? {}), ...(aws as Dict) } as RawPriceRow)}>{label}</button>;
  if (!row) return <span className="inline-flex items-center gap-1.5"><Badge sev="warn">No price row</Badge>{use('Use AWS price')}</span>;
  const diff = differingRates(row, aws);
  if (!diff.length) return <Badge sev="ok">matches AWS</Badge>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge sev="info">Custom</Badge>
      <span className="text-xs text-fg-3">AWS {diff.map((k) => `${RATE_SHORT[k]} ${fmtRate(aws[k])}`).join(' · ')}</span>
      {use('Reset')}
    </span>
  );
}

export function CatalogEditor({ v, config, onDone, presence }: { v: DraftView; config: ConfigResp; onDone: () => void; presence?: EditorPresence }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { search } = useLocation();
  const layout = useLayout();
  const { mode: editMode } = useEditMode();
  const phone = layout === 'phone', wide = layout === 'wide';
  const id = v.draft.id;
  const profiles = useApi<Profiles>('/models/profiles', undefined, { ranged: false, refetchInterval: false, staleTime: 600_000 });
  const initial: CatalogState = { models: v.draft.models, pricing: v.draft.pricing ?? [], autoInclude: v.draft.autoInclude ?? config.autoIncludeBuiltinModels };
  const baseModels = v.draft.baseModels;
  const basePricing = v.draft.basePricing ?? [];
  const [rows, setRows] = useState<Row[]>(() => initial.models.map((m) => ({ key: newKey(), model: m, isNew: !baseModels.some((b) => b.id === m.id) })));
  const [pricing, setPricing] = useState<RawPriceRow[]>(initial.pricing);
  const [autoInclude, setAutoInclude] = useState<boolean>(initial.autoInclude);
  const models = useMemo(() => rows.map((r) => r.model), [rows]);
  const saved = useRef<CatalogState>(initial);
  const latest = useRef<CatalogState>(initial);
  const version = useRef(v.draft.version);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inflight = useRef<Promise<boolean> | null>(null);
  const gone = useRef(false);
  const [save, setSave] = useState<Save>('saved');
  const [err, setErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ version: number | null; at: string | null } | null>(null);
  const [delta, setDelta] = useState<string[] | null>(null);
  const [resolving, setResolving] = useState(false);
  const [heldBy, setHeldBy] = useState<Holder | null>(null);
  const [review, setReview] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<PublishResult | null>(null);
  const [adding, setAdding] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [phoneOpen, setPhoneOpen] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  // New models removed this session, so their row can still Undo (base models come back from the published catalog).
  const [stash, setStash] = useState<Array<{ key: string; model: RawModel; rows: RawPriceRow[]; at: number }>>([]);
  const [offers, setOffers] = useState<Offer[]>(() => readOffers(id));
  // Price lines whose profile changed in this session: the row offers the new profile's AWS rates.
  const [changedProfiles, setChangedProfiles] = useState<Set<string>>(new Set());
  const allUpstreams = config.upstreams.map((u) => String((u as Dict).name ?? (u as Dict).provider ?? ''));
  const bedrockUpstreams = config.upstreams.filter((u) => (u as Dict).provider === 'bedrock').map((u) => String((u as Dict).name ?? (u as Dict).provider));
  const policies = v.draft.basePolicies;
  const lints = useMemo(() => lintModels(models, { upstreamNames: allUpstreams, policies, pricing, autoInclude }), [models, allUpstreams, policies, pricing, autoInclude]);
  useEffect(() => { localStorage.setItem(offerKey(id), JSON.stringify(offers)); }, [offers, id]);
  const current = (qc.getQueryData(['draft', id]) as DraftView | undefined) ?? v;
  const otherTab = presence?.mine === false;
  const readOnly = otherTab || save === 'held' || save === 'conflict' || publishing;

  // One combined AWS price lookup for every (profile, upstream) the catalog maps.
  const pairs = useMemo(() => models.flatMap((m) => Object.entries(m.upstream_model ?? {}).map(([upstream, profile]) => ({ profile, upstream }))), [models]);
  const prices = usePrices(pairs);
  const priceOf = (profile: string | null | undefined, upstream: string) => (profile ? prices.get(`${profile}|${upstream}`) : undefined);

  /* ───── autosave ───── */
  const flushRef = useRef<() => Promise<boolean>>(async () => true);
  const schedule = () => { if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => { timer.current = null; void flushRef.current(); }, AUTOSAVE_MS); };
  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (inflight.current) await inflight.current;
    const body = latest.current;
    if (same(body, saved.current)) { setSave((s) => (s === 'conflict' || s === 'held' ? s : 'saved')); return true; }
    setSave('saving');
    const p = (async () => {
      try {
        const r = await saveDraft(id, version.current, body);
        version.current = r.draft.version; saved.current = body; qc.setQueryData(['draft', id], r);
        setErr(null);
        if (same(latest.current, body)) setSave('saved'); else { setSave('pending'); schedule(); }
        return true;
      } catch (e) {
        const b = e instanceof ApiError ? (e.body as { error?: string; detail?: { current?: number; updatedAt?: string; holder?: Holder } } | null) : null;
        if (b?.error === 'version_conflict') { setConflict({ version: b.detail?.current ?? null, at: b.detail?.updatedAt ?? null }); setSave('conflict'); }
        else if (b?.error === 'held') { setHeldBy(b.detail?.holder ?? null); setSave('held'); }
        else setSave('error');
        setErr(draftErrorMessage(e));
        return false;
      }
    })();
    inflight.current = p;
    const ok = await p;
    inflight.current = null;
    return ok;
  }, [id, qc]); // eslint-disable-line react-hooks/exhaustive-deps
  flushRef.current = flush;
  // Leaving with an edit still waiting (or one that failed to save): save it; if that fails the page is gone, so say
  // so in a notification. Nothing unsaved is dropped silently.
  useEffect(() => () => {
    if (gone.current) return;
    const waiting = !!timer.current;
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (!waiting && same(latest.current, saved.current)) return;
    saveDraft(id, version.current, latest.current)
      .then((r) => { qc.setQueryData(['draft', id], r); })
      .catch((e) => { notify({ tone: 'bad', title: "Your last catalog edit wasn't saved", detail: draftErrorMessage(e) }); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const change = (next: { rows?: Row[]; pricing?: RawPriceRow[]; autoInclude?: boolean }) => {
    if (readOnly) return;
    const r = next.rows ?? rows, p = next.pricing ?? pricing, a = next.autoInclude ?? autoInclude;
    if (next.rows) setRows(next.rows);
    if (next.pricing) setPricing(next.pricing);
    if (next.autoInclude !== undefined) setAutoInclude(next.autoInclude);
    latest.current = { models: r.map((x) => x.model), pricing: p, autoInclude: a };
    setSave((s) => (s === 'saving' ? s : 'pending'));
    schedule();
  };
  const unsafe = save === 'pending' || save === 'saving' || save === 'error' || save === 'conflict' || publishing;
  useEffect(() => {
    if (!unsafe) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [unsafe]);
  /** Leaving while Saving, Not saved or Publishing asks first (11): the editor's own ‹ Models, any in-app link, Back. */
  const askLeave = async () => {
    if (!unsafe) return true;
    const body = publishing ? 'Publishing is still running. If you leave, it still finishes, but you won\'t see the result here.'
      : save === 'pending' || save === 'saving' ? 'Your last edit is still saving. If you leave now it may not be saved.'
      : 'Your last edit isn\'t saved. If you leave, the Admin Center tries once more and tells you if that fails.';
    return confirmAction({ title: 'Leave the catalog draft?', body, confirmLabel: 'Leave', cancelLabel: 'Stay' });
  };
  // Back is guarded only in the states that last (not saved, conflict, publishing); a 0.7 s save doesn't add history.
  useLeaveGuard(unsafe, askLeave, { back: save === 'error' || save === 'conflict' || publishing });
  const leave = async (to: string) => {
    if (!(await askLeave())) return;
    navigate(keepRange(to, search));
  };

  /** Put a newer server copy under my unsaved edit (409 "Load vN and re-apply", or after Take over). */
  const adoptMerged = (view: DraftView) => {
    const theirs: CatalogState = { models: view.draft.models, pricing: view.draft.pricing ?? [], autoInclude: view.draft.autoInclude ?? autoInclude };
    const merged = reapply(saved.current, latest.current, theirs);
    version.current = view.draft.version; saved.current = theirs; qc.setQueryData(['draft', id], view);
    const keys = new Map(rows.map((r) => [r.model.id, r]));
    setRows(merged.models.map((m) => ({ key: keys.get(m.id)?.key ?? newKey(), model: m, isNew: keys.get(m.id)?.isNew ?? !baseModels.some((b) => b.id === m.id) })));
    setPricing(merged.pricing); setAutoInclude(merged.autoInclude); latest.current = merged;
    setConflict(null); setHeldBy(null); setErr(null); setDelta(null);
    if (same(merged, theirs)) setSave('saved'); else { setSave('pending'); void flushRef.current(); }
  };
  const loadLatest = async (thenApply: boolean) => {
    setResolving(true);
    try {
      const view = await api<DraftView>(`/drafts/${id}`);
      if (thenApply) adoptMerged(view);
      else setDelta(catalogDelta(saved.current, { models: view.draft.models, pricing: view.draft.pricing ?? [], autoInclude: view.draft.autoInclude ?? autoInclude }));
    } catch (e) { setErr(draftErrorMessage(e)); }
    finally { setResolving(false); }
  };
  const takeOverEditing = () => {
    const who = heldBy?.email ?? presence?.holder?.email ?? 'The other admin';
    void confirmAction({
      title: 'Take over editing?', body: `${who}'s page turns read-only, and their next save is refused. What they already saved stays in the draft.`,
      confirmLabel: 'Take over', busyLabel: 'Taking over…',
      run: async () => { try { const r = await takeOver(id); adoptMerged(r); presence?.refresh(); } catch (e) { throw new Error(draftErrorMessage(e)); } },
    });
  };
  const discard = async () => {
    const ok = await discardWithConfirm(qc, { id, title: v.draft.title, changes: current.changes.length }, 'catalog draft');
    if (!ok) return;
    // Only now: a failed discard keeps the draft, the page and any pending save.
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    gone.current = true;
    localStorage.removeItem(offerKey(id));
    onDone();
  };
  const openReview = async () => {
    // Only pending edits are saved first; nothing pending, no new version.
    if (timer.current || !same(latest.current, saved.current)) { if (!(await flush())) return; }
    setReview(true);
  };

  /* ───── row edits ───── */
  const rowsOf = (mid: string, list = pricing) => list.filter((r) => r.model === mid);
  const set = (key: string, m: RawModel) => {
    const prev = rows.find((r) => r.key === key)!.model;
    // An id change (new models only) moves the model's price rows with it.
    const p = prev.id !== m.id ? pricing.map((r) => (r.model === prev.id ? { ...r, model: m.id } : r)) : pricing;
    change({ rows: rows.map((r) => (r.key === key ? { ...r, model: m } : r)), pricing: p });
  };
  const remap = (key: string, u: string, profile: string) => {
    const m = rows.find((r) => r.key === key)!.model; const um = { ...(m.upstream_model ?? {}) };
    if (profile) um[u] = profile.trim(); else delete um[u];
    set(key, { ...m, upstream_model: um });
    const k = priceKey({ upstream: u, model: m.id });
    if (pricing.some((r) => priceKey(r) === k)) setChangedProfiles((s) => new Set(s).add(k));
  };
  const putPrice = (row: RawPriceRow) => {
    const at = pricing.findIndex((r) => priceKey(r) === priceKey(row));
    change({ pricing: at >= 0 ? pricing.map((r, i) => (i === at ? row : r)) : [...pricing, row] });
  };
  const offeredBy = (mid: string) => policies.filter((p) => Array.isArray(p.cli?.availableModels) && (p.cli!.availableModels as string[]).includes(mid));
  const removeRow = (key: string, undoable = true) => {
    const r = rows.find((x) => x.key === key)!;
    change({ rows: rows.filter((x) => x.key !== key), pricing: pricing.filter((x) => x.model !== r.model.id) });
    if (r.isNew && undoable) setStash((s) => [...s, { key, model: r.model, rows: rowsOf(r.model.id), at: rows.indexOf(r) }]);
    setOffers((o) => o.filter((x) => x.model !== r.model.id));
    setPhoneOpen(null);
  };
  const undoRemove = (mid: string) => {
    const st = stash.find((s) => s.model.id === mid);
    const base = baseModels.find((b) => b.id === mid);
    const model = st?.model ?? base; if (!model) return;
    if (rows.some((r) => r.model.id === mid)) { notify({ tone: 'info', title: `Can't undo: another model now uses the id ${mid}`, detail: 'Change that model\'s id first, then Undo.' }); return; }
    const back = st?.rows ?? basePricing.filter((r) => r.model === mid);
    // Back where it was in the published order.
    const bi = base ? baseModels.indexOf(base) : -1;
    const after = rows.findIndex((r) => baseModels.findIndex((b) => b.id === r.model.id) > bi);
    const at = st ? Math.min(st.at, rows.length) : after >= 0 ? after : rows.length;
    const next = [...rows]; next.splice(at, 0, { key: st?.key ?? newKey(), model, isNew: !base });
    change({ rows: next, pricing: [...pricing.filter((r) => r.model !== mid), ...back] });
    setStash((s) => s.filter((x) => x.model.id !== mid));
  };
  const add = (r: AddResult) => {
    const key = newKey();
    change({ rows: [...rows, { key, model: r.model, isNew: true }], pricing: [...pricing.filter((x) => priceKey(x) !== priceKey(r.row)), r.row] });
    if (r.offer.length) setOffers((o) => [...o.filter((x) => x.model !== r.model.id), { model: r.model.id, policies: r.offer }]);
    setAdding(false);
    // 3c: the new row is open (marked New, with Undo) and in view; the notification says who'll be offered it.
    goTo(key);
    const n = r.offer.length;
    notify({ tone: 'ok', title: `${r.model.label ?? r.model.id} added to the draft`, detail: `Nothing is live until you publish.${n ? ` ${n} polic${n === 1 ? 'y' : 'ies'} will be offered it after publishing.` : ''}` });
  };

  /* ───── derived ───── */
  const baseOf = (mid: string) => baseModels.find((b) => b.id === mid);
  const isChanged = (r: Row) => !r.isNew && (!same(r.model, baseOf(r.model.id)) || !same(rowsOf(r.model.id), basePricing.filter((x) => x.model === r.model.id)));
  const rowLints = (r: Row, i: number): Lint[] => lints.filter((l) => l.key?.startsWith(`models.${i}.`) || (l.key?.startsWith('pricing.') && l.key.endsWith(`|${r.model.id}`)));
  const idError = (r: Row) => (!MODEL_ID_RE.test(r.model.id) ? 'Lowercase letters, digits, ".", "_" and "-", up to 64.' : rows.some((x) => x.key !== r.key && x.model.id === r.model.id) ? 'Another model already uses this id.' : null);
  const hasErrors = (r: Row, i: number) => !!idError(r) || rowLints(r, i).some((l) => l.severity === 'error');
  const removed = [
    ...baseModels.filter((b) => !models.some((m) => m.id === b.id)).map((b) => ({ id: b.id, label: b.label ?? b.id })),
    ...stash.filter((s) => !models.some((m) => m.id === s.model.id)).map((s) => ({ id: s.model.id, label: s.model.label ?? s.model.id })),
  ];
  const matchesQ = (r: Row) => !q || `${r.model.id} ${r.model.label ?? ''} ${Object.values(r.model.upstream_model ?? {}).join(' ')}`.toLowerCase().includes(q.toLowerCase());
  const inFilter = (r: Row, i: number) => filter === 'all' || (filter === 'changed' ? isChanged(r) : filter === 'new' ? r.isNew : hasErrors(r, i));
  const visible = rows.map((r, i) => ({ r, i })).filter(({ r, i }) => matchesQ(r) && inFilter(r, i));
  const errorLints = [
    ...rows.flatMap((r) => (idError(r) ? [{ key: r.key, message: idError(r)! }] : [])),
    ...lints.filter((l) => l.severity === 'error').map((l) => {
      const mi = /^models\.(\d+)\./.exec(l.key ?? '');
      const row = mi ? rows[Number(mi[1])] : l.key?.startsWith('pricing.') ? rows.find((r) => l.key!.endsWith(`|${r.model.id}`)) : undefined;
      return { key: row?.key ?? null, message: l.message };
    }),
  ];
  const goTo = (key: string | null) => {
    if (!key) return;
    setFilter('all'); setQ('');
    if (phone) { setPhoneOpen(key); return; }
    setExpanded((s) => new Set(s).add(key));
    requestAnimationFrame(() => { const el = document.getElementById(`model-${key}`); el?.scrollIntoView?.({ block: 'center' }); el?.querySelector<HTMLElement>('input:not([disabled])')?.focus(); });
  };
  const orphans = pricing.filter((r) => !models.some((m) => m.id === r.model && Object.keys(m.upstream_model ?? {}).includes(r.upstream)) && !removed.some((x) => x.id === r.model));

  /* ───── published / review ───── */
  // After a save that added models: offer them in policies before building, so one build covers both.
  const pendingOffers = published?.kind === 'catalog' ? offers.filter((o) => o.policies.length) : [];
  const offerHook = useOfferInPolicies(id, pendingOffers, () => { localStorage.removeItem(offerKey(id)); setOffers([]); });
  const offerStep = published && pendingOffers.length ? offerHook : null;
  const done = () => { localStorage.removeItem(offerKey(id)); gone.current = true; onDone(); qc.removeQueries({ queryKey: ['draft', id] }); };
  if (published) return <SavedFlow r={published} onDone={done} offer={offerStep} />;
  if (review) {
    return <Review v={current} onBusy={setPublishing} onBack={() => setReview(false)} onPublished={(r) => {
      setPublishing(false); setPublished(r);
      // Review refreshes config, policies, models and drafts; the spend meter's prices feed quotas too.
      void qc.invalidateQueries({ predicate: (x) => refreshes(['/quotas'])(x.queryKey) });
    }} />;
  }

  /* ───── status bar ───── */
  const nChanges = current.changes.length;
  const holder = heldBy ?? (otherTab ? presence?.holder ?? null : null);
  const firstError = errorLints[0];
  const busySaving = save === 'pending' || save === 'saving';
  const reviewBlock = readOnly ? 'Read-only' : busySaving ? 'Saving…' : save === 'error' ? 'Not saved yet: Retry now first' : errorLints.length ? 'Fix the errors first' : current.stale ? 'Update the draft to the latest first' : null;
  const discardBtn = <button type="button" className={FLOW_BTN} disabled={readOnly} onClick={() => { void discard(); }}>Discard draft</button>;
  const reviewBtn = <button type="button" className={FLOW_PRIMARY} disabled={!!reviewBlock} title={reviewBlock ?? undefined} onClick={() => { void openReview(); }}>{phone ? 'Review' : 'Review & publish'}<ArrowRight size={14} aria-hidden /></button>;
  let bar: { tone: 'plain' | 'bad' | 'warn' | 'info'; text: ReactNode; actions: ReactNode };
  if (holder || save === 'held') bar = { tone: 'info', text: <><span className="font-semibold text-fg">Read-only.</span> {holder?.email ?? 'Another admin'} is editing this draft{holder ? ` (active ${ago(holder.at)})` : ''}.</>, actions: <button type="button" className={FLOW_PRIMARY} onClick={takeOverEditing}>Take over editing…</button> };
  else if (save === 'conflict') bar = { tone: 'warn', text: <><span className="font-semibold text-fg">This draft changed in another tab or by another admin</span> ({conflict?.version != null ? `v${conflict.version}` : 'newer version'}{conflict?.at ? `, ${hhmm(conflict.at)}` : ''}). Your last edit wasn't saved.</>,
    actions: <><button type="button" className={FLOW_BTN} disabled={resolving} onClick={() => { void loadLatest(false); }}>Show what changed</button><button type="button" className={FLOW_PRIMARY} disabled={resolving} onClick={() => { void loadLatest(true); }}>{resolving ? 'Loading…' : `Load ${conflict?.version != null ? `v${conflict.version}` : 'the latest'} and re-apply my edit`}</button></> };
  else if (save === 'error') bar = { tone: 'bad', text: <><span className="font-semibold text-fg">Not saved.</span> <span className="font-mono text-xs">{err}</span> · your edits are kept on this page</>, actions: <><button type="button" className={FLOW_BTN} onClick={() => { void flush(); }}>Retry now</button>{!phone && discardBtn}{reviewBtn}</> };
  else if (busySaving) bar = { tone: 'plain', text: <span className="font-semibold text-fg">Saving…</span>, actions: <>{!phone && discardBtn}{reviewBtn}</> };
  else if (firstError) bar = { tone: 'plain', text: <><span className="font-semibold text-fg">Saved · v{version.current}</span> · <span className="text-bad">{errorLints.length} error{errorLints.length === 1 ? '' : 's'}: {firstError.message}</span> {firstError.key && <button type="button" className="text-accent" onClick={() => goTo(firstError.key)}>Go to it</button>}</>, actions: <>{!phone && discardBtn}{reviewBtn}</> };
  else bar = { tone: 'plain', text: <><span className="font-semibold text-fg">Saved · v{version.current}</span> <span className="text-fg-3">· {nChanges} change{nChanges === 1 ? '' : 's'}{wide ? ' from the running catalog' : ''}{phone ? '' : ' · saves as you type'}</span>{current.stale && <span className="text-fg-2"> · Review &amp; publish stays off until the draft is updated (below).</span>}</>, actions: <>{!phone && discardBtn}{reviewBtn}</> };
  const steps: FlowStep[] = [
    { label: 'Edit', state: 'current', sub: holder || save === 'held' ? 'read-only' : errorLints.length ? <span className="text-bad">{errorLints.length} error{errorLints.length === 1 ? '' : 's'}</span> : `${nChanges} change${nChanges === 1 ? '' : 's'} · v${version.current}` },
    { label: 'Gateway check', state: 'todo', sub: 'next' },
    { label: editMode === 'local' ? 'Publish locally' : 'Save version', state: 'todo', sub: '—' },
    { label: 'Build image', state: 'todo', sub: editMode === 'local' ? 'from your shell' : '—' },
    { label: 'Deploy', state: 'todo', sub: editMode === 'local' ? 'from your shell' : '—' },
  ];
  // The flow bar (pinned on top; at the bottom on phones): tracker + this state's message + the next step.
  const statusBar = (
    <>
      <FlowBar steps={steps} status message={bar.text} tone={bar.tone === 'info' ? 'plain' : bar.tone}
        className={phone ? 'fixed inset-x-0 bottom-0 z-30 !rounded-none !border-x-0 !border-b-0' : 'sticky top-0 z-20 !shadow-card'}
        actions={<>{bar.actions}{phone && <Menu icon label="Draft actions" items={[{ id: 'discard', label: 'Discard draft', danger: true, disabled: readOnly ? 'Read-only' : false, onSelect: () => { void discard(); } }]} />}</>} />
      {delta && (
        <div className="rounded-card border border-line bg-panel px-4 py-2.5 text-xs text-fg-2">
          {delta.length ? <ul className="list-disc pl-5">{delta.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p>Nothing in the catalog differs from what you last saved.</p>}
        </div>
      )}
    </>
  );
  /* ───── a model's fields (expanded row, or the full-screen row on phones) ───── */
  const fields = (r: Row, i: number) => {
    const m = r.model; const ie = r.isNew ? idError(r) : null;
    const errs = rowLints(r, i);
    return (
      <div className={cn('grid gap-3', wide && 'lg:grid-cols-2')}>
        <div className="min-w-0 space-y-2">
          <label className="block text-xs text-fg-3">Label
            <input value={m.label ?? ''} disabled={readOnly} onChange={(e) => set(r.key, { ...m, label: e.target.value || undefined })} placeholder={m.id} className={cn(FIELD, 'mt-0.5 block w-full')} />
          </label>
          {r.isNew ? (
            <label className="block text-xs text-fg-3">Gateway id · what clients and policies use
              <input value={m.id} disabled={readOnly} onChange={(e) => set(r.key, { ...m, id: e.target.value.trim() })} className={cn(FIELD, 'mt-0.5 block w-full font-mono', ie && 'border-bad')} />
            </label>
          ) : (
            // Policies refer to it, so it can't change: plain text, not a greyed-out field.
            <div className="text-xs text-fg-3">Gateway id · policies refer to it, so it stays fixed
              <span className="mt-0.5 block break-all font-mono text-sm text-fg">{m.id}</span>
            </div>
          )}
          {ie && <p role="alert" className="text-xs text-bad">{ie}</p>}
        </div>
        <div className="min-w-0 space-y-2">
          {allUpstreams.map((u) => {
            const profile = m.upstream_model?.[u] ?? '';
            const prof = profiles.data?.profiles.find((p) => p.id === profile);
            const row = pricing.find((x) => priceKey(x) === priceKey({ upstream: u, model: m.id })) ?? null;
            const price = priceOf(profile, u);
            const aws = awsRatesOf(price?.data);
            const prompt = changedProfiles.has(priceKey({ upstream: u, model: m.id })) && row && aws && differingRates(row, aws).length > 0 && price?.data && 'source' in price.data;
            return (
              <div key={u} className="space-y-1.5">
                <label className="block text-xs text-fg-3">Upstream model on <span className="font-mono">{u}</span>
                  <input list="bedrock-profiles" value={profile} disabled={readOnly} onChange={(e) => remap(r.key, u, e.target.value)} placeholder="us.anthropic.…" className={cn(FIELD, 'mt-0.5 block w-full font-mono')} />
                </label>
                {profile && <p className={cn('text-xs', prof ? 'text-fg-3' : profiles.data ? 'text-bad' : 'text-fg-3')}>{prof ? `${prof.status} · ${prof.regions.join(' · ')}` : profiles.data ? 'Not among this account\'s Bedrock inference profiles' : profiles.error ? 'Profile status unknown: Bedrock profiles couldn\'t be listed' : 'Checking the profile…'}</p>}
                {profile && (
                  <div>
                    <span className="block text-xs text-fg-3">Spend meter $ / Mtok</span>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                      {RATE_KEYS.map((k) => <span key={k} className="inline-flex items-center gap-1"><span className="text-xs text-fg-3" aria-hidden>{RATE_SHORT[k]}</span><RateInput label={`${m.id} on ${u} ${RATE_LABEL[k]}`} disabled={readOnly} value={row?.[k] as number | undefined}
                        invalid={errs.some((l) => l.severity === 'error' && l.key === `pricing.${u}|${m.id}` && l.message.includes(k))}
                        onChange={(n) => putPrice({ ...(row ?? { upstream: u, model: m.id }), [k]: n })} /></span>)}
                      <RateCompare row={row} price={price} profile={profile} disabled={readOnly} onUse={(rates) => { putPrice({ ...rates, upstream: u, model: m.id }); setChangedProfiles((s) => { const n = new Set(s); n.delete(priceKey({ upstream: u, model: m.id })); return n; }); }} />
                    </div>
                    {prompt && (
                      <div role="status" className="mt-1.5 rounded-ctl border border-line border-l-[3px] border-l-warn px-2.5 py-1.5 text-xs text-fg-2">
                        The profile changed; this row still has the previous rates. Use the {SCOPE_LABEL[(price!.data as { source: { scope: 'geo' | 'global' | 'region' } }).source.scope].toLowerCase()} AWS rates?
                        <span className="mt-1 flex gap-1.5">
                          <button type="button" className={BTN} disabled={readOnly} onClick={() => { putPrice({ ...row!, ...(aws as Dict) } as RawPriceRow); setChangedProfiles((s) => { const n = new Set(s); n.delete(priceKey({ upstream: u, model: m.id })); return n; }); }}>Update</button>
                          <button type="button" className={BTN} onClick={() => setChangedProfiles((s) => { const n = new Set(s); n.delete(priceKey({ upstream: u, model: m.id })); return n; })}>Keep rates</button>
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {errs.map((l, k) => <p key={k} role={l.severity === 'error' ? 'alert' : undefined} className={cn('text-xs', l.severity === 'error' ? 'text-bad' : 'text-warn')}>{l.message}</p>)}
        </div>
      </div>
    );
  };

  const priceText = (m: RawModel) => {
    const u = Object.keys(m.upstream_model ?? {})[0];
    const row = u ? pricing.find((x) => priceKey(x) === priceKey({ upstream: u, model: m.id })) : undefined;
    return row && (row.input !== undefined || row.output !== undefined) ? `$${fmtRate(row.input as number | undefined)} / $${fmtRate(row.output as number | undefined)}` : 'no price';
  };
  const removeReason = (m: RawModel) => { const by = offeredBy(m.id); return by.length ? `Offered by ${by.map(policyLabel).join(', ')}. Remove it from ${by.length === 1 ? 'that policy' : 'those policies'} first.` : false; };
  const badges = (r: Row, i: number) => (
    <>
      {r.isNew ? <><Badge sev="info">New</Badge>{!readOnly && <button type="button" className="text-xs text-accent" onClick={(e) => { e.stopPropagation(); removeRow(r.key, false); }}>Undo</button>}</> : isChanged(r) ? <Badge sev="info">changed</Badge> : null}
      {hasErrors(r, i) && <Badge sev="bad">error</Badge>}
      {offers.find((o) => o.model === r.model.id) && <Badge sev="off">to offer in {offers.find((o) => o.model === r.model.id)!.policies.map((k) => policyLabel(policies.find((p) => matchKey(p) === k) ?? { match: {} })).join(', ')} after publish</Badge>}
    </>
  );

  const filterOpts: Array<{ id: Filter; label: string; count: number }> = [
    { id: 'all', label: 'All', count: rows.length },
    { id: 'changed', label: 'Changed', count: rows.filter(isChanged).length },
    { id: 'new', label: 'New', count: rows.filter((r) => r.isNew).length },
    { id: 'errors', label: 'With errors', count: rows.filter((r, i) => hasErrors(r, i)).length },
  ];
  const phoneRow = phoneOpen ? rows.findIndex((r) => r.key === phoneOpen) : -1;

  return (
    <div className={cn('space-y-4', phone && 'pb-20')}>
      <button type="button" className="text-sm text-accent hover:underline" onClick={() => { void leave('/spend/models'); }}><ChevronLeft size={13} className="inline" aria-hidden /> Models</button>
      {statusBar}
      {current.stale && (
        <StaleBanner id={id} title="The running catalog changed since this draft started." detail="Review & publish stays off until the draft is updated." actionLabel="Update draft to the latest"
          disabled={readOnly || save !== 'saved'} disabledReason="Wait until your edits are saved" onRebased={(nv) => { qc.setQueryData(['draft', id], nv); }} />
      )}

      <Panel title={<span>Models <span className="text-sm font-normal text-fg-3">{rows.length}</span></span>} pad={false}
        right={<span className="flex flex-wrap items-center gap-2">
          <input type="search" aria-label="Search models" value={q} onChange={(e) => setQ(e.target.value)} placeholder={phone ? `Search ${rows.length} models` : 'Search models…'} className={cn(FIELD, 'h-8 w-48')} />
          {!phone && <Seg<'listed' | 'builtins'> ariaLabel="Built-in models" value={autoInclude ? 'builtins' : 'listed'} onChange={(x) => change({ autoInclude: x === 'builtins' })} options={[{ id: 'listed', label: 'Listed models only' }, { id: 'builtins', label: 'Also gateway built-ins' }]} />}
        </span>}>
        <div className="px-4 pb-2"><Pills<Filter> ariaLabel="Filter models" value={filter} onChange={setFilter} options={filterOpts} /></div>
        <ul className="divide-y divide-line/60 border-t border-line" aria-label="Catalog models">
          {visible.map(({ r, i }) => {
            const m = r.model; const open = expanded.has(r.key); const profile = Object.values(m.upstream_model ?? {})[0] ?? '';
            const offered = offeredBy(m.id).length;
            const name = m.label ?? m.id;
            const toggle = () => (phone ? setPhoneOpen(r.key) : setExpanded((s) => { const n = new Set(s); if (n.has(r.key)) n.delete(r.key); else n.add(r.key); return n; }));
            return (
              <li key={r.key} id={`model-${r.key}`} className={cn(open && 'bg-panel-2/30')}>
                <div className={cn('grid items-center gap-3 px-4 py-2.5', wide ? 'grid-cols-[20px_minmax(0,1.2fr)_minmax(0,1.3fr)_auto_auto_28px]' : phone ? 'grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-[20px_minmax(0,1fr)_auto_28px]')}>
                  {!phone && <button type="button" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} ${name}`} onClick={toggle} className="text-fg-3 hover:text-fg">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>}
                  <div className="min-w-0">
                    <button type="button" onClick={toggle} aria-label={phone ? `Show ${name}` : undefined} className="flex min-w-0 items-center gap-1.5 text-left">
                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: modelColor(m.id) }} aria-hidden />
                      <span className="truncate font-medium text-fg">{m.label || m.id || 'New model'}</span>
                      {phone && <ChevronRight size={13} className="text-fg-3" aria-hidden />}
                    </button>
                    <div className="flex flex-wrap items-center gap-1.5 pl-3.5"><span className="truncate font-mono text-xs text-fg-3" title={profile}>{m.id}{!wide && profile && !phone ? ` · ${profile}` : ''}</span>{badges(r, i)}</div>
                  </div>
                  {wide && <span className="truncate font-mono text-xs text-fg-2" title={profile}>{profile || <span className="text-fg-3">not mapped</span>}</span>}
                  {wide && <span className="whitespace-nowrap text-xs text-fg-3">{offered ? `offered by ${offered} polic${offered === 1 ? 'y' : 'ies'}` : 'offered nowhere'}</span>}
                  <span className="whitespace-nowrap text-right text-sm tabular-nums">{priceText(m)}{phone && <span className="text-xs text-fg-3"> · {offered} polic{offered === 1 ? 'y' : 'ies'}</span>}</span>
                  {!phone && <Menu icon label={`Actions for ${name}`} items={[{ id: 'remove', label: 'Remove from the catalog', danger: true, disabled: readOnly ? 'Read-only' : removeReason(m), hint: 'Undo stays on the row until you publish', onSelect: () => removeRow(r.key) }]} />}
                </div>
                {open && !phone && <div className="px-4 pb-4 pl-11">{fields(r, i)}</div>}
              </li>
            );
          })}
          {removed.filter((x) => !q || `${x.id} ${x.label}`.toLowerCase().includes(q.toLowerCase())).filter(() => filter === 'all' || filter === 'changed').map((x) => (
            <li key={`removed-${x.id}`} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
              <span className="min-w-0 text-fg-3"><span className="line-through">{x.label}</span> <span className="font-mono text-xs">{x.id}</span></span>
              <span className="flex items-center gap-2"><span className="text-fg-2">Removed</span>{!readOnly && <button type="button" className="inline-flex items-center gap-1 text-accent" onClick={() => undoRemove(x.id)}><Undo2 size={12} aria-hidden /> Undo</button>}</span>
            </li>
          ))}
          {!visible.length && (
            <li className="px-4 py-3 text-sm text-fg-3">No models {filter !== 'all' ? `are "${filterOpts.find((o) => o.id === filter)!.label.toLowerCase()}"` : 'match'}{q ? ` for "${q}"` : ''}. <button type="button" className="text-accent" onClick={() => { setQ(''); setFilter('all'); }}>Show all {rows.length}</button></li>
          )}
        </ul>
        <datalist id="bedrock-profiles">{(profiles.data?.profiles ?? []).map((p) => <option key={p.id} value={p.id} />)}</datalist>
        {orphans.length > 0 && (
          <div className="border-t border-line px-4 py-3 text-sm">
            <p className="text-xs text-fg-3">Price rows for models the catalog doesn't map:</p>
            <ul className="mt-1 space-y-1">{orphans.map((r) => <li key={priceKey(r)} className="flex items-center gap-2"><span className="font-mono text-xs">{r.model} on {r.upstream}</span><button type="button" className={BTN} disabled={readOnly} onClick={() => change({ pricing: pricing.filter((x) => priceKey(x) !== priceKey(r)) })} aria-label={`Remove the price row for ${r.model}`}><X size={12} aria-hidden /> Remove row</button></li>)}</ul>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 text-sm">
          <button type="button" className={PRIMARY} disabled={!bedrockUpstreams.length || readOnly} title={!bedrockUpstreams.length ? 'Adding from Bedrock needs a Bedrock upstream' : readOnly ? 'Read-only' : undefined} onClick={() => setAdding(true)}><Plus size={13} aria-hidden /> Add model</button>
          {!phone && <span className="text-xs text-fg-3">{autoInclude ? 'The gateway also serves its built-in models, priced at its built-in rates.' : 'Only these models are served; the gateway\'s built-in catalog is off.'} Removing a model removes its price row too.</span>}
          {phone && <Seg<'listed' | 'builtins'> ariaLabel="Built-in models" value={autoInclude ? 'builtins' : 'listed'} onChange={(x) => change({ autoInclude: x === 'builtins' })} options={[{ id: 'listed', label: 'Listed only' }, { id: 'builtins', label: 'Also built-ins' }]} />}
        </div>
        {lints.filter((l) => l.key === 'models').map((l, k) => <p key={k} role="alert" className="px-4 pb-3 text-xs text-bad">{l.message}</p>)}
      </Panel>

      {phone && phoneRow >= 0 && (
        <Sheet open onClose={() => setPhoneOpen(null)} title={rows[phoneRow].model.label ?? rows[phoneRow].model.id} backLabel="All models"
          footer={<div className="flex items-center justify-between gap-2">
            <button type="button" className={BTN} disabled={readOnly || !!removeReason(rows[phoneRow].model)} title={removeReason(rows[phoneRow].model) || undefined} onClick={() => removeRow(rows[phoneRow].key)}>Remove…</button>
            <span className="text-xs text-fg-3" aria-live="polite">{busySaving ? 'Saving…' : save === 'error' ? 'Not saved' : `Saved · v${version.current}`}</span>
          </div>}>
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">{badges(rows[phoneRow], phoneRow)}</div>
            {removeReason(rows[phoneRow].model) && <p className="text-xs text-fg-3">{removeReason(rows[phoneRow].model)}</p>}
            {fields(rows[phoneRow], phoneRow)}
          </div>
        </Sheet>
      )}
      {adding && <AddModelSheet models={models} upstreams={bedrockUpstreams} policies={policies} onAdd={add} onClose={() => setAdding(false)} />}
    </div>
  );
}
