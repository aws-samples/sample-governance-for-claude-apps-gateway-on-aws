// Models: four facts, one catalog table with the meter's input · output rates
// folded in, then routing and "who gets which model". A row opens the model side panel (Bedrock checks, all four
// rates vs AWS, policies, traffic, test call); the model page keeps usage over time.
// Widths: ≥1024 all five columns (profile under the name) · 768–1023 Model | Bedrock | Requests › · <768 row cards,
// header actions in ⋯, Routing / Who as collapsed sections. Wide screens keep the page in one viewport (Fill / Scroll).
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { ColumnDef } from '@tanstack/react-table';
import { Boxes, ChevronDown, ChevronRight, Pencil, Route, Server, Star, Users, Waypoints } from 'lucide-react';
import { createDraft, useDrafts, useEditMode, type DraftSummary } from '@/lib/drafts';
import { PRIMARY, BTN, draftHref, useStartDraft } from '@/components/policy/edit/DraftsPanel';
import { useApi, useModelRouting } from '@/lib/api';
import { readiness, useLayout, useModelCatalog, type CatalogModel, type Traffic } from '@/lib/models';
import { Panel, Badge, Kpi, PropagationBadge, Rows, Empty, Mono, Sheet, Skeleton, Unavailable, KV, Pills, cn } from '@/components/ui';
import { Page } from '@/components/page';
import { DataTable } from '@/components/DataTable';
import { Fill } from '@/components/layout';
import { Menu, type MenuEntry } from '@/components/Menu';
import { errorText } from '@/components/feedback';
import { ModelRates } from '@/components/models/Pricing';
import { TestCall } from '@/components/models/TestCall';
import { policyTitle } from '@/components/policy/summary';
import { modelColor } from '@/lib/colors';
import { keepRange } from '@/shell/nav';
import { useRange, type Range } from '@/lib/range';
import { ago, fmtInt } from '@/lib/format';
import { fmtRate } from '@/lib/catalog';
import type { Policy } from '@shared/types';
import type { RawPriceRow } from '@shared/policyEdit';

export { readiness } from '@/lib/models';

const PROPAGATION = 'Enforced by the gateway on every request; changes require a gateway redeploy. Propagation: Live = admin API, immediate · Redeploy = baked into the gateway image · Redeploy (CDK) = gateway stack · MDM = device-resident.';
const Dot = ({ id, size = 8 }: { id: string; size?: number }) => <span className="rounded-full shrink-0 inline-block" style={{ background: modelColor(id), width: size, height: size }} aria-hidden />;
const dash = <span className="text-xs text-fg-3">—</span>;
const PROVIDER: Record<string, string> = { bedrock: 'Bedrock', anthropicAws: 'Claude Platform on AWS', vertex: 'Vertex AI', foundry: 'Foundry', firstParty: 'Anthropic API' };
const providerName = (u: Record<string, unknown>) => PROVIDER[String(u.provider)] ?? String(u.name ?? u.provider);
const linkBtn = 'text-xs text-accent hover:underline';
/** The next longer range, offered when a range has no traffic. */
const LONGER: Partial<Record<Range, Range>> = { '1h': '24h', '6h': '24h', '24h': '7d', '7d': '30d' };
const rangeText = (r: Range) => r.replace(/(\d+)([hd])/, '$1 $2');
/** At this many models the catalog gets search, filters, paging and sorting by requests. */
const SCALE = 8;
const PAGE = 25;
/** "Who gets which model" lists this many policies, then "All N policies". */
const TOP_POLICIES = 5;

type Filter = 'all' | 'notCallable' | 'nowhere' | 'idle';
type Price = { input?: number; output?: number };

/** Models × upstreams (failover order) with the provider model id in each cell. */
function RoutingMatrix() {
  const r = useModelRouting();
  if (r.error) return <Empty title="Routing unavailable" detail={errorText(r.error)} action={<button type="button" className="text-accent" onClick={() => r.refetch()}>Retry</button>} />;
  if (!r.data) return <Rows n={4} />;
  if (r.data.rows.length === 0) return <Empty title="No models configured" />;
  return (
    <div className="overflow-x-auto rounded-ctl border border-line">
      <table className="tbl min-w-[560px]">
        <thead><tr><th scope="col">Gateway id</th>{r.data.upstreams.map((u, i) => <th key={u.id} scope="col">#{i + 1} {u.id}{u.region ? ` · ${u.region}` : ''}</th>)}</tr></thead>
        <tbody>
          {r.data.rows.map((row) => (
            <tr key={row.model}>
              <td><span className="inline-flex items-center gap-2 font-mono text-xs"><Dot id={row.model} />{row.model}</span></td>
              {r.data!.upstreams.map((u) => <td key={u.id}>{row.cells[u.id] ? <Mono copy>{row.cells[u.id] as string}</Mono> : <span className="text-fg-3">—</span>}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Edit catalog. Disabled until the catalog and the drafts list have loaded (so a second click can't start
 * a duplicate); busy while the draft opens; "Continue catalog draft" for yours, "View catalog draft" when another
 * admin holds it (opens read-only with Take over). Viewers see it disabled with "Admins only".
 */
function useCatalogAction(catalogReady: boolean) {
  const { search } = useLocation();
  const navigate = useNavigate();
  const { editable, mode } = useEditMode();
  const drafts = useDrafts('catalog', editable);
  const start = useStartDraft();
  const draft: DraftSummary | undefined = drafts.data?.drafts[0];
  const viewer = !!mode && !editable;
  const waiting = editable && (!catalogReady || drafts.isLoading);
  const label = start.busy ? 'Opening draft…' : draft ? (draft.held ? 'View catalog draft' : 'Continue catalog draft') : 'Edit catalog';
  const reason = viewer ? 'Admins only' : !catalogReady ? 'Waiting for the catalog to load' : drafts.isLoading ? 'Checking for an open catalog draft…' : start.busy ? 'Opening draft…' : null;
  const title = reason ?? (draft ? (draft.held ? `${draft.held.email} is editing it; opens read-only with Take over` : `Saved ${ago(draft.updatedAt)}`) : undefined);
  const go = () => {
    if (reason) return;
    if (draft) navigate(keepRange(draftHref(draft.id), search));
    else void start.run('catalog', () => createDraft({ kind: 'catalog', title: 'Model catalog changes' }));
  };
  return { show: !!mode, viewer, waiting, busy: !!start.busy, label, reason, title, go, err: start.err, primary: !draft || !draft.held };
}

function EditCatalogButton({ a }: { a: ReturnType<typeof useCatalogAction> }) {
  if (!a.show) return null;
  return (
    <span className="inline-flex items-center gap-2">
      {a.err && <span role="alert" className="text-xs text-bad">{a.err}</span>}
      <button type="button" className={a.primary ? PRIMARY : BTN} disabled={!!a.reason} aria-busy={a.busy || undefined} title={a.title} onClick={a.go}>
        {a.label === 'View catalog draft' ? null : <Pencil size={13} aria-hidden />} {a.label}
      </button>
      {a.viewer && <span className="text-xs text-fg-3">Admins only</span>}
    </span>
  );
}

/** A secondary card that collapses into a section with its count on phones. */
function Section({ phone, title, count, icon, right, source, note, children }: { phone: boolean; title: string; count: ReactNode; icon: typeof Route; right?: ReactNode; source?: string; note?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!phone) return <Panel icon={icon} title={title} source={source} note={note} right={right}>{children}</Panel>;
  return (
    <section className="panel">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left">
        <span className="font-semibold text-fg">{title}</span>
        <span className="flex items-center gap-2 text-sm text-fg-3">{count}{open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}</span>
      </button>
      {open && <div className="px-4 pb-4">{children}</div>}
    </section>
  );
}

export function Models() {
  const { search } = useLocation();
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const { range, setRange } = useRange();
  const layout = useLayout();
  const phone = layout === 'phone', wide = layout === 'wide';
  const cat = useModelCatalog();
  const t = useApi<Traffic>('/monitoring/traffic');
  const action = useCatalogAction(!!cat.models);
  const [allPolicies, setAllPolicies] = useState(false);
  const [matrix, setMatrix] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const models = cat.models;
  const d = cat.resp;
  const policies: Policy[] = cat.config?.policies ?? [];
  const byModel = useMemo(() => new Map((t.data?.byModel ?? []).map((x) => [x.model, x])), [t.data]);
  const totalReq = useMemo(() => (t.data?.byModel ?? []).reduce((a, x) => a + x.n, 0), [t.data]);
  const totalErr = useMemo(() => (t.data?.byModel ?? []).reduce((a, x) => a + x.errors, 0), [t.data]);
  const pricing: RawPriceRow[] = d?.pricing ?? (cat.config?.pricing as { overrides?: RawPriceRow[] } | null)?.overrides ?? [];
  const firstUpstream = (x: CatalogModel) => Object.keys(x.upstreamModel)[0];
  const priceOf = (x: CatalogModel): Price | undefined => pricing.find((r) => r.model === x.id && r.upstream === firstUpstream(x)) ?? pricing.find((r) => r.model === x.id);
  const priceText = (x: CatalogModel) => { const p = priceOf(x); return p && (p.input !== undefined || p.output !== undefined) ? `$${fmtRate(p.input)} / $${fmtRate(p.output)}` : null; };
  const policyName = (i: number) => (policies[i] ? policyTitle(policies[i]) : `#${i}`);
  // Short names in the table: "Everyone (base)" reads as "Everyone"; the panel and the card use the full title.
  const shortName = (i: number) => (policies[i]?.isCatchAll ? 'Everyone' : policyName(i));
  const retention = d?.accountRetention ?? null;
  const ready = (x: CatalogModel) => readiness(x, retention);
  const label = (x: CatalogModel) => x.label ?? x.id;

  // Search and filters live in the URL (?q=, ?show=), so Back and a shared link keep them.
  const q = sp.get('q') ?? '';
  const filter = (['all', 'notCallable', 'nowhere', 'idle'].includes(sp.get('show') ?? '') ? sp.get('show') : 'all') as Filter;
  const setParam = (k: string, v: string | null) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); setShown(PAGE); };
  const matches: Record<Filter, (x: CatalogModel) => boolean> = {
    all: () => true,
    notCallable: (x) => ready(x).ok === false,
    nowhere: (x) => x.exposedByPolicies.length === 0,
    idle: (x) => !!t.data && (byModel.get(x.id)?.n ?? 0) === 0,
  };
  const searched = useMemo(() => (models ?? []).filter((x) => !q || `${x.id} ${x.label ?? ''} ${Object.values(x.upstreamModel).join(' ')}`.toLowerCase().includes(q.toLowerCase())), [models, q]);
  const rows = searched.filter(matches[filter]);
  const atScale = (models?.length ?? 0) > SCALE;
  const tools = atScale || !!q || filter !== 'all';

  const selId = sp.get('model');
  const sel = models?.find((x) => x.id === selId) ?? null;
  // Opening pushes ?model= (so Back closes the panel); closing a panel this page opened goes back, a linked one is replaced.
  const pushed = useRef(false);
  const open = (x: CatalogModel) => { const n = new URLSearchParams(sp); n.set('model', x.id); setSp(n, { replace: !!selId }); pushed.current = pushed.current || !selId; };
  const close = () => {
    if (pushed.current) { pushed.current = false; navigate(-1); return; }
    const n = new URLSearchParams(sp); n.delete('model'); setSp(n, { replace: true });
  };

  const offeredIn = (x: CatalogModel) => {
    if (!x.exposedByPolicies.length) return <Badge sev="off">nowhere</Badge>;
    const names = x.exposedByPolicies.map(shortName);
    return <span className="text-sm text-fg-2" title={names.join(' · ')}>{names.slice(0, 2).join(' · ')}{names.length > 2 && <span className="text-fg-3"> +{names.length - 2}</span>}</span>;
  };
  const bedrockCell = (x: CatalogModel) => {
    const r = ready(x);
    return <div className="whitespace-nowrap"><span className={r.ok === false ? 'text-bad' : r.ok == null ? 'text-fg-3' : 'text-fg'}>{r.text}</span>{r.note && <div className="text-xs text-fg-3 max-w-[260px] truncate" title={r.note}>{r.note}</div>}</div>;
  };
  const requestsCell = (x: CatalogModel, bar = 'w-16') => {
    if (!t.data) return <span className="block text-right">{t.error ? dash : <Skeleton h={14} w={40} />}</span>;
    const g = byModel.get(x.id); const n = g?.n ?? 0; const share = totalReq ? n / totalReq : 0;
    return (
      <span className="flex items-center justify-end gap-2 whitespace-nowrap tabular-nums" title={`${fmtInt(n)} of ${fmtInt(totalReq)} requests`}>
        <span>{fmtInt(n)}{g?.errors ? <span className="text-bad text-sm"> · {g.errors} err</span> : null}</span>
        {n > 0 && <>
          <span className={cn('h-1.5 rounded-full bg-panel-2 overflow-hidden', bar)} role="img" aria-label={`${Math.round(share * 100)}% of requests`}><span className="block h-full rounded-full" style={{ width: `${Math.max(2, share * 100)}%`, background: modelColor(x.id) }} /></span>
          <span className="w-9 text-right text-xs text-fg-3">{Math.round(share * 100)}%</span>
        </>}
      </span>
    );
  };
  const nameCell = (x: CatalogModel, withProfile: boolean) => {
    const profile = Object.values(x.upstreamModel)[0];
    return (
      <div className="min-w-0">
        <button type="button" onClick={() => open(x)} className="inline-flex items-center gap-1.5 font-medium text-fg hover:text-accent whitespace-nowrap text-left">
          <Dot id={x.id} />{label(x)}
          {x.isDefaultFor.length > 0 && <span title="Default (first) model for a policy"><Star size={11} className="text-accent" fill="currentColor" aria-label="default" /></span>}
        </button>
        <div className="pl-3.5 font-mono text-xs text-fg-3 truncate max-w-[min(440px,32vw)]" title={withProfile && profile ? `${x.id} · ${profile}` : x.id}>{x.id}{withProfile && profile ? ` · ${profile}` : ''}</div>
      </div>
    );
  };

  const cols = useMemo<ColumnDef<CatalogModel, unknown>[]>(() => {
    const model: ColumnDef<CatalogModel, unknown> = { id: 'model', header: wide ? 'Model · profile' : 'Model', accessorFn: (x) => x.label ?? x.id, cell: ({ row: { original: x } }) => nameCell(x, wide) };
    const bedrock: ColumnDef<CatalogModel, unknown> = { id: 'bedrock', header: 'Bedrock', accessorFn: (x) => ready(x).text, cell: ({ row: { original: x } }) => bedrockCell(x) };
    const requests: ColumnDef<CatalogModel, unknown> = { id: 'requests', header: () => <span className="block text-right whitespace-nowrap" title="Gateway /v1/messages requests in the selected range, and the share of all requests">{wide ? 'Requests · share' : 'Requests'}</span>,
      accessorFn: (x) => (t.data ? byModel.get(x.id)?.n ?? 0 : undefined), sortUndefined: 'last', cell: ({ row: { original: x } }) => requestsCell(x, wide ? 'w-16' : 'w-10') };
    if (!wide) return [model, bedrock, requests, { id: 'open', header: () => <span className="sr-only">Open</span>, enableSorting: false, cell: () => <ChevronRight size={14} className="text-fg-3" aria-hidden /> }];
    return [model, bedrock,
      { id: 'offered', header: 'Offered in', accessorFn: (x) => x.exposedByPolicies.length, cell: ({ row: { original: x } }) => offeredIn(x) },
      { id: 'price', header: () => <span className="block text-right whitespace-nowrap" title="What the spend meter charges per million tokens (pricing.overrides); cache rates are in the model's panel">$ / Mtok in · out</span>,
        accessorFn: (x) => priceOf(x)?.input, sortUndefined: 'last', cell: ({ row: { original: x } }) => <span className="block text-right tabular-nums whitespace-nowrap">{priceText(x) ?? <span className="text-xs text-fg-3">list price</span>}</span> },
      requests];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [byModel, totalReq, t.data, t.error, pricing, policies, sp, wide, retention]);

  // Facts for the KPI strip and the two cards.
  const catchAll = policies.find((p) => p.isCatchAll);
  const defaultId = ((catchAll?.effective.cli.availableModels as string[] | undefined) ?? [])[0] ?? models?.find((x) => x.isDefaultFor.length > 0)?.id ?? null;
  const defaultModel = models?.find((x) => x.id === defaultId);
  const defaultIn = defaultModel?.isDefaultFor.length ?? 0;
  const upstreams = d?.upstreams ?? cat.config?.upstreams ?? [];
  const u0 = upstreams[0] as Record<string, unknown> | undefined;
  const listedOnly = !(d?.autoIncludeBuiltinModels ?? cat.config?.autoIncludeBuiltinModels ?? false);
  const callable = models ? models.filter((x) => ready(x).ok === true).length : 0;
  const regions = models ? [...new Set(models.flatMap((x) => x.checks?.profile?.regions ?? []))] : [];
  const crossRegion = models?.some((x) => (x.checks?.profile?.regions.length ?? 0) > 1);
  const needsRetention = (models ?? []).filter((x) => x.checks && x.checks.retentionRequirement !== 'default');
  const used = (models ?? []).filter((x) => (byModel.get(x.id)?.n ?? 0) > 0);
  const nowhere = (models ?? []).filter((x) => x.exposedByPolicies.length === 0);
  const short = !wide;
  const sk = <Skeleton h={24} w={short ? 60 : 120} />;
  const everyPolicy = defaultIn >= policies.length && policies.length > 1;

  const actions = phone ? (
    <Menu icon label="Page actions" items={[
      ...(action.show ? [{ id: 'edit', label: action.label, disabled: action.reason ?? false, onSelect: action.go } as MenuEntry] : []),
      { id: 'usage', label: 'Usage →', onSelect: () => navigate(keepRange('/spend/usage', search)) },
      { id: 'policies', label: 'Policies →', onSelect: () => navigate(keepRange('/access/policies', search)) },
    ]} />
  ) : <EditCatalogButton a={action} />;

  const longer = LONGER[range];
  const noTraffic = !!t.data && totalReq === 0 && !!models?.length;
  const filterOpts: Array<{ id: Filter; label: string; count?: number }> = [
    { id: 'all', label: 'All', count: searched.length },
    { id: 'notCallable', label: 'Not callable', count: searched.filter(matches.notCallable).length },
    { id: 'nowhere', label: 'Offered nowhere', count: searched.filter(matches.nowhere).length },
    ...(t.data ? [{ id: 'idle' as Filter, label: `No requests · ${range}`, count: searched.filter(matches.idle).length }] : []),
  ];
  const filterLabel = filterOpts.find((o) => o.id === filter)?.label.toLowerCase();
  const noMatch = (
    <Empty title={`No models ${filter !== 'all' ? `are "${filterLabel}"` : 'match'}${q ? ` for "${q}"` : ''}`}
      action={<span className="flex gap-3">{q && <button type="button" className="text-accent" onClick={() => setParam('q', null)}>Clear search</button>}<button type="button" className="text-accent" onClick={() => { const n = new URLSearchParams(sp); n.delete('q'); n.delete('show'); setSp(n, { replace: true }); }}>Show all {models?.length ?? 0}</button></span>} />
  );

  const catalogBody = cat.failed ? (
    <Unavailable title="Couldn't read the catalog" message={cat.error ? errorText(cat.error) : 'Neither /models nor the saved config answered.'} hint="Edit catalog stays disabled until the catalog loads, so a draft can't start from nothing."
      action={<button type="button" className="text-accent" onClick={cat.retry}>Retry</button>} />
  ) : !models ? <Rows n={4} /> : (
    <>
      {tools && (
        <div className="flex flex-wrap items-center gap-2 pb-2">
          <input type="search" aria-label="Search models" value={q} onChange={(e) => setParam('q', e.target.value || null)} placeholder={`Search ${models.length} models…`} className="h-8 w-56 rounded-ctl border border-line bg-panel-2 px-2 text-sm text-fg outline-none focus:border-accent phone:w-full" />
          <Pills<Filter> ariaLabel="Filter models" value={filter} onChange={(v) => setParam('show', v === 'all' ? null : v)} options={filterOpts} />
        </div>
      )}
      {noTraffic && (
        <p className="pb-2 text-sm text-fg-2">No requests in the last {rangeText(range)}.{longer && <> <button type="button" className="text-accent" onClick={() => setRange(longer)}>Show {rangeText(longer)}</button></>}</p>
      )}
      {!models.length ? <Empty title="No models configured" detail="The models: list in gateway.yaml is empty." /> : !rows.length ? noMatch : phone ? (
        <ul className="divide-y divide-line/60 rounded-ctl border border-line" aria-label="Models">
          {rows.slice(0, shown).map((x) => {
            const r = ready(x); const n = byModel.get(x.id)?.n ?? 0; const p = priceText(x);
            return (
              <li key={x.id}>
                <button type="button" onClick={() => open(x)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 font-medium text-fg"><Dot id={x.id} /><span className="truncate">{label(x)}</span>{x.isDefaultFor.length > 0 && <Star size={11} className="text-accent" fill="currentColor" aria-label="default" />}</span>
                    <span className="block text-xs"><span className={r.ok === false ? 'text-bad' : r.ok == null ? 'text-fg-3' : 'text-fg-2'}>{r.text}</span>{r.note ? <span className="text-fg-3"> · {r.note}</span> : null}{p ? <span className="text-fg-3"> · {p}</span> : null}</span>
                  </span>
                  <span className="shrink-0 text-right text-xs">{!t.data ? dash : n > 0 ? requestsCell(x, 'w-10') : <span className="text-fg-3">No requests · {range}</span>}</span>
                  <ChevronRight size={14} className="shrink-0 text-fg-3" aria-hidden />
                </button>
              </li>
            );
          })}
          {rows.length > shown && <li className="flex items-center justify-between px-3 py-2 text-xs text-fg-3"><span>1–{shown} of {rows.length}</span><button type="button" className="text-accent" onClick={() => setShown((s) => s + PAGE)}>Show {Math.min(PAGE, rows.length - shown)} more</button></li>}
        </ul>
      ) : (
        // The Model column stays put while the rest scrolls sideways.
        <div className="contents [&_td:first-child]:sticky [&_td:first-child]:left-0 [&_td:first-child]:z-[1] [&_td:first-child]:bg-panel [&_th:first-child]:sticky [&_th:first-child]:left-0 [&_th:first-child]:z-[2] [&_th:first-child]:bg-panel">
          <DataTable<CatalogModel> key={layout} id={`models-${layout}`} data={rows} columns={cols} onRow={open} pagerWhenNeeded pageSize={PAGE}
            defaultSort={atScale ? { id: 'requests', desc: true } : undefined}
            empty={<Empty title="No models configured" detail="The models: list in gateway.yaml is empty." />} />
        </div>
      )}
    </>
  );

  const policyRow = (p: Policy, i: number): [string, ReactNode] => {
    const offered = (models ?? []).filter((x) => x.exposedByPolicies.includes(i));
    const def = (models ?? []).find((x) => x.isDefaultFor.includes(i));
    return [policyTitle(p), <span>{offered.length} model{offered.length === 1 ? '' : 's'}{def ? ` · default ${label(def)}` : ''}<span className="text-fg-3">{p.isCatchAll ? ' · base' : p.match.groups?.length ? ` · ${p.match.groups.length === 1 ? 'group' : 'groups'} ${p.match.groups.join(', ')}` : ''}</span></span>];
  };
  const manyPolicies = policies.length > TOP_POLICIES + 1;
  const cards = (
    <div className={cn('grid gap-4 lg:grid-cols-2 items-stretch', wide && 'shrink-0')}>
      <Section phone={phone} icon={Route} title="Routing" count={u0 ? `${providerName(u0)}${u0.region ? ` · ${String(u0.region)}` : ''}` : '—'} source="gateway.yaml upstreams · models · Bedrock data retention" note={PROPAGATION}
        right={<>{upstreams.length > 1 && <button type="button" className={linkBtn} onClick={() => setMatrix(true)}>Routing matrix →</button>}<PropagationBadge p="redeploy" /></>}>
        {!models && !cat.failed ? <Rows n={4} /> : (
          <KV rows={[
            [upstreams.length > 1 ? 'Upstreams' : 'Upstream', upstreams.length ? <span className="flex flex-col gap-0.5">{upstreams.map((u, i) => (
              <span key={i} className="text-fg-2">{upstreams.length > 1 ? `#${i + 1} ` : ''}<Mono>{String(u.name ?? u.provider)}</Mono>{u.region ? <> · {String(u.region)}</> : null}</span>
            ))}</span> : 'none'],
            ['Auth', upstreams.length ? <span className="flex flex-col gap-0.5">{upstreams.map((u, i) => <Mono key={i}>{String(u.auth ?? '—')}</Mono>)}</span> : '—'],
            ['Profiles route to', regions.length ? regions.join(' · ') : <span className="text-fg-3">unknown</span>],
            ['Failover', upstreams.length > 1 ? 'in the order above' : 'none (one upstream)'],
            ['Data retention', d ? <span>{d.accountRetention.mode ? <Mono>{d.accountRetention.mode}</Mono> : <span className="text-fg-3">{d.accountRetention.note ?? 'unknown'}</span>}{needsRetention.length > 0 && <span className="text-fg-3"> ({needsRetention.map(label).join(', ')} need{needsRetention.length === 1 ? 's' : ''} {needsRetention[0].checks!.retentionRequirement})</span>}</span> : <span className="text-fg-3">unknown</span>],
            ['Built-ins', listedOnly ? 'not added: listed models only' : 'added automatically'],
          ]} />
        )}
      </Section>
      <Section phone={phone} icon={Users} title="Who gets which model" count={`${policies.length} polic${policies.length === 1 ? 'y' : 'ies'}`} source="gateway.yaml policies · cli.availableModels"
        right={manyPolicies ? <button type="button" className={linkBtn} onClick={() => setAllPolicies(true)}>All {policies.length} policies →</button> : <Link to={keepRange('/access/policies', search)} className={linkBtn}>Policies →</Link>}>
        {!models ? (cat.failed ? <span className="text-sm text-fg-3">Unavailable until the catalog loads.</span> : <Rows n={3} />) : (
          <KV rows={[
            ...policies.slice(0, manyPolicies ? TOP_POLICIES : policies.length).map((p, i) => policyRow(p, i)),
            ...(manyPolicies ? [['', <button type="button" className="text-accent" onClick={() => setAllPolicies(true)}>+ {policies.length - TOP_POLICIES} more</button>] as [string, ReactNode]] : []),
            ['Offered nowhere', nowhere.length ? nowhere.map(label).join(', ') : 'none'],
            [`Used · ${range}`, t.data ? (used.length ? used.map(label).join(' · ') : 'none') : t.error ? <span className="text-fg-3">traffic unavailable</span> : '—'],
          ]} />
        )}
      </Section>
    </div>
  );

  const catalogPanel = (
    <Panel icon={phone ? undefined : Boxes} title="Catalog" className={wide ? 'min-h-[220px] shrink' : undefined}
      subtitle={phone ? undefined : wide ? 'Click a model for its checks, rates and a test call' : 'Tap a model for rates, policies and a test call'}
      right={phone && models ? <span className="text-sm text-fg-3">{models.length} models</span> : undefined}
      source="gateway.yaml models · pricing.overrides · Bedrock ListInferenceProfiles · IAM SimulatePrincipalPolicy" note="Rates are what the spend meter charges (pricing.overrides). Cache rates and the AWS comparison are in each model's panel." queries={t.data?.queries}>
      {catalogBody}
    </Panel>
  );

  return (
    <Page actions={actions}>
      <div className="space-y-4">
        <div className="grid gap-4 grid-cols-2 lg:grid-cols-4 items-stretch">
          <Kpi icon={phone ? undefined : Boxes} kicker={short ? 'Models' : 'Models offered'} value={models ? models.length : cat.failed ? '—' : sk}
            sub={models ? (short ? (d ? (callable === models.length ? 'all callable' : `${callable} callable`) : 'listed') : `${listedOnly ? 'listed only' : 'built-ins added'}${d ? ` · ${callable === models.length ? 'all callable' : `${callable} callable`}` : ''}`) : undefined}
            hint="Models in gateway.yaml models:. Callable = the Bedrock profile is ACTIVE, the gateway task role may invoke it (IAM simulation) and the account's data retention mode meets the model's requirement, checked when this page loaded. A check that couldn't run reads as unknown, never as callable." />
          <Kpi icon={phone ? undefined : Star} kicker={short ? 'Default' : 'Default model'} value={defaultModel ? <span className="text-lg">{short ? label(defaultModel).replace(/^Claude /, '') : label(defaultModel)}</span> : models ? <span className="text-lg text-fg-2">none</span> : sk}
            sub={defaultModel ? (everyPolicy ? (short ? 'every policy' : 'first in every policy') : defaultIn === 1 && catchAll && defaultModel.isDefaultFor.includes(policies.indexOf(catchAll)) ? (short ? 'base policy' : 'first in the base policy') : `first in ${defaultIn} of ${policies.length}`) : undefined}
            hint="A policy's first model is what Claude apps pick when the person hasn't chosen one." />
          <Kpi icon={phone ? undefined : Waypoints} kicker={short ? `Requests ${range}` : `Requests · ${range}`} value={t.data ? fmtInt(totalReq) : t.error ? '—' : sk}
            sub={t.data ? (short ? `${totalErr} error${totalErr === 1 ? '' : 's'}` : `${used.length} model${used.length === 1 ? '' : 's'} used · ${totalErr} error${totalErr === 1 ? '' : 's'}`) : t.error ? <button type="button" className="text-accent" onClick={() => t.refetch()}>Retry</button> : undefined}
            hint="Gateway /v1/messages requests in the selected range (gateway audit log)."
            right={phone ? undefined : <Link to={keepRange('/spend/usage', search)} className={linkBtn}>Usage →</Link>} />
          <Kpi icon={phone ? undefined : Server} kicker="Upstream" value={u0 ? <span className="text-lg">{upstreams.length > 1 ? `${upstreams.length} upstreams` : short ? providerName(u0) : `${providerName(u0)}${u0.region ? ` · ${String(u0.region)}` : ''}`}</span> : models ? <span className="text-lg text-fg-2">none</span> : sk}
            sub={upstreams.length > 1 ? (short ? 'failover' : 'failover in listed order') : short && u0?.region ? String(u0.region) : crossRegion ? 'cross-region profiles' : models ? 'in-region profiles' : undefined}
            hint="gateway.yaml upstreams: where model calls go, in failover order." />
        </div>

        {cat.checksError && models && <Unavailable title="Bedrock and IAM checks unavailable" message="Showing the catalog from the saved gateway.yaml; the Bedrock column reads unknown until AWS access is restored." action={<button type="button" className="text-accent" onClick={cat.retry}>Retry</button>} />}

        {wide ? (
          <Fill mode="max" min={480} className="gap-4" deps={[!!models, rows.length, tools, noTraffic, cat.checksError]}>
            {catalogPanel}
            {cards}
          </Fill>
        ) : <>{catalogPanel}{cards}</>}
      </div>

      <Sheet open={matrix} onClose={() => setMatrix(false)} title="Routing matrix" width={720} backLabel="Models">
        <p className="mb-3 text-sm text-fg-3">Provider model id per upstream, in failover order. A model with no id for an upstream cannot fail over to it.</p>
        <RoutingMatrix />
      </Sheet>
      <AllPoliciesSheet open={allPolicies} onClose={() => setAllPolicies(false)} policies={policies} row={policyRow} search={search} />
      <Sheet open={!!selId} onClose={close} title={sel ? label(sel) : selId ?? 'Model'} width={layout === 'tablet' ? 460 : 540} backLabel="Models">
        {sel ? <ModelSheet x={sel} policies={policies} pricing={pricing} traffic={t.data ? byModel.get(sel.id) ?? { n: 0, errors: 0, p50: null } : null} trafficError={t.error ? errorText(t.error) : null} onRetryTraffic={() => t.refetch()} totalReq={totalReq} range={range} onRange={setRange} search={search} retentionMode={d?.accountRetention.mode ?? null} ready={ready(sel)} />
          : cat.failed ? <Unavailable title="Couldn't read the catalog" message={cat.error ? errorText(cat.error) : undefined} action={<button type="button" className="text-accent" onClick={cat.retry}>Retry</button>} />
          : !models ? <div aria-busy><Rows n={8} /></div>
          : <Empty title="Not in the catalog" detail={`The models: list in gateway.yaml has no entry "${selId}".`} />}
      </Sheet>
    </Page>
  );
}

/** "All N policies": every policy with its model count and default, searchable. */
function AllPoliciesSheet({ open, onClose, policies, row, search }: { open: boolean; onClose: () => void; policies: Policy[]; row: (p: Policy, i: number) => [string, ReactNode]; search: string }) {
  const [q, setQ] = useState('');
  const list = policies.map((p, i) => ({ p, i })).filter(({ p }) => !q || policyTitle(p).toLowerCase().includes(q.toLowerCase()) || (p.match.groups ?? []).some((g) => g.toLowerCase().includes(q.toLowerCase())));
  return (
    <Sheet open={open} onClose={onClose} title={`Who gets which model · ${policies.length} policies`} width={540} backLabel="Models">
      <div className="space-y-3">
        <input type="search" aria-label="Search policies" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${policies.length} policies`} className="h-8 w-full rounded-ctl border border-line bg-panel-2 px-2 text-sm text-fg outline-none focus:border-accent" />
        {list.length ? <KV rows={list.map(({ p, i }) => row(p, i))} /> : <Empty title={`No policy matches "${q}"`} action={<button type="button" className="text-accent" onClick={() => setQ('')}>Clear search</button>} />}
        <Link to={keepRange('/access/policies', search)} className="text-sm text-accent">Policies →</Link>
      </div>
    </Sheet>
  );
}

/** The model side panel: Bedrock checks, the meter's four rates vs AWS, which policies offer it, traffic, a test call. */
function ModelSheet({ x, policies, pricing, traffic, trafficError, onRetryTraffic, totalReq, range, onRange, search, retentionMode, ready }: {
  x: CatalogModel; policies: Policy[]; pricing: RawPriceRow[]; traffic: { n: number; errors: number; p50: number | null } | null; trafficError: string | null; onRetryTraffic: () => void;
  totalReq: number; range: Range; onRange: (r: Range) => void; search: string; retentionMode: string | null; ready: ReturnType<typeof readiness>;
}) {
  const k = x.checks;
  const r = ready;
  const profileId = Object.values(x.upstreamModel)[0];
  const sec = 'border-t border-line pt-4';
  const longer = LONGER[range];
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex items-center gap-2"><Dot id={x.id} size={10} /><Mono>{x.id}</Mono>{x.isDefaultFor.length > 0 && <Badge sev="info">default</Badge>}</div>
        <div className="flex flex-wrap items-center gap-2">
          <TestCall id={x.id} />
          <Link to={keepRange(`/spend/models/${encodeURIComponent(x.id)}`, search)} className="inline-flex items-center h-8 px-3 rounded-ctl border border-line text-sm font-medium text-fg hover:border-line-strong">Open model page →</Link>
        </div>
      </div>
      <section className={sec} aria-label="Bedrock checks">
        <h3 className="kicker mb-2">Bedrock · checked when this opened</h3>
        <KV rows={[
          ['Status', <span className={r.ok === false ? 'text-bad' : r.ok == null ? 'text-fg-3' : undefined}>{r.text}{r.note ? <span className="text-fg-3"> · {r.note}</span> : null}</span>],
          ['Inference profile', profileId ? <span><Mono copy>{profileId}</Mono>{k?.profile ? <span className="text-fg-3"> · {k.profile.status}</span> : null}</span> : '—'],
          ['Routes to', k?.profile?.regions.length ? k.profile.regions.join(' · ') : <span className="text-fg-3">unknown</span>],
          ['Gateway task role', !k ? <span className="text-fg-3">unknown · Bedrock checks unavailable</span> : k.iamDecision === 'allowed' ? 'may invoke it (IAM policy simulation)' : k.iamDecision === 'unknown' ? <span className="text-fg-3">unknown · not simulated</span> : <span className="text-bad">{k.iamDecision}</span>],
          ['Data retention', !k ? <span className="text-fg-3">unknown</span> : k.retentionRequirement === 'default' ? 'no requirement' : <span>needs <Mono>{k.retentionRequirement}</Mono> · the account is set to {retentionMode ? <Mono>{retentionMode}</Mono> : <span className="text-fg-3">unknown</span>}</span>],
        ]} />
      </section>
      <section className={sec} aria-label="Spend meter rates">
        <h3 className="kicker mb-2">Spend meter rates · $ per million tokens</h3>
        <ModelRates model={{ id: x.id, label: x.label ?? undefined, upstream_model: x.upstreamModel }} rows={pricing} />
      </section>
      <section className={sec} aria-label="Offered in">
        <h3 className="kicker mb-2">Offered in</h3>
        {/* Only the policies that offer it, then how many don't. */}
        {!policies.length ? <span className="text-sm text-fg-3">No policies.</span> : <>
          {x.exposedByPolicies.length > 0 && <KV rows={x.exposedByPolicies.map((i) => [policies[i] ? policyTitle(policies[i]) : `Policy ${i + 1}`, x.isDefaultFor.includes(i) ? 'the default' : 'offered'])} />}
          <p className="mt-1 text-xs text-fg-3">{x.exposedByPolicies.length ? `Not in ${policies.length - x.exposedByPolicies.length} other polic${policies.length - x.exposedByPolicies.length === 1 ? 'y' : 'ies'}.` : `Not offered in any of the ${policies.length} policies.`}</p>
        </>}
      </section>
      <section className={sec} aria-label="Traffic">
        <h3 className="kicker mb-2">Last {rangeText(range)}</h3>
        {trafficError ? <p className="text-sm text-fg-2">Traffic unavailable: <span className="font-mono text-xs">{trafficError}</span> <button type="button" className="text-accent" onClick={onRetryTraffic}>Retry</button></p>
          : !traffic ? <Rows n={3} />
          : traffic.n === 0 ? <p className="text-sm text-fg-2">No requests in the last {rangeText(range)}.{longer && <> <button type="button" className="text-accent" onClick={() => onRange(longer)}>Show {rangeText(longer)}</button></>}</p>
          : (
            <KV rows={[
              ['Requests', `${fmtInt(traffic.n)}${totalReq ? ` · ${Math.round((traffic.n / totalReq) * 100)}% of all` : ''}`],
              ['Errors', traffic.errors ? <span className="text-bad">{fmtInt(traffic.errors)}</span> : '0'],
              ['Median latency', traffic.p50 != null ? `${fmtInt(traffic.p50)} ms` : '—'],
            ]} />
          )}
      </section>
    </div>
  );
}

