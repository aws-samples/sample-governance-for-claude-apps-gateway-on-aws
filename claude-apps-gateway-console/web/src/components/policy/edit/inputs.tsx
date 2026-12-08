// Typed inputs for policy settings. Each takes the current value (undefined = not configured) and reports the
// next value, or undefined to remove the setting. Allowed values and checks come from edit/model.ts.
import { useEffect, useId, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import { BUILTIN_TOOLS, RE, looksLikeSecret, type RawPolicy } from '@shared/policyEdit';
import { cn } from '@/components/ui';
import { modelColor } from '@/lib/colors';
import type { ConfigResp } from '@/lib/api';
import { costTagOf, withCostTag, type InputKind } from './model';
import { RuleList } from './rules';
import { McpServers } from './mcp';
import { Marketplaces } from './marketplaces';
import { SandboxPaths, WorkspaceFolders } from './folders';
import { Hooks, StatusLine } from './hooks';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
export const FIELD = 'rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-accent/30 disabled:opacity-60';
const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
const Err = ({ children }: { children: React.ReactNode }) => <p role="alert" className="text-xs text-bad">{children}</p>;
const Warn = ({ children }: { children: React.ReactNode }) => <p className="text-xs text-warn">{children}</p>;

export interface InputProps {
  label: string; value: unknown; onChange: (v: unknown) => void; disabled?: boolean; config: ConfigResp;
  /** The policy being edited and its catalog key, for inputs that read or change a related setting. */
  policy?: RawPolicy; controlKey?: string;
  /** Read another setting on the same policy. */
  read?: (key: string) => unknown;
  /** Change several settings of the same policy at once (e.g. a rule plus its Desktop equivalent). */
  patch?: (changes: Array<[string, unknown]>) => void;
}

/** Not configured · On · Off. The third state matters: unset means the client default, not Off. */
function Tri({ label, value, onChange, disabled, spec, twoWay }: InputProps & { spec: Extract<InputKind, { kind: 'tri' }>; twoWay?: boolean }) {
  const opts: Array<[string, boolean | undefined, string | undefined]> = [['Not configured', undefined, 'Client default'], [spec.on ?? 'On', true, spec.onHint], ...(twoWay ? [] : [[spec.off ?? 'Off', false, spec.offHint] as [string, boolean, string | undefined]])];
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex h-8 items-center rounded-ctl border border-line bg-panel-2 p-0.5 text-sm">
      {opts.map(([text, v, hint]) => {
        const on = value === v || (v === undefined && typeof value !== 'boolean');
        return <button key={text} type="button" role="radio" aria-checked={on} disabled={disabled} title={hint} onClick={() => onChange(v)} className={cn('h-7 rounded-[6px] px-2.5 font-medium', on ? 'bg-panel text-fg shadow-sm' : 'text-fg-3 hover:text-fg')}>{text}</button>;
      })}
    </div>
  );
}

/** Ordered checklist of the model catalog. The first checked model is the default. */
function Models({ label, value, onChange, disabled, config }: InputProps) {
  const sel = Array.isArray(value) ? (value as string[]) : [];
  const unknown = sel.filter((id) => !config.models.some((m) => m.id === id));
  const ordered = [...sel.filter((id) => config.models.some((m) => m.id === id)), ...config.models.map((m) => m.id).filter((id) => !sel.includes(id))];
  const move = (id: string, d: -1 | 1) => { const i = sel.indexOf(id), j = i + d; if (i < 0 || j < 0 || j >= sel.length) return; const n = [...sel]; [n[i], n[j]] = [n[j], n[i]]; onChange(n); };
  const toggle = (id: string) => onChange(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);
  return (
    <div className="space-y-2">
      <ul aria-label={label} className="divide-y divide-line/60 rounded-ctl border border-line">
        {ordered.map((id) => {
          const m = config.models.find((x) => x.id === id);
          const on = sel.includes(id), k = sel.indexOf(id);
          return (
            <li key={id} className="flex items-center gap-2.5 px-3 py-1.5 text-sm">
              <input type="checkbox" checked={on} disabled={disabled} onChange={() => toggle(id)} aria-label={`Offer ${m?.label ?? id}`} className="accent-[rgb(var(--accent))]" />
              <span className="h-2 w-2 rounded-full" style={{ background: modelColor(id) }} aria-hidden />
              <span className={cn('min-w-0 flex-1', on ? 'text-fg' : 'text-fg-3')}>{m?.label ?? id} <span className="font-mono text-xs text-fg-3">{id}</span></span>
              {k === 0 && <span className="rounded border border-accent/40 px-1.5 text-xs font-medium text-accent">default</span>}
              {on && (
                <span className="flex gap-1">
                  {k > 0 && <button type="button" className={BTN} disabled={disabled} onClick={() => onChange([id, ...sel.filter((x) => x !== id)])}>Make default</button>}
                  <button type="button" className={BTN} disabled={disabled || k === 0} onClick={() => move(id, -1)} aria-label={`Move ${id} up`}><ArrowUp size={12} /></button>
                  <button type="button" className={BTN} disabled={disabled || k === sel.length - 1} onClick={() => move(id, 1)} aria-label={`Move ${id} down`}><ArrowDown size={12} /></button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {unknown.length > 0 && <Err>Not in the model catalog: {unknown.join(', ')}. <button type="button" className="underline" onClick={() => onChange(sel.filter((x) => !unknown.includes(x)))}>Remove</button></Err>}
      {Array.isArray(value) && sel.length === 0 && <Err>Select at least one model. An empty list makes the gateway reject every request.</Err>}
    </div>
  );
}

/** Tag list with per-item checks, suggestions and remove. */
export function ListInput({ label, value, onChange, disabled, spec }: InputProps & { spec: Extract<InputKind, { kind: 'list' }> }) {
  const items = Array.isArray(value) ? (value as unknown[]).map(String) : [];
  const [draft, setDraft] = useState('');
  const listId = useId();
  const problem = draft.trim() ? spec.check(draft.trim()) : null;
  const add = () => { const v = draft.trim(); if (!v || problem || items.includes(v)) return; onChange([...items, v]); setDraft(''); };
  return (
    <div className="space-y-1.5">
      {items.length > 0 && (
        <ul aria-label={label} className="flex flex-wrap gap-1.5">
          {items.map((it) => {
            const bad = spec.check(it), warn = spec.warnEach?.(it);
            return (
              <li key={it} title={bad ?? warn ?? undefined} className={cn('inline-flex items-center gap-1 rounded-ctl border px-2 py-0.5 font-mono text-xs', bad ? 'border-bad/60 text-bad' : warn ? 'border-warn/60 text-fg' : 'border-line text-fg')}>
                {it}
                <button type="button" disabled={disabled} onClick={() => onChange(items.filter((x) => x !== it))} aria-label={`Remove ${it}`} className="text-fg-3 hover:text-fg"><X size={11} /></button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex gap-1.5">
        <input list={spec.suggestions ? listId : undefined} value={draft} disabled={disabled} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} placeholder={spec.placeholder} aria-label={`Add to ${label}`} className={cn(FIELD, 'min-w-0 flex-1 font-mono')} />
        <button type="button" className={BTN} disabled={disabled || !draft.trim() || !!problem} onClick={add}><Plus size={12} /> Add</button>
        {spec.suggestions && <datalist id={listId}>{spec.suggestions.filter((s) => !items.includes(s)).map((s) => <option key={s} value={s} />)}</datalist>}
      </div>
      {problem && <Err>{problem}</Err>}
      {items.map((it) => spec.check(it)).filter(Boolean).map((m) => <Err key={m!}>{m}</Err>)}
      {items.map((it) => spec.warnEach?.(it)).filter(Boolean).map((m) => <Warn key={m!}>{m}</Warn>)}
      {Array.isArray(value) && items.length === 0 && <p className="text-xs text-fg-3">Empty list. It's still written; remove the setting to fall back to the default.</p>}
    </div>
  );
}

function Enum({ label, value, onChange, disabled, spec }: InputProps & { spec: Extract<InputKind, { kind: 'enum' }> }) {
  const cur = spec.choices.find((c) => c.value === value);
  return (
    <div className="space-y-1">
      <select aria-label={label} disabled={disabled} value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value || undefined)} className={cn(FIELD, 'min-w-[220px]')}>
        <option value="">Not configured (client default)</option>
        {spec.choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        {typeof value === 'string' && !cur && <option value={value}>{value} (not a documented value)</option>}
      </select>
      {cur?.hint && <p className="text-xs text-fg-3">{cur.hint}</p>}
      {typeof value === 'string' && !cur && <Err>"{value}" isn't one of the documented values.</Err>}
    </div>
  );
}

function NumberIn({ label, value, onChange, disabled, spec }: InputProps & { spec: Extract<InputKind, { kind: 'number' }> }) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  useEffect(() => { setText(value === undefined ? '' : String(value)); }, [value]);
  const n = Number(text);
  const err = text === '' ? null : !Number.isInteger(n) ? 'Use a whole number.' : n < spec.min ? `At least ${spec.min}.` : spec.max !== undefined && n > spec.max ? `At most ${spec.max}.` : null;
  return (
    <div className="space-y-1">
      <span className="inline-flex items-center gap-2">
        <input type="number" inputMode="numeric" aria-label={label} disabled={disabled} min={spec.min} max={spec.max} step={1} value={text} placeholder="Not configured"
          onChange={(e) => { setText(e.target.value); const v = e.target.value; if (v === '') onChange(undefined); else if (Number.isInteger(Number(v))) onChange(Number(v)); }} className={cn(FIELD, 'w-40 tabular-nums')} />
        {spec.unit && <span className="text-sm text-fg-3">{spec.unit}{spec.max !== undefined ? ` · ${spec.min}–${spec.max}` : ` · ≥ ${spec.min}`}</span>}
      </span>
      {err && <Err>{err}</Err>}
    </div>
  );
}

function Text({ label, value, onChange, disabled, spec }: InputProps & { spec: Extract<InputKind, { kind: 'text' }> }) {
  const v = typeof value === 'string' ? value : '';
  const err = v ? spec.check(v) : null;
  return (
    <div className="space-y-1">
      <input aria-label={label} disabled={disabled} value={v} placeholder={spec.placeholder} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)} className={cn(FIELD, 'w-full max-w-md', spec.mono && 'font-mono')} />
      {err && <Err>{err}</Err>}
    </div>
  );
}

/** WCAG contrast ratio of two #RRGGBB colours. */
export function contrast(a: string, b: string): number | null {
  if (!RE.hex.test(a) || !RE.hex.test(b)) return null;
  const lum = (h: string) => { const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** Banner: show switch, single-line text (≤ 200), colours, HTTPS link, preview with contrast and the display name. */
function Banner({ value, onChange, disabled, read }: InputProps) {
  const b = isObj(value) ? value : {};
  const set = (k: string, v: unknown) => { const n: Dict = { ...b }; if (v === undefined || v === '') delete n[k]; else n[k] = v; onChange(Object.keys(n).length ? n : undefined); };
  const text = typeof b.text === 'string' ? b.text : '';
  return (
    <div className="space-y-2 rounded-ctl border border-line p-3">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={disabled} checked={b.enabled === true} onChange={(e) => set('enabled', e.target.checked ? true : false)} /> Show banner</label>
      <label className="block text-sm"><span className="text-fg-2">Text</span>
        <input disabled={disabled} value={text} maxLength={200} onChange={(e) => set('text', e.target.value.replace(/\n/g, ' '))} className={cn(FIELD, 'mt-1 w-full')} placeholder="Internal use only" />
        <span className="text-xs text-fg-3 tabular-nums">{text.length}/200</span>
      </label>
      <div className="flex flex-wrap gap-4">
        {(['backgroundColor', 'textColor'] as const).map((k) => {
          const v = typeof b[k] === 'string' ? (b[k] as string) : '';
          return (
            <label key={k} className="text-sm"><span className="text-fg-2">{k === 'backgroundColor' ? 'Background' : 'Text colour'}</span>
              <span className="mt-1 flex items-center gap-1.5">
                <input type="color" disabled={disabled} value={RE.hex.test(v) ? v : k === 'backgroundColor' ? '#F5F5F5' : '#000000'} onChange={(e) => set(k, e.target.value.toUpperCase())} aria-label={k} className="h-8 w-9 rounded border border-line" />
                <input disabled={disabled} value={v} onChange={(e) => set(k, e.target.value)} placeholder={k === 'backgroundColor' ? '#F5F5F5' : '#000000'} className={cn(FIELD, 'w-28 font-mono')} />
              </span>
              {v && !RE.hex.test(v) && <Err>Use #RRGGBB.</Err>}
            </label>
          );
        })}
        <label className="min-w-[240px] flex-1 text-sm"><span className="text-fg-2">Link (optional)</span>
          <input disabled={disabled} value={typeof b.linkUrl === 'string' ? b.linkUrl : ''} onChange={(e) => set('linkUrl', e.target.value)} placeholder="https://intranet.example.com/ai" className={cn(FIELD, 'mt-1 w-full font-mono')} />
          {typeof b.linkUrl === 'string' && b.linkUrl && !RE.https.test(b.linkUrl) && <Err>The link must be HTTPS.</Err>}
        </label>
      </div>
      {text && (() => {
        const bg = RE.hex.test(String(b.backgroundColor ?? '')) ? String(b.backgroundColor) : '#F5F5F5', fg = RE.hex.test(String(b.textColor ?? '')) ? String(b.textColor) : '#000000';
        const ratio = contrast(bg, fg); const name = read?.('desktop.deploymentDisplayName');
        return (
          <div className="space-y-1">
            <div className="rounded-ctl border border-line bg-[#FAFAFA] p-2" aria-label="Desktop preview">
              <div className="rounded px-3 py-1.5 text-sm" style={{ background: bg, color: fg }} aria-label="Banner preview">{text}{b.linkUrl ? ' ↗' : ''}</div>
              <div className="mt-3 text-xs text-[#555]">Sidebar footer and account menu: <b>{typeof name === 'string' && name ? name : 'Desktop\'s own provider label'}</b></div>
            </div>
            {ratio !== null && <p className={cn('text-xs', ratio >= 4.5 ? 'text-fg-3' : 'text-warn')}>Contrast {ratio.toFixed(1)}:1{ratio >= 4.5 ? ' ✓' : ' · below 4.5:1, hard to read'} · colours are used as-is in light and dark mode.</p>}
          </div>
        );
      })()}
      {text && b.enabled !== true && <Warn>Text is set but "Show banner" is off, so Desktop shows nothing.</Warn>}
    </div>
  );
}

/** Desktop tool approval: tool → ask | allow. */
function ToolPolicy({ value, onChange, disabled }: InputProps) {
  const m = isObj(value) ? (value as Record<string, string>) : {};
  const [tool, setTool] = useState('');
  const set = (k: string, v: string | undefined) => { const n = { ...m }; if (v === undefined) delete n[k]; else n[k] = v; onChange(Object.keys(n).length ? n : undefined); };
  return (
    <div className="space-y-1.5">
      {Object.keys(m).length > 0 && (
        <ul className="divide-y divide-line/60 rounded-ctl border border-line">
          {Object.entries(m).map(([k, v]) => (
            <li key={k} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span className="min-w-0 flex-1 font-mono">{k}</span>
              <select aria-label={`${k} approval`} disabled={disabled} value={v} onChange={(e) => set(k, e.target.value)} className={FIELD}><option value="ask">Ask before each call</option><option value="allow">Allow</option></select>
              <button type="button" className={BTN} disabled={disabled} onClick={() => set(k, undefined)} aria-label={`Remove ${k}`}><X size={12} /></button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-1.5">
        <select aria-label="Add tool" disabled={disabled} value={tool} onChange={(e) => setTool(e.target.value)} className={FIELD}>
          <option value="">Choose a tool…</option>
          {BUILTIN_TOOLS.filter((t) => !(t in m)).map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <button type="button" className={BTN} disabled={disabled || !tool} onClick={() => { set(tool, 'ask'); setTool(''); }}><Plus size={12} /> Add as Ask</button>
      </div>
    </div>
  );
}

/** Environment variables: name → value rows. Literal credentials are blocked; use ${VAR}. */
function Env({ value, onChange, disabled }: InputProps) {
  const env = isObj(value) ? (value as Record<string, string>) : {};
  const [k, setK] = useState(''); const [v, setV] = useState('');
  const set = (name: string, val: string | undefined) => { const n = { ...env }; if (val === undefined) delete n[name]; else n[name] = val; onChange(Object.keys(n).length ? n : undefined); };
  const kErr = k && !RE.envName.test(k) ? 'Use A–Z, 0–9 and _, starting with a letter or _.' : k && k in env ? 'Already set.' : null;
  return (
    <div className="space-y-1.5">
      {Object.keys(env).length > 0 && (
        <ul className="divide-y divide-line/60 rounded-ctl border border-line">
          {Object.entries(env).map(([name, val]) => (
            <li key={name} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span className="w-56 shrink-0 truncate font-mono">{name}</span>
              <input aria-label={`${name} value`} disabled={disabled} value={String(val)} onChange={(e) => set(name, e.target.value)} className={cn(FIELD, 'min-w-0 flex-1 font-mono')} />
              <button type="button" className={BTN} disabled={disabled} onClick={() => set(name, undefined)} aria-label={`Remove ${name}`}><X size={12} /></button>
              {looksLikeSecret(name, String(val)) && <span className="sr-only">looks like a credential</span>}
            </li>
          ))}
        </ul>
      )}
      {Object.entries(env).filter(([name, val]) => looksLikeSecret(name, String(val))).map(([name]) => <Err key={name}>{name} looks like a credential. Use a {'${VAR}'} reference and put the value in the gateway's secret env.</Err>)}
      <div className="flex gap-1.5">
        <input aria-label="New variable name" disabled={disabled} value={k} onChange={(e) => setK(e.target.value.toUpperCase())} placeholder="NAME" className={cn(FIELD, 'w-56 font-mono')} />
        <input aria-label="New variable value" disabled={disabled} value={v} onChange={(e) => setV(e.target.value)} placeholder="value or ${VAR}" className={cn(FIELD, 'min-w-0 flex-1 font-mono')} />
        <button type="button" className={BTN} disabled={disabled || !k || !!kErr} onClick={() => { set(k, v); setK(''); setV(''); }}><Plus size={12} /> Add</button>
      </div>
      {kErr && <Err>{kErr}</Err>}
    </div>
  );
}

function CostTag({ label, value, onChange, disabled }: InputProps) {
  const tag = costTagOf(value);
  const others = String(value ?? '').split(',').map((s) => s.trim()).filter((s) => s && !s.startsWith('team.id='));
  return (
    <div className="space-y-1">
      <span className="inline-flex items-center gap-2"><span className="font-mono text-sm text-fg-3">team.id=</span>
        <input aria-label={label} disabled={disabled} value={tag} onChange={(e) => onChange(withCostTag(value, e.target.value))} placeholder="platform" className={cn(FIELD, 'w-48 font-mono')} /></span>
      {tag && !RE.costTag.test(tag) && <Err>Letters, digits, ".", "_" and "-", up to 64 characters.</Err>}
      {others.length > 0 && <p className="text-xs text-fg-3">Other attributes kept as they are: <span className="font-mono">{others.join(',')}</span></p>}
    </div>
  );
}

function Flag1({ label, value, onChange, disabled }: InputProps) {
  return <Tri label={label} value={value === '1' ? true : value === '0' ? false : undefined} onChange={(v) => onChange(v === undefined ? undefined : v ? '1' : '0')} disabled={disabled} config={undefined as never} spec={{ kind: 'tri' }} />;
}

/** Validated JSON for structured settings, with an example to start from. */
export function JsonInput({ label, value, onChange, disabled, spec }: InputProps & { spec: Extract<InputKind, { kind: 'json' }> }) {
  const [text, setText] = useState(value === undefined ? '' : JSON.stringify(value, null, 2));
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setText(value === undefined ? '' : JSON.stringify(value, null, 2)); setErr(null); }, [JSON.stringify(value)]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = (t: string) => {
    if (!t.trim()) { setErr(null); onChange(undefined); return; }
    try {
      const v = JSON.parse(t);
      if (spec.shape === 'array' && !Array.isArray(v)) throw new Error('Expected a list: [ … ]');
      if (spec.shape === 'object' && (!v || typeof v !== 'object' || Array.isArray(v))) throw new Error('Expected an object: { … }');
      setErr(null); onChange(v);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="space-y-1">
      <textarea aria-label={label} disabled={disabled} value={text} rows={Math.min(14, Math.max(4, text.split('\n').length + 1))} onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.target.value)} spellCheck={false}
        placeholder={JSON.stringify(spec.example, null, 2)} className={cn(FIELD, 'w-full font-mono text-xs leading-5')} />
      <div className="flex items-center gap-3 text-xs text-fg-3">
        <span>Advanced · JSON, saved when you leave the field</span>
        {!text && <button type="button" className="text-accent" disabled={disabled} onClick={() => { const t = JSON.stringify(spec.example, null, 2); setText(t); }}>Start from the EXAMPLE</button>}
      </div>
      {err && <Err>Not saved: {err}</Err>}
    </div>
  );
}

export function ControlInput(props: InputProps & { spec: InputKind }) {
  const { spec } = props;
  switch (spec.kind) {
    case 'tri': return <Tri {...props} spec={spec} />;
    case 'disable': return <Tri {...props} value={props.value === 'disable' ? true : undefined} onChange={(v) => props.onChange(v === true ? 'disable' : undefined)} spec={{ kind: 'tri', on: 'Blocked', onHint: 'Writes "disable"' }} twoWay />;
    case 'models': return <Models {...props} />;
    case 'list': return <ListInput {...props} spec={spec} />;
    case 'rules': return <RuleList {...props} variant={spec.variant} suggestions={spec.suggestions} />;
    case 'enum': return <Enum {...props} spec={spec} />;
    case 'number': return <NumberIn {...props} spec={spec} />;
    case 'text': return <Text {...props} spec={spec} />;
    case 'banner': return <Banner {...props} />;
    case 'toolPolicy': return <ToolPolicy {...props} />;
    case 'env': return <Env {...props} />;
    case 'costTag': return <CostTag {...props} />;
    case 'flag1': return <Flag1 {...props} />;
    case 'json': return <JsonInput {...props} spec={spec} />;
    case 'mcp': return <McpServers {...props} client={spec.client} />;
    case 'marketplaces': return <Marketplaces {...props} />;
    case 'folders': return <WorkspaceFolders {...props} />;
    case 'sandboxPaths': return <SandboxPaths {...props} />;
    case 'hooks': return <Hooks {...props} />;
    case 'statusLine': return <StatusLine {...props} />;
  }
}
