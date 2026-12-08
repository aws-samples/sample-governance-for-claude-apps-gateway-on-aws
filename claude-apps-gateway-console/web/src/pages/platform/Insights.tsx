// Platform › Insights: the native gateway and client settings that decide what the Admin
// Center can show about Claude use, in one place, and what they collect now.
//
// Each switch is a native key (gateway.yaml telemetry, or a Claude Code / Desktop setting in the Everyone policy).
// Changes stage here, then go through the usual review → gateway check → save → build → deploy (an `insights` draft),
// because the gateway reads its config at boot. Every switch shows where it stands: off, saved but not deployed,
// on and waiting for clients, or collecting.
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ChevronDown, Lock, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { useIsAdmin } from '@/lib/access';
import { createDraft, draftErrorMessage, saveDraft, useEditMode, type DraftView, type PublishResult } from '@/lib/drafts';
import { DESKTOP_LEVELS, INSIGHT_LABEL, INSIGHT_SETTINGS, STATE_TEXT, clientLabel, insightReadiness, useInsightStatus, useInsightSummary,
  type ActivitySummaryResp, type DesktopLevel, type InsightSettingId, type InsightStatus, type InsightValues } from '@/lib/insights';
import { Badge, KpiStrip, Panel, Rows, Seg, Skeleton, Unavailable, cn } from '@/components/ui';
import { useHashScroll } from '@/components/detail';
import { Page } from '@/components/page';
import { Review } from '@/components/policy/edit/Review';
import { SavedFlow } from '@/components/flow/SavedFlow';
import { FLOW_BTN, FLOW_PRIMARY, FlowBar } from '@/components/flow/FlowBar';
import { NeedsSetting, WaitingNote } from '@/components/insights/NeedsSetting';
import { keepRange } from '@/shell/nav';
import { ago, fmtDateTime, fmtInt, fmtMs, fmtPct } from '@/lib/format';

type Pending = Partial<InsightValues>;
const valueOf = (v: InsightValues, id: InsightSettingId): boolean | DesktopLevel => (id === 'content' ? v.contentLocked : v[id]);
const keyOf = (id: InsightSettingId): keyof InsightValues => (id === 'content' ? 'contentLocked' : id);

/** An accessible on/off switch in the console's style. */
function Switch({ on, onChange, disabled, label }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}
      className={cn('relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        on ? 'border-accent bg-accent' : 'border-line-strong bg-panel-2')}>
      <span aria-hidden className={cn('inline-block h-[18px] w-[18px] rounded-full bg-white shadow transition-transform', on ? 'translate-x-[22px]' : 'translate-x-[3px]')} />
    </button>
  );
}

function SettingRow({ id, st, pending, setPending, canEdit }: { id: InsightSettingId; st: InsightStatus; pending: Pending; setPending: (p: Pending) => void; canEdit: boolean }) {
  const info = INSIGHT_SETTINGS.find((s) => s.id === id)!;
  const [open, setOpen] = useState(false);
  const k = keyOf(id);
  const saved = valueOf(st.saved.values, id);
  const current = (pending[k] ?? saved) as boolean | DesktopLevel;
  const changed = pending[k] !== undefined && pending[k] !== saved;
  const eventsOn = (pending.events ?? st.saved.values.events) === true;
  const blocked = st.saved.blocked[id] ?? (info.needsEvents && !eventsOn ? 'Needs Request events on.' : undefined);
  const state = st.settings[id].state;
  // Content capture is a lock, not a feed: its "on" means locked off on devices.
  const CONTENT_TEXT = { on: { text: 'Locked off on devices', sev: 'ok' }, waiting: { text: 'Locked off on devices', sev: 'ok' }, saved: { text: 'Saved · not deployed', sev: 'warn' }, turningOff: { text: 'Unlocking · deploy pending', sev: 'warn' }, off: { text: 'Not enforced', sev: 'off' } } as const;
  const chip = changed ? { text: 'Changed · not saved', sev: 'info' as const } : id === 'content' ? CONTENT_TEXT[state] : STATE_TEXT[state];
  const set = (v: boolean | DesktopLevel) => { const next = { ...pending }; if (v === saved) delete next[k]; else (next as Record<string, unknown>)[k] = v; setPending(next); };
  const overrides = st.saved.overrides.filter((o) => o.setting === id);
  const since = st.settings[id].since;
  let control: ReactNode;
  if (id === 'desktopEvents') {
    const opts = DESKTOP_LEVELS.filter((l) => l !== 'debug' || current === 'debug').map((l) => ({ id: l, label: l === 'error' ? 'Errors (default)' : l === 'warn' ? 'Warnings' : l === 'info' ? 'Info' : l === 'off' ? 'Off' : 'Debug' }));
    control = canEdit && !blocked ? <Seg ariaLabel={info.label} options={opts} value={current as DesktopLevel} onChange={(v) => set(v)} /> : <Badge sev="off">{String(current)}</Badge>;
  } else if (id === 'content') {
    control = current ? <Badge sev="ok"><Lock size={10} aria-hidden /> Locked off</Badge>
      : canEdit && !blocked ? <button type="button" className={FLOW_BTN} onClick={() => set(true)}><Lock size={13} aria-hidden /> Lock off now</button> : <Badge sev="off">Not enforced</Badge>;
  } else {
    control = <Switch on={current === true} onChange={(v) => set(v)} disabled={!canEdit || !!blocked} label={info.label} />;
  }
  return (
    <li id={id} className="scroll-mt-4 px-4 py-3.5">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-[28rem]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-fg">{info.label}</span>
            <Badge sev={chip.sev}>{chip.text}</Badge>
            {(state === 'on' || state === 'waiting') && since && !changed && <span className="text-xs text-fg-3" title={fmtDateTime(since)}>deployed {ago(since)}</span>}
          </div>
          <p className="mt-1 text-sm text-fg-2">{info.adds}</p>
          {info.unlocks.length > 0 && <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-fg-3">Shows {info.unlocks.map((u) => <span key={u} className="rounded-full border border-line px-2 py-0.5 text-fg-2">{INSIGHT_LABEL[u]}</span>)}</div>}
          {blocked && <p className="mt-1.5 text-xs text-warn">{blocked}</p>}
          {overrides.map((o) => <p key={o.policy + o.key} className="mt-1 text-xs text-warn">{o.policy} sets <span className="font-mono">{o.key}</span> to <span className="font-mono">{o.value}</span>: its people don’t get the Everyone setting.</p>)}
          <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="mt-1.5 inline-flex items-center gap-1 text-xs text-fg-3 hover:text-fg">
            <ChevronDown size={12} className={cn('transition-transform', open && 'rotate-180')} aria-hidden /> What leaves devices, and the config keys
          </button>
          {open && (
            <dl className="mt-1.5 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[9rem_minmax(0,1fr)]">
              <dt className="text-fg-3">Leaves devices</dt><dd className="text-fg-2">{info.leaves}</dd>
              <dt className="text-fg-3">Reaches clients</dt><dd className="text-fg-2">{info.reaches}</dd>
              <dt className="text-fg-3">Native keys</dt><dd className="font-mono text-fg-2">{info.keys.join(' · ')}</dd>
            </dl>
          )}
        </div>
        <div className="flex shrink-0 items-center pt-0.5">{control}</div>
      </div>
    </li>
  );
}

/** A top list that stays short: first rows, then "Show all", with a filter when there are many. */
function TopTable<T>({ rows, head, row, filter, initial = 8, empty }: { rows: T[]; head: ReactNode; row: (r: T) => ReactNode; filter?: (r: T, q: string) => boolean; initial?: number; empty: string }) {
  const [all, setAll] = useState(false);
  const [q, setQ] = useState('');
  const shown = useMemo(() => (q && filter ? rows.filter((r) => filter(r, q.toLowerCase())) : rows), [rows, q, filter]);
  if (!rows.length) return <div className="px-4 py-3 text-xs text-fg-3">{empty}</div>;
  return (
    <div className="min-w-0">
      {filter && rows.length > initial && (
        <label className="flex items-center gap-2 border-b border-line px-4 py-2 text-sm"><Search size={13} className="text-fg-3" aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter" aria-label="Filter" className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-fg-3" /></label>
      )}
      <div className="overflow-x-auto"><table className="tbl"><thead>{head}</thead><tbody>{(all || q ? shown : shown.slice(0, initial)).map(row)}</tbody></table></div>
      {!q && shown.length > initial && <button type="button" onClick={() => setAll(!all)} className="w-full border-t border-line px-4 py-2 text-left text-xs text-accent hover:bg-panel-2">{all ? 'Show fewer' : `Show all ${fmtInt(shown.length)}`}</button>}
    </div>
  );
}
const num = 'text-right tabular-nums';
function Arriving({ s }: { s: ActivitySummaryResp | undefined }) {
  if (!s) return <Rows n={4} />;
  if (!s.available) return <NeedsSetting insight="tools" />;
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Panel title="By client" subtitle="Model requests per app and version, with their speed" pad={false}>
        <NeedsSetting insight="clients" compact className="px-4 pt-3" />
        <TopTable rows={s.clients} empty="No model requests from Claude Code in this range."
          filter={(r, q) => clientLabel(r.entrypoint).toLowerCase().includes(q) || (r.version ?? '').includes(q)}
          head={<tr><th scope="col">Client</th><th scope="col">Version</th><th scope="col" className="text-right">People</th><th scope="col" className="text-right">Requests</th><th scope="col" className="text-right" title="Time to first token, median and 95th percentile">First token</th></tr>}
          row={(r) => <tr key={`${r.entrypoint}|${r.version}`}><td>{clientLabel(r.entrypoint)}</td><td className="font-mono">{r.version ?? '—'}</td><td className={num}>{fmtInt(r.people)}</td><td className={num}>{fmtInt(r.requests)}</td><td className={num} title={`p95 ${fmtMs(r.ttftP95)}`}>{fmtMs(r.ttftP50)}</td></tr>} />
      </Panel>
      <Panel title="Tools used" subtitle="Tool calls, failures and how long they took" pad={false}>
        <TopTable rows={s.tools} empty="No tool calls in this range." filter={(r, q) => r.tool.toLowerCase().includes(q)}
          head={<tr><th scope="col">Tool</th><th scope="col" className="text-right">Uses</th><th scope="col" className="text-right">Failed</th><th scope="col" className="text-right">p50</th><th scope="col" className="text-right">p95</th><th scope="col" className="text-right" title="Calls the person (or a rule) refused">Refused</th></tr>}
          row={(r) => <tr key={r.tool}><td className="font-mono">{r.tool}</td><td className={num}>{fmtInt(r.uses)}</td><td className={num}>{r.uses ? fmtPct(r.failures, r.uses) : '—'}</td><td className={num}>{fmtMs(r.p50Ms)}</td><td className={num}>{fmtMs(r.p95Ms)}</td><td className={num}>{r.rejected ? fmtInt(r.rejected) : '—'}</td></tr>} />
      </Panel>
      <Panel title="Client-side errors" subtitle="Errors Claude Code reported, by message" pad={false} className="xl:col-span-2">
        <TopTable rows={s.errors} initial={5} empty="No errors reported in this range."
          head={<tr><th scope="col">Error</th><th scope="col">Status</th><th scope="col" className="text-right">Count</th><th scope="col" className="text-right">People</th></tr>}
          row={(r) => <tr key={`${r.error}|${r.status}`}><td className="max-w-[36rem] truncate" title={r.error}>{r.error}</td><td className="font-mono">{r.status ?? '—'}</td><td className={num}>{fmtInt(r.count)}</td><td className={num}>{fmtInt(r.people)}</td></tr>} />
      </Panel>
    </div>
  );
}

export function Insights() {
  const qc = useQueryClient();
  const { search } = useLocation();
  const admin = useIsAdmin();
  const { mode: editMode } = useEditMode();
  const st = useInsightStatus();
  const ready = !!st.data && st.data.storage.ready && insightReadiness(st.data, 'tools').ready;
  const sum = useInsightSummary(!!st.data?.storage.ready);
  const [pending, setPending] = useState<Pending>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<DraftView | null>(null);
  const [published, setPublished] = useState<PublishResult | null>(null);
  useHashScroll(!!st.data);
  const changes = Object.keys(pending).length;
  const done = () => { setPublished(null); setView(null); setPending({}); void qc.invalidateQueries({ queryKey: ['/insights/status'] }); };
  const review = async () => {
    setBusy(true); setErr(null);
    try {
      // One insights draft at a time: the API hands back the open one with these switches merged in; then make it
      // exactly what's on screen.
      let v = await createDraft({ kind: 'insights', insights: pending });
      const norm = (x: Pending) => JSON.stringify(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)));
      if (norm(v.draft.insights ?? {}) !== norm(pending)) v = await saveDraft(v.draft.id, v.draft.version, { insights: pending });
      setView(v);
    } catch (e) { setErr(draftErrorMessage(e)); }
    finally { setBusy(false); }
  };

  if (published) return <Page title="Insights settings saved"><SavedFlow r={published} onDone={done} /></Page>;
  if (view) return <Page title="Review insights settings"><Review v={view} onPublished={setPublished} onBack={() => setView(null)} /></Page>;
  if (st.error) return <Page><Unavailable title="Insights status unavailable" message={draftErrorMessage(st.error)} /></Page>;
  const s = st.data;
  const canEdit = !!s?.editable;
  const onCount = s ? (['events', 'clientNames', 'repositories', 'desktopEvents'] as InsightSettingId[]).filter((k) => s.settings[k].state === 'on' || s.settings[k].state === 'waiting').length : 0;
  const a = s?.arriving;
  const reqs = a?.byEvent.api_request ?? 0;
  return (
    <Page>
      <div className="space-y-4">
        {s && !s.storage.ready && (
          <Unavailable title="Client events can't be stored yet" message={s.storage.reason}
            hint="Every switch below stays off until then. Nothing else in the Admin Center depends on it." />
        )}
        {s && s.storage.ready && s.storage.reason && <Unavailable title="Client events couldn’t be read" message={s.storage.reason} />}
        {s && s.saved.contentOn.length > 0 && (
          <Unavailable title="A policy turns content capture on" message={<>{s.saved.contentOn.map((c) => `${c.policy} (${c.key})`).join(', ')}. The collector removes prompt and response text, tool inputs and commands before storing anything, but they still leave people’s devices.</>} />
        )}
        <KpiStrip cells={[
          { label: 'Collecting', value: s ? `${onCount} of 4` : <Skeleton h={28} w={60} />, sub: 'switches on', hint: 'Request events, client names, repository names and Desktop app events, as the running gateway config has them.' },
          { label: 'Events · last 24 h', value: a ? fmtInt(a.total) : '—', sub: a?.last ? `newest ${ago(a.last)}` : 'none yet' },
          { label: 'People sending', value: a ? fmtInt(a.people) : '—', sub: 'last 24 h' },
          { label: 'Requests with a client name', value: a && reqs ? fmtPct(a.withClient, reqs) : '—', sub: reqs ? `of ${fmtInt(reqs)} requests` : 'no requests yet', hint: 'Needs Client name and version on. Older clients and Claude Desktop’s chat don’t send it.' },
        ]} />

        <Panel title="Settings" icon={Sparkles} subtitle="Native gateway and client settings, for everyone" pad={false}
          right={!s ? null : canEdit ? <span className="text-xs text-fg-3">Changes go through check, save and deploy</span> : <span className="text-xs text-fg-3">{s.editableReason}</span>}>
          {!s ? <div className="p-4"><Rows n={5} /></div> : (
            <ul className="divide-y divide-line/60">
              {INSIGHT_SETTINGS.map((x) => <SettingRow key={x.id} id={x.id} st={s} pending={pending} setPending={setPending} canEdit={canEdit} />)}
            </ul>
          )}
          {s && (
            <p className="flex items-start gap-1.5 border-t border-line px-4 py-2.5 text-xs text-fg-3"><ShieldCheck size={13} className="mt-px shrink-0" aria-hidden />
              Stored in {s.storage.logGroup} for 90 days, readable only by the Admin Center. A person’s events are for the admin only. Nothing goes to Anthropic.</p>
          )}
        </Panel>

        {changes > 0 && (
          <FlowBar className="sticky bottom-0 z-20" steps={[
            { label: 'Edit', state: 'current', sub: `${changes} change${changes === 1 ? '' : 's'}` },
            { label: 'Gateway check', state: 'todo', sub: 'next' },
            { label: editMode === 'local' ? 'Publish locally' : 'Save version', state: 'todo', sub: '—' },
            { label: 'Build image', state: 'todo', sub: '—' },
            { label: 'Deploy', state: 'todo', sub: '—' },
          ]}
            message={<><span className="font-semibold text-fg">Not saved yet</span> · Claude Code picks changes up at its next settings check, Desktop within 10 minutes, once deployed{err && <> · <span role="alert" className="text-bad">{err}</span></>}</>}
            actions={<>
              <button type="button" className={FLOW_BTN} onClick={() => { setPending({}); setErr(null); }}>Discard</button>
              <button type="button" className={FLOW_PRIMARY} disabled={busy} onClick={review}>Review &amp; save<ArrowRight size={14} aria-hidden /></button>
            </>} />
        )}

        <div className="flex items-center justify-between gap-2">
          <h2 className="text-md font-semibold text-fg">What’s arriving</h2>
          {admin && <Link to={keepRange('/access/people', search)} className="text-xs text-accent">One person’s sessions and tools: open them on People →</Link>}
        </div>
        <WaitingNote insight="tools" />
        {s && !ready ? <NeedsSetting insight="tools" /> : <Arriving s={sum.data} />}
      </div>
    </Page>
  );
}
