// Telemetry editor (the top-level `telemetry:` block in gateway.yaml): where client OTLP telemetry is relayed, which
// signals each destination gets, and attributes stamped on every relayed metric. Same draft → review → publish flow
// as policies and the model catalog; the gateway reads the change on its next redeploy.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Plus, Trash2 } from 'lucide-react';
import { lintTelemetry, type RawDestination, type RawTelemetry } from '@shared/policyEdit';
import { discardWithConfirm, draftErrorMessage, saveDraft, useEditMode, type DraftView, type PublishResult } from '@/lib/drafts';
import { Panel, cn } from '@/components/ui';
import { FIELD } from '@/components/policy/edit/inputs';
import { LintList } from '@/components/policy/edit/sections';
import { Review } from '@/components/policy/edit/Review';
import { FLOW_BTN, FLOW_PRIMARY, FlowBar } from '@/components/flow/FlowBar';
import { SavedFlow } from '@/components/flow/SavedFlow';
import { BTN } from '@/components/policy/edit/DraftsPanel';

const SIGNALS: Array<{ k: 'metrics' | 'logs' | 'traces'; label: string; hint: string }> = [
  { k: 'metrics', label: 'Metrics', hint: 'Token counts, USD estimates and sessions per person, model and app. What the Admin Center reads.' },
  { k: 'logs', label: 'Logs', hint: 'Client log lines: they can carry commands, file paths and tool inputs.' },
  { k: 'traces', label: 'Traces', hint: 'Per-request spans with tool inputs. Only for destinations allowed to hold them.' },
];
const on = (d: RawDestination, k: 'metrics' | 'logs' | 'traces') => (k === 'metrics' ? d.metrics !== false : d[k] === true);
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;

export function TelemetryEditor({ v, onDone }: { v: DraftView; onDone: () => void }) {
  const qc = useQueryClient();
  const { mode: editMode } = useEditMode();
  const [t, setT] = useState<RawTelemetry>(v.draft.telemetry ?? { forward_to: [] });
  // Attributes are edited as ordered rows so a key can be typed before its value (a map would lose the row).
  const [attrs, setAttrs] = useState<Array<[string, string]>>(Object.entries(v.draft.telemetry?.resource_attributes ?? {}));
  const [state, setState] = useState<'saved' | 'saving' | 'dirty' | 'error'>('saved');
  const [err, setErr] = useState<string | null>(null);
  const [review, setReview] = useState(false);
  const [published, setPublished] = useState<PublishResult | null>(null);
  const version = useRef(v.draft.version);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef<RawTelemetry>(t); latest.current = t;

  const payload = useCallback((dests: RawDestination[], rows: Array<[string, string]>): RawTelemetry => {
    const ra = Object.fromEntries(rows.filter(([k]) => k.trim()).map(([k, val]) => [k.trim(), val]));
    return { forward_to: dests, ...(Object.keys(ra).length ? { resource_attributes: ra } : {}) };
  }, []);
  const lints = useMemo(() => lintTelemetry(payload(t.forward_to, attrs)), [t, attrs, payload]);

  const flush = useCallback(async () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const cur = latest.current; setState('saving');
    try { const r = await saveDraft(v.draft.id, version.current, { telemetry: cur }); version.current = r.draft.version; qc.setQueryData(['draft', v.draft.id], r); setState(latest.current === cur ? 'saved' : 'dirty'); setErr(null); }
    catch (e) { setState('error'); setErr(draftErrorMessage(e)); }
  }, [qc, v.draft.id]);
  useEffect(() => () => { if (timer.current) { clearTimeout(timer.current); void flush(); } }, [flush]);
  const change = (dests: RawDestination[], rows: Array<[string, string]>) => {
    const next = payload(dests, rows);
    setT(next); setAttrs(rows); setState('dirty');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush(); }, 700);
  };
  const setDest = (i: number, d: RawDestination) => { const n = [...t.forward_to]; n[i] = d; change(n, attrs); };
  const base = v.draft.baseTelemetry ?? { forward_to: [] };
  const isNew = (url: string) => !base.forward_to.some((d) => d.url === url);

  if (published) return <SavedFlow r={published} onDone={onDone} />;
  const current = (qc.getQueryData(['draft', v.draft.id]) as DraftView | undefined) ?? v;
  if (review) return <Review v={current} onPublished={setPublished} onBack={() => setReview(false)} />;

  const errors = lints.filter((l) => l.severity === 'error').length;
  const errFor = (key: string) => lints.find((l) => l.severity === 'error' && l.key === key)?.message;
  return (
    <div className="space-y-4">
      <FlowBar className="sticky top-0 z-20" tone={state === 'error' ? 'bad' : 'plain'}
        steps={[
          { label: 'Edit', state: 'current', sub: errors ? <span className="text-bad">{errors} error{errors === 1 ? '' : 's'}</span> : `${v.changes.length} change${v.changes.length === 1 ? '' : 's'} · v${version.current}` },
          { label: 'Gateway check', state: 'todo', sub: 'next' },
          { label: editMode === 'local' ? 'Publish locally' : 'Save version', state: 'todo', sub: '—' },
          { label: 'Build image', state: 'todo', sub: editMode === 'local' ? 'from your shell' : '—' },
          { label: 'Deploy', state: 'todo', sub: editMode === 'local' ? 'from your shell' : '—' },
        ]}
        message={<><span className={cn('font-semibold', state === 'error' ? 'text-bad' : 'text-fg')}>{{ saved: `Saved · v${version.current}`, saving: 'Saving…', dirty: 'Unsaved changes', error: 'Not saved' }[state]}</span>{errors > 0 && <> · <span className="text-bad">{errors} error{errors === 1 ? '' : 's'}</span></>} · saves as you type{err && <> · <span role="alert" className="text-bad">{err}</span></>}</>}
        actions={<>
          <button type="button" className={FLOW_BTN} onClick={async () => { if (await discardWithConfirm(qc, { id: v.draft.id, title: v.draft.title }, 'telemetry draft')) { if (timer.current) { clearTimeout(timer.current); timer.current = null; } onDone(); } }}>Discard draft</button>
          <button type="button" className={FLOW_PRIMARY} onClick={async () => { await flush(); setReview(true); }}>Review &amp; publish<ArrowRight size={14} aria-hidden /></button>
        </>} />
      {v.stale && <div role="status" className="rounded-card border border-line border-l-[3px] border-l-warn bg-panel px-4 py-2.5 text-sm text-fg-2">Someone published since this draft started. Discard it and start again from the current settings.</div>}

      <Panel title="Destinations" subtitle="Where the gateway relays client telemetry, and which signals each one gets" pad={false}>
        <ul className="divide-y divide-line/60">
          {t.forward_to.map((d, i) => {
            const k = `telemetry.forward_to.${i}`;
            const urlErr = errFor(`${k}.url`), destErr = errFor(k);
            const local = LOCAL.test(d.url);
            return (
              <li key={i} className="grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_auto_auto]">
                <div className="min-w-0">
                  <label className="block text-xs text-fg-3">URL <span className="text-fg-3">{local ? '· the collector in the gateway task' : isNew(d.url) ? '· new' : ''}</span>
                    <input value={d.url} onChange={(e) => setDest(i, { ...d, url: e.target.value })} placeholder="https://collector.example.com" className={cn(FIELD, 'mt-0.5 block w-full font-mono', urlErr && 'border-bad')} aria-invalid={!!urlErr} />
                  </label>
                  {urlErr && <p role="alert" className="mt-1 text-xs text-bad">{urlErr}</p>}
                  {destErr && <p role="alert" className="mt-1 text-xs text-bad">{destErr}</p>}
                </div>
                <fieldset className="flex items-end gap-4 pb-1"><legend className="sr-only">Signals sent to {d.url || 'this destination'}</legend>
                  {SIGNALS.map((s) => (
                    <label key={s.k} className="flex items-center gap-1.5 text-sm" title={s.hint}>
                      <input type="checkbox" checked={on(d, s.k)} onChange={(e) => setDest(i, { ...d, [s.k]: e.target.checked })} className="accent-accent" />{s.label}
                    </label>
                  ))}
                </fieldset>
                <div className="flex items-end pb-0.5">
                  <button type="button" className={BTN} onClick={() => change(t.forward_to.filter((_, j) => j !== i), attrs)} aria-label={`Remove ${d.url || 'destination'}`}><Trash2 size={13} /> Remove</button>
                </div>
              </li>
            );
          })}
          {!t.forward_to.length && <li className="px-4 py-3 text-sm text-fg-3">No destinations: clients keep their metrics local and the Usage pages stay empty.</li>}
        </ul>
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 text-sm">
          <button type="button" className={BTN} onClick={() => change([...t.forward_to, { url: '', metrics: true }], attrs)}><Plus size={13} /> Add destination</button>
          <span className="text-xs text-fg-3">HTTPS for anything outside the gateway task. Logs and traces carry commands and file paths: turn them on only for destinations allowed to hold them.</span>
        </div>
      </Panel>

      <Panel title="Resource attributes" subtitle="Added to every relayed metric, next to the client's own (person, app, version, OS)" pad={false}>
        <ul className="divide-y divide-line/60">
          {attrs.map(([k, val], i) => {
            const e = errFor(`telemetry.resource_attributes.${k.trim()}`);
            return (
              <li key={i} className="grid gap-3 px-4 py-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto]">
                <label className="block text-xs text-fg-3">Name<input value={k} onChange={(ev) => { const rows = attrs.map((r, j) => (j === i ? [ev.target.value, r[1]] as [string, string] : r)); change(t.forward_to, rows); }} placeholder="deployment.environment" className={cn(FIELD, 'mt-0.5 block w-full font-mono')} /></label>
                <label className="block text-xs text-fg-3">Value<input value={val} onChange={(ev) => { const rows = attrs.map((r, j) => (j === i ? [r[0], ev.target.value] as [string, string] : r)); change(t.forward_to, rows); }} className={cn(FIELD, 'mt-0.5 block w-full font-mono')} /></label>
                <div className="flex items-end"><button type="button" className={BTN} onClick={() => change(t.forward_to, attrs.filter((_, j) => j !== i))} aria-label={`Remove ${k || 'attribute'}`}><Trash2 size={13} /> Remove</button></div>
                {e && <p role="alert" className="md:col-span-3 text-xs text-bad">{e}</p>}
              </li>
            );
          })}
          {!attrs.length && <li className="px-4 py-3 text-sm text-fg-3">None. The Admin Center's own attributes (user email, groups and subject) are always present.</li>}
        </ul>
        <div className="flex items-center gap-2 border-t border-line px-4 py-3 text-sm">
          <button type="button" className={BTN} onClick={() => change(t.forward_to, [...attrs, ['', '']])}><Plus size={13} /> Add attribute</button>
          <span className="text-xs text-fg-3">For example a team or environment tag your collector routes or bills by.</span>
        </div>
      </Panel>
      <LintList lints={lints} />
      <p className="text-xs text-fg-3">Publishing writes the saved gateway.yaml; the gateway picks the change up on its next redeploy.</p>
    </div>
  );
}
