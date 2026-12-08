// Permission rule builder: allow / ask / deny lists and Desktop disabled tools
// as rows of tool · scope in words · which client it reaches. Add / Edit opens a sheet: Tool → Scope (by tool) →
// Effect, with a live preview of the exact rule string. "Edit as text" keeps the plain list.
import { useState } from 'react';
import { Pencil, Plus, X } from 'lucide-react';
import { BUILTIN_TOOLS, desktopEquivalent, desktopRuleProblems, ruleProblem, type LintSeverity } from '@shared/policyEdit';
import { Seg, Sheet, cn } from '@/components/ui';
import { FIELD, ListInput, type InputProps } from './inputs';

export type RuleVariant = 'allow' | 'ask' | 'deny' | 'desktop';
type Effect = 'allow' | 'ask' | 'deny';
const LIST_KEY: Record<Effect, string> = { allow: 'cli.permissions.allow', ask: 'cli.permissions.ask', deny: 'cli.permissions.deny' };
const EFFECT_LABEL: Record<Effect, string> = { allow: 'Allow', ask: 'Ask', deny: 'Deny' };
const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
const PATH_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'NotebookEdit'];

export interface ParsedRule { tool: string; spec: string | undefined }
export const parseRule = (r: string): ParsedRule => { const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\((.*)\))?$/.exec(r.trim()); return m ? { tool: m[1], spec: m[2] } : { tool: r, spec: undefined }; };
export const buildRule = (tool: string, spec: string | undefined) => (spec === undefined ? tool : `${tool}(${spec})`);

/** Path anchors Claude Code understands (permissions reference). */
const ANCHORS: Array<{ id: string; label: string; words: string }> = [
  { id: './', label: 'Project (./)', words: 'in the project' },
  { id: '~/', label: 'Home (~/)', words: 'in the home folder' },
  { id: '//', label: 'Absolute (//)', words: 'anywhere on the machine' },
  { id: '/', label: 'Settings folder (/)', words: 'relative to the settings file' },
];
function splitPath(spec: string): { anchor: string; glob: string } {
  for (const a of ['//', '~/', './', '/']) if (spec.startsWith(a)) return { anchor: a, glob: spec.slice(a.length) };
  return { anchor: './', glob: spec }; // bare globs like **/.env are project-relative
}

/** The scope of a rule in plain words. */
export function scopeWords(r: ParsedRule): string {
  if (r.spec === undefined) return 'whole tool';
  if (r.tool === 'Bash') return `commands matching ${r.spec}`;
  if (r.tool === 'WebFetch' && r.spec.startsWith('domain:')) return `pages on ${r.spec.slice(7)}`;
  if (PATH_TOOLS.includes(r.tool)) { const p = splitPath(r.spec); return `${p.glob || 'everything'} ${ANCHORS.find((a) => a.id === p.anchor)?.words ?? ''}`.trim(); }
  return r.spec;
}
/** Which client a rule reaches. Bare names in Claude Code's deny list also disable the tool in Desktop. */
export function reaches(variant: RuleVariant, r: ParsedRule): string {
  if (variant === 'desktop') return 'Claude Desktop';
  return variant === 'deny' && r.spec === undefined && !r.tool.startsWith('mcp__') ? 'Code + Desktop' : 'Claude Code';
}
const problemsFor = (variant: RuleVariant, rule: string): Array<{ severity: LintSeverity; message: string }> =>
  variant === 'desktop' ? desktopRuleProblems(rule) : (() => { const p = ruleProblem(rule); return p ? [p] : []; })();

/* ---------- the sheet ---------- */

interface SheetState { index: number | null; tool: string; mcp: string; scoped: boolean; text: string; anchor: string; effect: Effect }
function stateFrom(rule: string | null, index: number | null, variant: RuleVariant): SheetState {
  const effect: Effect = variant === 'desktop' ? 'deny' : variant;
  if (!rule) return { index, tool: 'Read', mcp: '', scoped: true, text: '', anchor: './', effect };
  const r = parseRule(rule);
  const mcp = r.tool.startsWith('mcp__');
  const s: SheetState = { index, tool: mcp ? 'mcp' : r.tool, mcp: mcp ? r.tool : '', scoped: r.spec !== undefined, text: '', anchor: './', effect };
  if (r.spec !== undefined) {
    if (PATH_TOOLS.includes(r.tool)) { const p = splitPath(r.spec); s.anchor = p.anchor; s.text = p.glob; }
    else if (r.tool === 'WebFetch' && r.spec.startsWith('domain:')) s.text = r.spec.slice(7);
    else s.text = r.spec;
  }
  return s;
}
function ruleFrom(s: SheetState): string {
  const tool = s.tool === 'mcp' ? s.mcp.trim() : s.tool;
  if (!s.scoped || s.tool === 'mcp') return tool;
  if (PATH_TOOLS.includes(tool)) return buildRule(tool, `${s.anchor}${s.text.trim()}`);
  if (tool === 'WebFetch') return buildRule(tool, `domain:${s.text.trim()}`);
  return buildRule(tool, s.text.trim());
}

function RuleSheet({ variant, initial, onSave, onClose }: { variant: RuleVariant; initial: SheetState; onSave: (rule: string, effect: Effect, alsoDesktop: string | null) => void; onClose: () => void }) {
  const [s, setS] = useState<SheetState>(initial);
  const [alsoDesktop, setAlsoDesktop] = useState(true);
  const set = (p: Partial<SheetState>) => setS((x) => ({ ...x, ...p }));
  const tool = s.tool === 'mcp' ? s.mcp.trim() : s.tool;
  const canScope = s.tool !== 'mcp' && !(variant === 'desktop' && (tool === 'WebSearch' || tool === 'WebFetch'));
  const rule = ruleFrom({ ...s, scoped: s.scoped && canScope });
  const parsed = parseRule(rule);
  const empty = (s.tool === 'mcp' && !s.mcp.trim()) || (s.scoped && canScope && !s.text.trim());
  const problems = empty ? [] : problemsFor(variant, rule);
  const blocking = empty || problems.some((p) => p.severity === 'error') || (s.tool === 'mcp' && !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_*-]+$/.test(s.mcp.trim()));
  const eq = variant !== 'desktop' && s.effect === 'deny' ? desktopEquivalent(rule) : null;
  const title = variant === 'desktop' ? 'Desktop disabled tool' : 'Permission rule';
  return (
    <Sheet open onClose={onClose} title={`${initial.index === null ? 'Add' : 'Edit'} ${title.toLowerCase()}`}>
      <div className="space-y-4 text-sm">
        <div>
          <div className="mb-1 text-xs font-medium text-fg-3">1 · Tool</div>
          <select aria-label="Tool" value={s.tool} onChange={(e) => set({ tool: e.target.value })} className={cn(FIELD, 'w-full')}>
            {BUILTIN_TOOLS.map((t) => <option key={t} value={t}>{t}</option>)}
            {variant !== 'desktop' && <option value="mcp">An MCP tool (mcp__server__tool)…</option>}
          </select>
          {s.tool === 'mcp' && <input aria-label="MCP tool name" value={s.mcp} onChange={(e) => set({ mcp: e.target.value })} placeholder="mcp__docs__search" className={cn(FIELD, 'mt-2 w-full font-mono')} />}
        </div>
        <div>
          <div className="mb-1 text-xs font-medium text-fg-3">2 · Scope</div>
          {canScope ? (
            <>
              <Seg<'whole' | 'some'> ariaLabel="Scope" value={s.scoped ? 'some' : 'whole'} onChange={(v) => set({ scoped: v === 'some' })}
                options={[{ id: 'whole', label: 'Whole tool' }, { id: 'some', label: PATH_TOOLS.includes(tool) ? 'Some files' : tool === 'Bash' ? 'Some commands' : tool === 'WebFetch' ? 'Some sites' : 'Limit it' }]} />
              {s.scoped && (
                PATH_TOOLS.includes(tool) ? (
                  <div className="mt-2 grid grid-cols-[170px_minmax(0,1fr)] gap-2">
                    <select aria-label="Path anchor" value={s.anchor} onChange={(e) => set({ anchor: e.target.value })} className={FIELD}>{ANCHORS.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select>
                    <input aria-label="Path pattern" value={s.text} onChange={(e) => set({ text: e.target.value })} placeholder="**/.env" className={cn(FIELD, 'font-mono')} />
                    <p className="col-span-2 text-xs text-fg-3"><span className="font-mono">**</span> matches any depth. {variant === 'desktop' ? 'Desktop needs // for absolute paths; relative ones only cover a Code session\'s project folder.' : ''}</p>
                  </div>
                ) : tool === 'WebFetch' ? (
                  <input aria-label="Domain" value={s.text} onChange={(e) => set({ text: e.target.value })} placeholder="example.com" className={cn(FIELD, 'mt-2 w-full font-mono')} />
                ) : (
                  <input aria-label={tool === 'Bash' ? 'Command pattern' : 'Scope'} value={s.text} onChange={(e) => set({ text: e.target.value })} placeholder={tool === 'Bash' ? 'npm run *' : 'param:value'} className={cn(FIELD, 'mt-2 w-full font-mono')} />
                )
              )}
            </>
          ) : <p className="text-fg-3">{s.tool === 'mcp' ? 'MCP tools take no scope.' : `${tool} takes the bare name in Desktop.`}</p>}
        </div>
        <div>
          <div className="mb-1 text-xs font-medium text-fg-3">3 · Effect</div>
          {variant === 'desktop' ? <p className="text-fg-2">Disabled in Desktop</p>
            : <Seg<Effect> ariaLabel="Effect" value={s.effect} onChange={(v) => set({ effect: v })} options={(['allow', 'ask', 'deny'] as Effect[]).map((e) => ({ id: e, label: EFFECT_LABEL[e] }))} />}
        </div>
        <div>
          <div className="mb-1 text-xs font-medium text-fg-3">Preview</div>
          <div className="rounded-ctl border border-line px-3 py-2">
            <div className="font-mono text-sm text-fg">{empty ? '…' : rule}</div>
            {!empty && <div className="mt-1 text-xs text-fg-3">
              {variant === 'desktop' ? `Claude Desktop: ${tool} ${parsed.spec === undefined ? 'is turned off' : `is blocked for ${scopeWords(parsed)}`}.`
                : <>Claude Code: {s.effect === 'allow' ? 'runs without asking' : s.effect === 'ask' ? 'always asks first' : 'blocked'} for {scopeWords(parsed)}. Claude Desktop: {s.effect === 'deny' && parsed.spec === undefined && s.tool !== 'mcp' ? 'the tool is turned off too.' : 'not applied (only bare denies reach Desktop).'}</>}
            </div>}
          </div>
          {problems.map((p, k) => <p key={k} role={p.severity === 'error' ? 'alert' : undefined} className={cn('mt-1 text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>)}
          {eq && <label className="mt-2 flex items-center gap-2 text-xs text-fg-2"><input type="checkbox" checked={alsoDesktop} onChange={(e) => setAlsoDesktop(e.target.checked)} /> Also block in Desktop as <span className="font-mono">{eq}</span></label>}
        </div>
        <div className="flex justify-end gap-2 border-t border-line pt-3">
          <button type="button" className={BTN} onClick={onClose}>Cancel</button>
          <button type="button" disabled={blocking} onClick={() => onSave(rule, s.effect, eq && alsoDesktop ? eq : null)} className="rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50">{initial.index === null ? 'Add rule' : 'Save rule'}</button>
        </div>
      </div>
    </Sheet>
  );
}

/* ---------- the list ---------- */

export function RuleList(props: InputProps & { variant: RuleVariant; suggestions?: string[] }) {
  const { label, value, onChange, disabled, variant, policy, patch } = props;
  const items = Array.isArray(value) ? (value as unknown[]).map(String) : [];
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [asText, setAsText] = useState(false);
  const desktopList = (() => { const d = policy?.desktop; const v = d && typeof d === 'object' ? (d as Record<string, unknown>).disabledBuiltinTools : undefined; return Array.isArray(v) ? v.map(String) : []; })();
  const servesDesktop = policy?.desktop != null;
  const missingDesktop = variant === 'deny' ? items.map((r) => desktopEquivalent(r)).filter((x): x is string => !!x && !desktopList.includes(x)) : [];

  const save = (rule: string, effect: Effect, alsoDesktop: string | null) => {
    const idx = sheet?.index ?? null;
    const here = variant === 'desktop' || effect === variant;
    const nextHere = here ? (idx === null ? [...items.filter((x) => x !== rule), rule] : items.map((x, i) => (i === idx ? rule : x))) : items.filter((_, i) => i !== idx);
    const changes: Array<[string, unknown]> = [[props.controlKey ?? '', nextHere.length ? nextHere : undefined]];
    if (!here) {
      const other = LIST_KEY[effect];
      const cur = props.read?.(other); const list = Array.isArray(cur) ? cur.map(String) : [];
      changes.push([other, list.includes(rule) ? list : [...list, rule]]);
    }
    if (alsoDesktop && servesDesktop && !desktopList.includes(alsoDesktop)) changes.push(['desktop.disabledBuiltinTools', [...desktopList, alsoDesktop]]);
    if (patch && props.controlKey) patch(changes); else onChange(nextHere.length ? nextHere : undefined);
    setSheet(null);
  };

  if (asText) {
    return (
      <div className="space-y-1">
        <ListInput {...props} spec={{ kind: 'list', placeholder: variant === 'desktop' ? 'Tool, or scoped rule like Read(//**/.env)' : 'Tool or Tool(scope)', check: (r) => problemsFor(variant, r).find((p) => p.severity === 'error')?.message ?? null, warnEach: (r) => problemsFor(variant, r).find((p) => p.severity === 'warning')?.message ?? null, suggestions: props.suggestions }} />
        <button type="button" className="text-xs text-accent" onClick={() => setAsText(false)}>Edit as rows</button>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {items.length > 0 ? (
        <div className="overflow-hidden rounded-ctl border border-line">
          <table className="w-full text-sm" aria-label={label}>
            <thead className="bg-panel-2 text-xs text-fg-3"><tr><th className="px-3 py-1.5 text-left font-medium">Tool</th><th className="px-3 py-1.5 text-left font-medium">Scope</th><th className="px-3 py-1.5 text-left font-medium">Reaches</th><th className="w-20" /></tr></thead>
            <tbody>
              {items.map((r, i) => {
                const p = parseRule(r); const probs = problemsFor(variant, r);
                return (
                  <tr key={`${r}-${i}`} className="border-t border-line/60 align-top">
                    <td className="px-3 py-1.5"><span className="font-mono">{p.tool}</span></td>
                    <td className="px-3 py-1.5 text-fg-2">
                      {p.spec !== undefined && !scopeWords(p).includes(p.spec) && <><span className="font-mono text-fg">{p.spec}</span> · </>}<span className="text-fg-2">{scopeWords(p)}</span>
                      {probs.map((x, k) => <div key={k} className={cn('text-xs', x.severity === 'error' ? 'text-bad' : 'text-warn')}>{x.message}</div>)}
                    </td>
                    <td className="px-3 py-1.5 text-xs text-fg-2">{reaches(variant, p)}</td>
                    <td className="px-2 py-1 text-right">
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => setSheet(stateFrom(r, i, variant))} aria-label={`Edit ${r}`}><Pencil size={13} /></button>
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => onChange(items.length > 1 ? items.filter((_, j) => j !== i) : undefined)} aria-label={`Remove ${r}`}><X size={13} /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : Array.isArray(value) ? <p className="text-xs text-fg-3">Empty list. It's still written; remove the setting to fall back to the default.</p> : null}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={BTN} disabled={disabled} onClick={() => setSheet(stateFrom(null, null, variant))}><Plus size={12} /> Add rule</button>
        <span className="text-xs text-fg-3">{variant === 'allow' ? 'Replaces the base list in group policies.' : variant === 'desktop' ? 'Adds to the base list in group policies.' : 'Adds to the base list in group policies.'}{variant === 'deny' ? ' Deny always beats allow.' : ''}</span>
        <button type="button" className="ml-auto text-xs text-accent" onClick={() => setAsText(true)}>Edit as text</button>
      </div>
      {missingDesktop.length > 0 && (
        <div className="rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2 text-xs text-fg-2">
          Scoped rules don't reach Desktop.{' '}
          {servesDesktop && patch
            ? <button type="button" className="text-accent" disabled={disabled} onClick={() => patch([['desktop.disabledBuiltinTools', [...desktopList, ...missingDesktop]]])}>Also block in Desktop</button>
            : <span>This policy doesn't serve Desktop, so there's nothing to add there.</span>}
          {servesDesktop && <> adds <span className="font-mono">{missingDesktop.join(', ')}</span> to Desktop disabled tools.</>}
        </div>
      )}
      {sheet && <RuleSheet variant={variant} initial={sheet} onSave={save} onClose={() => setSheet(null)} />}
    </div>
  );
}
