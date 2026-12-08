// Configuration history: every saved gateway.yaml on the left, one version on
// the right. With saved versions newer than the running one, the page opens on the newest (its next step is Build or
// Deploy, shown in the flow bar above the tabs); otherwise on the running version's Changes against the previous one,
// because "what did this deploy change" is the question people come with. Details and the YAML are the other tabs.
// Compare picks any two versions. Both panes scroll on their own inside the page.
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowLeftRight } from 'lucide-react';
import { useConfigDiff, useConfigHistory, useConfigVersion, type ConfigVersion, type ConfigVersionSummary } from '@/lib/api';
import { Badge, Code, cn, Empty, KV, Mono, Rows, Seg, Skeleton, Unavailable } from '@/components/ui';
import { DiffViewer } from '@/components/DiffViewer';
import { Fill, Scroll } from '@/components/layout';
import { fmtDateTime } from '@/lib/format';
import { BuildDetails, VersionFlowBar, useVersionFlow } from '@/components/BuildPane';

type Tab = 'build' | 'changes' | 'details' | 'yaml';
const kb = (size: number) => `${(size / 1024).toFixed(1)} KB`;
/** A version by the image that runs it, else the image Deploy uses, else its newest image, else its config hash. */
const label = (e: ConfigVersion) => e.runningTag ?? e.imageTag ?? e.images?.[0]?.tag ?? e.hash12;
const optionLabel = (e: ConfigVersion) => `${label(e)} · ${e.running ? 'running · ' : ''}deployed ${fmtDateTime(e.deployedAt)}`;
const when = (iso: string | null) => (iso ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : '—');
/** One grey line per version: when it ran and what it carried. */
const summaryLine = (e: ConfigVersion) => [
  e.deployedAt ? `deployed ${when(e.deployedAt)}` : e.saved ? `saved ${when(e.uploadedAt)} by ${e.saved.publishedBy}` : `uploaded ${when(e.uploadedAt)}, never deployed`,
  ...(e.saved && !e.deployedAt ? [e.saved.via === 'import' ? 'imported' : `"${e.saved.title}"`] : []),
  `${e.summary.models.length} model${e.summary.models.length === 1 ? '' : 's'}`,
  `${e.summary.policies} polic${e.summary.policies === 1 ? 'y' : 'ies'}`,
  `caps ${e.summary.admin ? 'on' : 'off'}`,
  `allow ${e.summary.allowCidrs.join(', ') || 'any IP'}`,
].join(' · ');

export function ConfigHistory() {
  const [sp, setSp] = useSearchParams();
  const h = useConfigHistory();
  const set = (patch: Record<string, string | null>) => {
    const n = new URLSearchParams(sp);
    for (const [k, val] of Object.entries(patch)) { if (val == null) n.delete(k); else n.set(k, val); }
    setSp(n, { replace: true });
  };

  if (h.error) return <Empty title="Config history unavailable" detail="The API could not read this data; it fills in once AWS access is restored." />;
  if (!h.data) return <Rows n={6} />;
  const { source, entries } = h.data;
  if (source === null) {
    return (
      <Unavailable title="Config history unavailable" message="Config history needs CONFIG_S3_URI (versioned S3 bucket); see README"
        hint={<>Set <Mono>CONFIG_S3_URI</Mono> in .env to the versioned object (s3://bucket/gateway.yaml) and redeploy; each upload must carry <Mono>--metadata image-tag=&lt;tag&gt;</Mono>.</>} />
    );
  }
  if (entries.length === 0) return <Empty title="No versions uploaded yet" detail={source} />;

  const compare = sp.get('cmp') === '1';
  const running = entries.find((e) => e.running) ?? entries[0];
  const runIdx = entries.indexOf(running);
  // Saved versions newer than the running one: open on the newest, whose next step is Build or Deploy.
  const selected = entries.find((e) => e.versionId === sp.get('v')) ?? (runIdx > 0 ? entries[0] : running);
  const prev = entries[entries.indexOf(selected) + 1] ?? null;
  // A version without an image, or a built one newer than what runs (its next step is Deploy), opens on Build & deploy;
  // the running one and older ones on Changes.
  const pending = !selected.running && entries.indexOf(selected) < entries.indexOf(running);
  const defTab: Tab = !selected.imageTag || pending ? 'build' : 'changes';
  const tab: Tab = (['build', 'changes', 'details', 'yaml'] as Tab[]).includes(sp.get('tab') as Tab) ? (sp.get('tab') as Tab) : defTab;
  // Compare defaults: B = running (or newest), A = the deploy immediately before B.
  const bIdx = entries.indexOf(running);
  const aDefault = entries[bIdx + 1] ?? entries[1] ?? running;
  const A = entries.find((e) => e.versionId === sp.get('a')) ?? aDefault;
  const B = entries.find((e) => e.versionId === sp.get('b')) ?? running;

  return (
    <Fill>
      <div className="grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[420px_minmax(0,1fr)]">
        <section className="panel flex min-h-0 flex-col" aria-label="Versions">
          <header className="flex items-baseline gap-2 px-4 pt-3.5 pb-2">
            <h2 className="text-md font-semibold text-fg">Versions</h2>
            <span className="text-xs text-fg-3">{entries.length} · every gateway.yaml and when it ran</span>
            <button type="button" className="ml-auto text-sm text-accent" aria-pressed={compare} onClick={() => set({ cmp: compare ? null : '1' })}>{compare ? 'Close compare' : 'Compare…'}</button>
          </header>
          <Scroll label="Versions" className="px-3 pb-3">
            <ol role="listbox" aria-label="Configuration versions" className="space-y-2">
              {entries.map((e) => {
                const on = !compare && e.versionId === selected.versionId;
                return (
                  <li key={e.versionId} role="option" aria-selected={on}>
                    <button type="button" onClick={() => set({ v: e.versionId, cmp: null })} className={cn('flex w-full items-start gap-2.5 rounded-ctl border px-3 py-2.5 text-left', on ? 'border-line bg-panel-2/60 shadow-[inset_3px_0_0_var(--accent)]' : 'border-line bg-panel hover:bg-panel-2/50')}>
                      <span aria-hidden className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', e.running ? 'bg-ok' : !e.imageTag ? 'bg-info' : 'bg-line-strong')} />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2"><Mono className="text-sm font-medium text-fg">{label(e)}</Mono>{e.running && <Badge sev="ok">Running</Badge>}{!e.running && !e.imageTag && <Badge sev="info">{e.images?.length ? 'Not built on this gateway version' : 'Saved · not built'}</Badge>}{!e.running && e.imageTag && !e.deployedAt && entries.indexOf(e) < runIdx && <Badge sev="info">Built · not deployed</Badge>}</span>
                        <span className="mt-0.5 block text-xs text-fg-3">{summaryLine(e)}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </Scroll>
        </section>

        <section className="panel flex min-h-0 flex-col" aria-label={compare ? 'Compare versions' : `Version ${label(selected)}`}>
          {compare ? <Compare entries={entries} A={A} B={B} onChange={(a, b) => set({ a, b })} />
            : <VersionPane key={selected.versionId} e={selected} prev={prev} tab={tab} older={entries.indexOf(selected) > runIdx} onTab={(t) => set({ tab: t === defTab ? null : t })} />}
        </section>
      </div>
    </Fill>
  );
}

/** One version: its tag, the flow bar for steps 3–5 (the next step's button sits here whatever tab is open), the tabs. */
function VersionPane({ e, prev, tab, older, onTab }: { e: ConfigVersion; prev: ConfigVersion | null; tab: Tab; older: boolean; onTab: (t: Tab) => void }) {
  const vf = useVersionFlow(e, { older });
  return (
    <>
      <header className="flex flex-wrap items-center gap-2 px-4 pt-3.5 pb-2">
        <Mono className="whitespace-nowrap text-md font-semibold text-fg">{label(e)}</Mono>
        {e.running && <Badge sev="ok">Running</Badge>}
        {!e.running && !e.imageTag && !older && <Badge sev="info">{e.images?.length ? 'Not built on this gateway version' : 'Saved · not built'}</Badge>}
        {!e.running && e.imageTag && !e.deployedAt && !older && <Badge sev="info">Built · not deployed</Badge>}
        {older && <Badge sev="off">older than running</Badge>}
      </header>
      <div className="px-4 pb-2"><VersionFlowBar vf={vf} className="!shadow-none" /></div>
      <div className="px-4 pb-2">
        <Seg<Tab> ariaLabel="Version view" value={tab} onChange={onTab} options={[{ id: 'build', label: 'Build & deploy' }, { id: 'changes', label: 'Changes' }, { id: 'details', label: 'Details' }, { id: 'yaml', label: 'gateway.yaml' }]} />
      </div>
      <Scroll x label="Version" className="px-4 pb-4">
        {tab === 'build' && <BuildDetails vf={vf} />}
        {tab === 'changes' && <Changes cur={e} prev={prev} />}
        {tab === 'details' && <Details e={e} />}
        {tab === 'yaml' && <Yaml key={e.versionId} e={e} />}
      </Scroll>
    </>
  );
}

/** What this version changed compared with the one deployed before it. */
function Changes({ cur, prev }: { cur: ConfigVersion; prev: ConfigVersion | null }) {
  const diff = useConfigDiff(prev?.versionId ?? null, prev ? cur.versionId : null);
  if (!prev) return <Empty title="First saved version" detail="There is nothing earlier to compare it with." />;
  return (
    <div className="space-y-3">
      <p className="text-sm text-fg-2">Compared with the previous version <Mono>{label(prev)}</Mono> ({prev.deployedAt ? `deployed ${when(prev.deployedAt)}` : 'never deployed'})</p>
      <SummaryDiff a={prev.summary} b={cur.summary} added={diff.data?.added} removed={diff.data?.removed} />
      <DiffViewer diff={diff.data} loading={diff.isLoading} error={diff.error} />
      <p className="text-xs text-fg-3">Lines are from the redacted saved files.</p>
    </div>
  );
}

function Details({ e }: { e: ConfigVersion }) {
  return (
    <div className="space-y-4">
      <KV rows={[
        ['Version id', <Mono copy>{e.versionId}</Mono>],
        ['sha256', <Mono copy className="break-all">{e.sha256}</Mono>],
        ['Image tag', e.imageTag ? <Mono>{e.imageTag}</Mono> : <span className="text-fg-3">{e.images?.length ? 'none on the gateway version builds use' : 'no image built from this version'}</span>],
        ...(e.images && e.images.length > 1 ? [['All images', e.images.map((i) => <div key={i.tag} className="text-sm"><Mono>{i.tag}</Mono>{i.running ? ' · running' : ''}</div>)] as [string, ReactNode]] : []),
        ['Uploaded', fmtDateTime(e.uploadedAt)],
        ['Built', e.builtAt ? fmtDateTime(e.builtAt) : '—'],
        ['Deployed', e.deployedAt ? fmtDateTime(e.deployedAt) : '—'],
        ['Task definitions', e.taskDefRevisions.length ? e.taskDefRevisions.map((r) => <div key={r.revision} className="text-sm">rev <span className="font-mono">{r.revision}</span> · {fmtDateTime(r.registeredAt)}</div>) : '—'],
        ['Size', kb(e.size)],
        ['Upstreams', e.summary.upstreams.length ? e.summary.upstreams.join(', ') : '—'],
      ]} />
      <div>
        <div className="kicker mb-1.5">Models</div>
        <div className="flex flex-wrap gap-1">{e.summary.models.length ? e.summary.models.map((m) => <Badge key={m} sev="off" mono>{m}</Badge>) : <span className="text-xs text-fg-3">none</span>}</div>
      </div>
      <p className="text-xs text-fg-3">Secrets are redacted in every saved version the Admin Center shows.</p>
    </div>
  );
}

function Yaml({ e }: { e: ConfigVersion }) {
  const v = useConfigVersion(e.versionId);
  if (v.error) return <Empty title="gateway.yaml for this version unavailable" />;
  if (!v.data) return <Skeleton h={300} />;
  return <Code text={v.data.yaml} maxH={10_000} />;
}

/* ---------- Compare ---------- */
const selectCls = 'bg-panel-2 border border-line rounded-ctl px-2 py-1 text-sm text-fg min-w-0 max-w-full';

function Compare({ entries, A, B, onChange }: { entries: ConfigVersion[]; A: ConfigVersion; B: ConfigVersion; onChange: (a: string, b: string) => void }) {
  const same = A.versionId === B.versionId;
  const diff = useConfigDiff(same ? null : A.versionId, same ? null : B.versionId);
  return (
    <>
      <header className="flex flex-wrap items-center gap-2 px-4 pt-3.5 pb-2">
        <h2 className="text-md font-semibold text-fg">Compare</h2>
        <label className="flex items-center gap-1.5 text-xs text-fg-3 min-w-0"><span>A</span>
          <select aria-label="Version A" value={A.versionId} onChange={(ev) => onChange(ev.target.value, B.versionId)} className={selectCls}>{entries.map((e) => <option key={e.versionId} value={e.versionId}>{optionLabel(e)}</option>)}</select></label>
        <button type="button" aria-label="Swap versions" title="Swap versions" onClick={() => onChange(B.versionId, A.versionId)} className="inline-flex h-7 w-7 items-center justify-center rounded-ctl border border-line bg-panel-2 text-fg-3 hover:bg-panel hover:text-fg"><ArrowLeftRight size={13} aria-hidden /></button>
        <label className="flex items-center gap-1.5 text-xs text-fg-3 min-w-0"><span>B</span>
          <select aria-label="Version B" value={B.versionId} onChange={(ev) => onChange(A.versionId, ev.target.value)} className={selectCls}>{entries.map((e) => <option key={e.versionId} value={e.versionId}>{optionLabel(e)}</option>)}</select></label>
      </header>
      <Scroll x label="Compare" className="px-4 pb-4">
        {entries.length < 2 ? <Empty title="Only one version — nothing to compare" detail="Upload another gateway.yaml revision to enable compare." />
          : same ? <Empty title="Pick two different versions" />
          : <div className="space-y-3"><SummaryDiff a={A.summary} b={B.summary} added={diff.data?.added} removed={diff.data?.removed} /><DiffViewer diff={diff.data} loading={diff.isLoading} error={diff.error} /></div>}
      </Scroll>
    </>
  );
}

const LIST_FIELDS: Array<{ key: 'models' | 'availableModels' | 'allowCidrs' | 'upstreams'; label: string }> = [
  { key: 'models', label: 'models' }, { key: 'availableModels', label: 'available models' }, { key: 'allowCidrs', label: 'allow CIDRs' }, { key: 'upstreams', label: 'upstreams' },
];

/** One line of chips: what the summaries say changed, plus the line count from the real diff. */
function SummaryDiff({ a, b, added, removed }: { a: ConfigVersionSummary; b: ConfigVersionSummary; added?: number; removed?: number }) {
  const chips: ReactNode[] = [];
  for (const f of LIST_FIELDS) {
    const sa = new Set(a[f.key]), sb = new Set(b[f.key]);
    for (const x of b[f.key].filter((x) => !sa.has(x))) chips.push(<Badge key={`+${f.key}${x}`} sev="ok" mono>+ {f.label.replace(/s$/, '')} {x}</Badge>);
    for (const x of a[f.key].filter((x) => !sb.has(x))) chips.push(<Badge key={`-${f.key}${x}`} sev="bad" mono>− {f.label.replace(/s$/, '')} {x}</Badge>);
  }
  if (a.policies !== b.policies) chips.push(<Badge key="policies" sev="info" mono>policies {a.policies} → {b.policies}</Badge>);
  if (a.admin !== b.admin) chips.push(<Badge key="admin" sev="info" mono>caps {a.admin ? 'on' : 'off'} → {b.admin ? 'on' : 'off'}</Badge>);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chips.length ? chips : <Badge sev="off">models, policies, caps and allowlist unchanged</Badge>}
      {added != null && removed != null && <Badge sev="info" mono>+{added} −{removed} lines</Badge>}
    </div>
  );
}

