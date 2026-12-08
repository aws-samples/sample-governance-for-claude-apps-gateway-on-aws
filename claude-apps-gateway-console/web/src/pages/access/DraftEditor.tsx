import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowRight, ArrowUp, Users } from 'lucide-react';
import { isBase, lintPolicies, policyLabel, type Lint, type RawPolicy } from '@shared/policyEdit';
import { useApi, useUsers, ApiError, type ConfigResp } from '@/lib/api';
import { confirmAction } from '@/components/feedback';
import { discardWithConfirm, draftErrorMessage, saveDraft, takeOver, useDraft, useEditMode, usePresence, type DraftView, type PublishResult } from '@/lib/drafts';
import { Badge, Empty, Rows, Unavailable, cn } from '@/components/ui';
import { Page } from '@/components/page';
import { GROUPS, type GroupId } from '@/components/policy/controls';
import { EditAssignment, EditBasics, EditGroup } from '@/components/policy/edit/sections';
import { ReviewBody, useReviewFlow } from '@/components/policy/edit/Review';
import { FLOW_BTN, FLOW_PRIMARY, FlowBar, type FlowStep } from '@/components/flow/FlowBar';
import { SavedFlow } from '@/components/flow/SavedFlow';
import type { CheckIssue } from '@/lib/drafts';
import { controlForKey, lintContext } from '@/components/policy/edit/model';
import { CatalogEditor } from '@/components/models/CatalogEditor';
import { StaleBanner } from './StaleBanner';
import { TelemetryEditor } from '@/components/telemetry/TelemetryEditor';
import { ago } from '@/lib/format';
import { keepRange } from '@/shell/nav';
import { PaneContext, useFillHeight } from '@/lib/useFillHeight';

type Section = 'basics' | GroupId | 'assignment' | 'order' | 'delete' | 'review';
type SaveState = 'saved' | 'saving' | 'dirty' | 'error' | 'conflict';
const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';

/** Which section a lint belongs to, for the badges in the section list. */
function sectionOf(l: Lint): Section | null {
  if (l.key === 'name') return 'basics';
  if (l.key?.startsWith('match')) return 'assignment';
  const c = controlForKey(l.key);
  return c ? c.group : null;
}

/** Reorder: group policies top to bottom, base pinned last. ↑↓ buttons, or Alt+↑/↓ on a focused row. */
function ReorderList({ policies, ids, disabled, onChange }: { policies: RawPolicy[]; ids: string[]; disabled: boolean; onChange: (p: RawPolicy[], ids: string[]) => void }) {
  const rows = policies.map((p, i) => ({ p, id: ids[i] })).filter(({ p }) => !isBase(p));
  const base = policies.find(isBase);
  const refs = useRef<Record<string, HTMLLIElement | null>>({});
  const move = (k: number, d: -1 | 1) => {
    const j = k + d; if (j < 0 || j >= rows.length) return;
    const r = [...rows]; [r[k], r[j]] = [r[j], r[k]];
    const ps = [...r.map((x) => x.p), ...(base ? [base] : [])], is = [...r.map((x) => x.id), ...(base ? [ids[policies.indexOf(base)]] : [])];
    onChange(ps, is);
    requestAnimationFrame(() => refs.current[r[j].id]?.focus());
  };
  return (
    <div className="space-y-3">
      <div><h2 className="text-md font-semibold text-fg">Order</h2><p className="text-xs text-fg-3">The gateway checks policies top to bottom and uses the first match. Put narrower policies first. Focus a row and press Alt+↑ or Alt+↓ to move it.</p></div>
      <ol className="divide-y divide-line/60 rounded-card border border-line bg-panel">
        {rows.map(({ p, id }, k) => (
          <li key={id} ref={(el) => { refs.current[id] = el; }} tabIndex={0} aria-label={`${policyLabel(p)}, position ${k + 1} of ${rows.length}`}
            onKeyDown={(e) => { if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); move(k, -1); } if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); move(k, 1); } }}
            className="flex items-center gap-3 px-4 py-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
            <Badge sev="info" mono>{k + 1}</Badge>
            <span className="min-w-0 flex-1"><span className="font-medium text-fg">{policyLabel(p)}</span> <span className="font-mono text-xs text-fg-3">{p.match.groups ? `groups: [${p.match.groups.join(', ')}]` : ''}{p.match.groups && p.match.email_domain ? ' + ' : ''}{p.match.email_domain ? `email_domain: ${p.match.email_domain}` : ''}</span></span>
            <button type="button" className={BTN} disabled={disabled || k === 0} onClick={() => move(k, -1)} aria-label={`Move ${policyLabel(p)} up`}><ArrowUp size={13} /></button>
            <button type="button" className={BTN} disabled={disabled || k === rows.length - 1} onClick={() => move(k, 1)} aria-label={`Move ${policyLabel(p)} down`}><ArrowDown size={13} /></button>
          </li>
        ))}
        {base && <li className="flex items-center gap-3 bg-panel-2/40 px-4 py-2.5 text-sm"><Badge sev="off" mono>last</Badge><span className="font-medium text-fg">Everyone (base)</span><span className="text-xs text-fg-3">pinned last: it matches everyone</span></li>}
      </ol>
      {rows.length < 2 && <p className="text-sm text-fg-3">There {rows.length === 1 ? 'is one group policy' : 'are no group policies'}, so there's nothing to reorder.</p>}
    </div>
  );
}

/** The draft editor: one policy's sections (or reorder / delete / catalog), autosaved, then review and publish. */
export function DraftEditor() {
  const { id = '' } = useParams();
  const { hash, search } = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { editable, meta, mode: editMode, loading: metaLoading } = useEditMode();
  const q = useDraft(id);
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  const users = useUsers();
  const presence = usePresence(editable ? id : null);
  const [local, setLocal] = useState<{ policies: RawPolicy[]; ids: string[]; title: string } | null>(null);
  const [save, setSave] = useState<SaveState>('saved');
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [published, setPublished] = useState<PublishResult | null>(null);
  const version = useRef<number>(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(local);
  latest.current = local;
  const inflight = useRef<Promise<unknown> | null>(null);
  // Section list and section scroll in their own panes; the header and save bar stay put.
  const frame = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const paneHeight = useFillHeight(frame, [!!q.data, !!local, !!c.data, q.data?.stale, save === 'error' || save === 'conflict', presence.mine]);
  useEffect(() => { pane.current?.scrollTo?.({ top: 0 }); }, [hash]);
  // Review's state lives here (not inside the section) so its flow bar can sit where the save bar is. The callbacks
  // need the section list, which is only known further down: they go through refs.
  const nav = useRef<{ back: () => void; fixErrors: () => void; goTo: (i: CheckIssue) => void }>({ back: () => undefined, fixErrors: () => undefined, goTo: () => undefined });
  const policyView = q.data && q.data.draft.kind === 'policies' ? q.data : null;
  const rf = useReviewFlow(policyView, {
    onPublished: (r) => setPublished(r), active: decodeURIComponent(hash.replace(/^#/, '')) === 'review',
    onBack: () => nav.current.back(), onFixErrors: () => nav.current.fixErrors(), onGoTo: (i) => nav.current.goTo(i),
  });

  // Adopt the server copy when it first loads (or after a rebase / take-over).
  const adopt = useCallback((v: DraftView) => {
    qc.setQueryData(['draft', v.draft.id], v);
    version.current = v.draft.version;
    setLocal({ policies: v.draft.policies, ids: v.draft.ids, title: v.draft.title });
    setSave('saved'); setSaveErr(null);
  }, [qc]);
  useEffect(() => { if (q.data && !local) adopt(q.data); }, [q.data, local, adopt]);

  const readOnly = presence.mine === false || save === 'conflict';
  const flush = useCallback(async () => {
    if (pending.current) { clearTimeout(pending.current); pending.current = null; }
    const l = latest.current; if (!l) return;
    // The in-flight save handles its own failure (it never rejects), so waiting on it is safe.
    if (inflight.current) await inflight.current;
    setSave('saving');
    const p = saveDraft(id, version.current, { policies: l.policies, ids: l.ids, title: l.title })
      .then((v) => { version.current = v.draft.version; qc.setQueryData(['draft', id], v); setSave(latest.current === l ? 'saved' : 'dirty'); setSaveErr(null); })
      .catch((e) => {
        const code = e instanceof ApiError ? (e.body as { error?: string } | null)?.error : null;
        setSave(code === 'version_conflict' || code === 'held' ? 'conflict' : 'error'); setSaveErr(draftErrorMessage(e));
      });
    inflight.current = p;
    await p;
  }, [id, qc]);
  const change = (next: { policies: RawPolicy[]; ids: string[]; title?: string }) => {
    if (readOnly || !local) return;
    setLocal({ ...local, ...next, title: next.title ?? local.title });
    setSave('dirty');
    if (pending.current) clearTimeout(pending.current);
    pending.current = setTimeout(() => { void flush(); }, 700);
  };
  // Save whatever is pending when leaving the editor; drafts autosave, so there's no leave prompt.
  useEffect(() => () => { if (pending.current) { clearTimeout(pending.current); void flush(); } }, [flush]);

  const config = c.data;
  // A draft ships on the next build's gateway version, so its version gates and checks use that one (equal to the
  // running version outside an upgrade). The API lints against the same version.
  const running = meta?.buildVersion ?? meta?.gatewayVersion ?? null;
  const lints = useMemo(() => (local && config ? lintPolicies(local.policies, lintContext(config, running)) : []), [local, config, running]);

  const crumbs = (label: string) => [{ label: 'Access', to: '/access/people' }, { label: 'Policies', to: '/access/policies' }, { label }];
  const back = { to: '/access/policies', label: 'Policies' };
  if (!metaLoading && !editable) return <Page title="Draft" crumbs={crumbs('Draft')} back={back}><Unavailable title="Editing is off" message="The Admin Center is read-only. Drafts are available on the local dev server started with CONSOLE_EDIT_MODE=local." /></Page>;
  // Saved: the flow carries on here (build, deploy), before the draft's own query can say it's gone.
  if (published) return <Page title={published.title} crumbs={crumbs('Saved')} back={back} lede="" chips={<Badge sev="ok">{published.mode === 'managed' ? 'Saved' : 'Published locally'}</Badge>}><SavedFlow r={published} onDone={() => navigate(keepRange('/access/policies', search))} /></Page>;
  if (q.error) return <Page title="Draft" crumbs={crumbs('Draft')} back={back}><Empty title="Draft not found" detail="It may have been published or discarded." action={<Link to={keepRange('/access/policies', search)} className="text-accent">All policies →</Link>} /></Page>;
  if (!q.data || !local || !config) return <Page title="Draft" crumbs={crumbs('Draft')} back={back}><Rows n={10} /></Page>;

  const v = q.data;
  const d = v.draft;
  if (d.kind === 'telemetry') return <Page title={d.title} crumbs={[{ label: 'Clients', to: '/clients/apps' }, { label: 'Telemetry', to: '/clients/telemetry' }, { label: 'Telemetry draft' }]} back={{ to: '/clients/telemetry', label: 'Telemetry' }}><TelemetryEditor v={v} onDone={() => navigate(keepRange('/clients/telemetry', search))} /></Page>;
  if (d.kind === 'catalog') {
    // Keyed by draft id and base only: an autosave bumps the version and must NOT restart the editor (that closed Add
    // model and made Review & publish unreachable). A rebase changes the base, so the editor starts from the new draft.
    // No header Back link: the editor's own "← Models" asks first while an edit is saving or not saved.
    return (
      <Page title={d.title} crumbs={[{ label: 'Models & spend' }, { label: 'Models' }, { label: 'Catalog draft' }]}
        lede={`Draft · started by ${d.author} · nothing is live until you publish`}>
        <CatalogEditor key={`${d.id}:${d.baseSha}`} v={v} config={config} presence={presence} onDone={() => navigate(keepRange('/spend/models', search))} />
      </Page>
    );
  }

  const focusAt = d.focus ? local.ids.indexOf(d.focus) : -1;
  const p = focusAt >= 0 ? local.policies[focusAt] : null;
  const base = p && !isBase(p) ? local.policies.find(isBase) ?? null : null;
  const mode: 'policy' | 'order' | 'delete' = p ? 'policy' : d.origin === 'delete' ? 'delete' : 'order';
  const wizard = d.origin === 'new' || d.origin === 'duplicate' || d.origin === 'import';
  const sections: Array<[Section, string]> = mode === 'policy'
    ? [['basics', 'Basics'], ...GROUPS.map((g) => [g.id, g.label] as [Section, string]), ['assignment', 'Assignment'], ['review', wizard ? 'Review + create' : 'Review & publish']]
    : mode === 'order' ? [['order', 'Order'], ['review', 'Review & publish']] : [['delete', 'Delete'], ['review', 'Review & publish']];
  const h = decodeURIComponent(hash.replace(/^#/, '')) as Section;
  const section: Section = sections.some(([s]) => s === h) ? h : sections[0][0];
  const go = async (s: Section) => { if (s === 'review') await flush(); navigate({ hash: s }, { replace: true }); };
  const idx = sections.findIndex(([s]) => s === section);
  const mine = lints.filter((l) => l.policy === focusAt || l.policy === null);
  const count = (s: Section) => mine.filter((l) => sectionOf(l) === s && l.severity === 'error').length;
  const knownGroups = users.data ? users.data.groups.map((g) => g.name) : null;
  const errors = lints.filter((l) => l.severity === 'error').length;

  nav.current = {
    back: () => { void go(sections[0][0]); },
    fixErrors: () => { const l = mine.find((x) => x.severity === 'error'); const sec = l ? sectionOf(l) : null; void go(sec && sections.some(([x]) => x === sec) ? sec : sections[0][0]); },
    goTo: (i) => { const c = i.block && i.key ? controlForKey(`${i.block}.${i.key}`) : undefined; void go(c && i.policyIndex === focusAt && sections.some(([x]) => x === c.group) ? c.group : sections[0][0]); },
  };
  let body: ReactNode;
  if (section === 'review') body = <ReviewBody rf={rf} />;
  else if (section === 'order') body = <ReorderList policies={local.policies} ids={local.ids} disabled={readOnly} onChange={(ps, is) => change({ policies: ps, ids: is })} />;
  else if (section === 'delete') {
    const gone = d.basePolicies.filter((bp) => !local.policies.some((x) => JSON.stringify(x.match) === JSON.stringify(bp.match)));
    body = (
      <div className="space-y-3">
        <h2 className="text-md font-semibold text-fg">Delete {gone.map(policyLabel).join(', ') || 'policy'}</h2>
        <div className="panel space-y-2 px-4 py-3 text-sm text-fg-2">
          <p>Its people fall through to the next policy that matches them, usually the base. Review shows exactly who moves and what their clients receive afterwards.</p>
          <p className="text-xs text-fg-3">Nothing changes until you publish, and nothing reaches the gateway until you deploy. A backup of gateway.yaml is kept.</p>
        </div>
      </div>
    );
  } else if (p) {
    const set = (np: RawPolicy) => { const ps = [...local.policies]; ps[focusAt] = np; change({ policies: ps, ids: local.ids }); };
    body = section === 'basics' ? <EditBasics p={p} lints={mine} disabled={readOnly} onChange={set} />
      : section === 'assignment' ? <EditAssignment policies={local.policies} ids={local.ids} at={focusAt} knownGroups={knownGroups} lints={mine} disabled={readOnly} onChange={(ps, is) => change({ policies: ps, ids: is })} />
      : <EditGroup key={section} group={section as GroupId} p={p} base={base} config={config} running={running} lints={mine.filter((l) => l.policy === focusAt)} disabled={readOnly} onChange={set} />;
  }

  const title = p ? (isBase(p) ? 'Everyone (base)' : p.name?.trim() || 'New group policy') : d.title;
  const saveLabel = { saved: `Saved · v${version.current}`, saving: 'Saving…', dirty: 'Unsaved changes', error: 'Not saved', conflict: 'Changed elsewhere' }[save];
  const nChanges = v.changes.length;
  const later: FlowStep[] = [
    { label: 'Gateway check', state: 'todo', sub: errors ? 'needs 0 errors' : 'next' },
    { label: editMode === 'local' ? 'Publish locally' : 'Save version', state: 'todo', sub: '—' },
    { label: 'Build image', state: 'todo', sub: editMode === 'local' ? 'from your shell' : '—' },
    { label: 'Deploy', state: 'todo', sub: editMode === 'local' ? 'from your shell' : '—' },
  ];
  const takeOverAsk = () => { void confirmAction({ title: 'Take over editing?', body: `${presence.holder?.email ?? 'The other admin'}'s page turns read-only, and their next save is refused. What they already saved stays in the draft.`, confirmLabel: 'Take over', busyLabel: 'Taking over…', run: async () => { try { const r = await takeOver(id); adopt(r); presence.refresh(); } catch (e) { throw new Error(draftErrorMessage(e)); } } }); };
  const bar = section === 'review' ? rf.bar
    : presence.mine === false && presence.holder ? {
      steps: [{ label: 'Edit', state: 'current' as const, sub: 'read-only' }, ...later],
      message: <span className="inline-flex items-center gap-2"><Users size={15} className="shrink-0 text-warn" aria-hidden /><span><span className="font-semibold text-fg">{presence.holder.email}</span> is editing this draft in another tab or window (active {ago(presence.holder.at)}). You're viewing it read-only.</span></span>,
      actions: <button type="button" className={FLOW_PRIMARY} onClick={takeOverAsk}>Take over editing</button>, tone: 'warn' as const,
    } : {
      steps: [{ label: 'Edit', state: 'current' as const, sub: errors ? <span className="text-bad">{errors} error{errors === 1 ? '' : 's'}</span> : `${nChanges} change${nChanges === 1 ? '' : 's'} · v${version.current}` }, ...later],
      message: <><span className={cn('font-semibold', save === 'error' || save === 'conflict' ? 'text-bad' : 'text-fg')}>{saveLabel}</span> · {nChanges} change{nChanges === 1 ? '' : 's'}{errors > 0 && <> · <span className="text-bad">{errors} error{errors === 1 ? '' : 's'}</span></>} · saves as you type</>,
      actions: <>
        <button type="button" className={FLOW_BTN} disabled={readOnly} onClick={async () => { if (await discardWithConfirm(qc, { id, title: d.title })) navigate(keepRange('/access/policies', search)); }}>Discard draft</button>
        <button type="button" onClick={() => { void go('review'); }} className={FLOW_PRIMARY}>{wizard ? 'Review + create' : 'Review & publish'}<ArrowRight size={14} aria-hidden /></button>
      </>,
    };
  return (
    <Page title={title} crumbs={crumbs(`${wizard ? 'New' : 'Edit'} · ${title}`)} back={back} lede=""
      chips={<><Badge sev="info">Draft</Badge><Badge sev="off">{d.origin === 'new' ? 'new policy' : d.origin}</Badge><span className="text-xs text-fg-3">by {d.author} · started {ago(d.createdAt)}</span></>}>
      {/* The flow bar: where the change is (tracker) and its next step (the one filled button). In Review it's Review's. */}
      <FlowBar {...bar} className="sticky top-0 z-20 -mt-2" status />
      {saveErr && <div role="alert" className="rounded-card border border-line border-l-[3px] border-l-bad bg-panel px-4 py-2.5 text-sm text-fg-2">{saveErr} {save === 'conflict' && <button type="button" className="text-accent" onClick={async () => { const r = await q.refetch(); if (r.data) adopt(r.data); }}>Reload the latest version</button>}</div>}
      {v.stale && <StaleBanner id={id} disabled={readOnly} onRebased={(nv) => adopt(nv)} />}

      <div ref={frame} style={paneHeight ? { height: paneHeight } : undefined} className="grid gap-6 lg:grid-cols-[230px_minmax(0,1fr)]">
        <nav aria-label="Draft sections" className="min-h-0 lg:overflow-y-auto lg:border-r lg:border-line lg:pr-4">
          <ol className="space-y-0.5">
            {sections.map(([s, label], k) => {
              const on = section === s, n = s === 'review' ? errors : count(s);
              return (
                <li key={s} className={cn(s === 'review' && 'mt-2 border-t border-line pt-2')}>
                  <button type="button" aria-current={on ? 'step' : undefined} onClick={() => go(s)} className={cn('flex w-full items-center justify-between gap-2 rounded-ctl px-3 py-2 text-left text-base', on ? 'bg-side-active-bg font-semibold text-side-active-fg' : 'text-fg-2 hover:bg-panel-2/60')}>
                    <span>{wizard && mode === 'policy' ? <span className="mr-1.5 text-fg-3 tabular-nums">{k + 1}</span> : null}{label}</span>
                    {n > 0 && <Badge sev="bad">{n}</Badge>}
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
        <div ref={pane} tabIndex={paneHeight ? 0 : undefined} aria-label={paneHeight ? 'Section content' : undefined} className="min-h-0 min-w-0 space-y-4 rounded-card outline-none focus-visible:ring-2 focus-visible:ring-accent/30 lg:overflow-y-auto lg:pb-2 lg:pr-1">
          <PaneContext.Provider value={!!paneHeight}>{body}</PaneContext.Provider>
          {section !== 'review' && (
            <div className="flex justify-between border-t border-line pt-3">
              <button type="button" className={BTN} disabled={idx <= 0} onClick={() => go(sections[idx - 1][0])}>← {sections[idx - 1]?.[1] ?? 'Back'}</button>
              <button type="button" className={BTN} onClick={() => go(sections[idx + 1][0])}>{sections[idx + 1][1]} →</button>
            </div>
          )}
        </div>
      </div>
    </Page>
  );
}
