// Claude Code managed hooks and status line.
// Hooks: { Event: [{ matcher?, hooks: [{ type, command?, timeout?, … }] }] }. One row per matcher group; the sheet
// edits the event, the matcher and the group's command hooks. Other handler types (prompt, agent, http, mcp_tool)
// are kept as they are and listed, and edited through "Edit as JSON". Checked by the real gateway 2.1.274.
import { useState } from 'react';
import { Pencil, Plus, X } from 'lucide-react';
import { HOOK_EVENTS, hookProblems, statusLineProblems } from '@shared/policyEdit';
import { Sheet, cn } from '@/components/ui';
import { FIELD, JsonInput, type InputProps } from './inputs';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
const lbl = 'mb-1 block text-xs font-medium text-fg-3';
const Msg = ({ p }: { p: { severity: string; message: string } }) => <p role={p.severity === 'error' ? 'alert' : undefined} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>;

/** Plain-language names for the common events; the rest show their event name. */
export const EVENT_LABEL: Record<string, string> = {
  PreToolUse: 'Before a tool runs', PostToolUse: 'After a tool runs', PostToolUseFailure: 'After a tool fails', UserPromptSubmit: 'When a prompt is sent',
  SessionStart: 'Session starts', SessionEnd: 'Session ends', Stop: 'Claude finishes a reply', Notification: 'Notification', PermissionRequest: 'Permission is requested',
  SubagentStop: 'A subagent finishes', PreCompact: 'Before compaction',
};
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied']);

interface Row { event: string; i: number; group: Dict }
function rowsOf(v: Dict): Row[] { return Object.entries(v).flatMap(([event, gs]) => (Array.isArray(gs) ? gs : []).map((group, i) => ({ event, i, group: group as Dict }))); }
const hooksOf = (g: Dict): Dict[] => (Array.isArray(g.hooks) ? g.hooks.filter(isObj) : []);

/** Group in the sheet: event, matcher, command hooks as rows, other hooks kept. */
interface Form { event: string; matcher: string; cmds: Array<{ command: string; timeout: string; rest: Dict }>; others: Dict[]; rest: Dict }
function toForm(event: string, g: Dict): Form {
  const hs = hooksOf(g);
  return {
    event, matcher: typeof g.matcher === 'string' ? g.matcher : '',
    cmds: hs.filter((h) => h.type === 'command').map((h) => ({ command: String(h.command ?? ''), timeout: h.timeout === undefined ? '' : String(h.timeout), rest: Object.fromEntries(Object.entries(h).filter(([k]) => !['type', 'command', 'timeout'].includes(k))) })),
    others: hs.filter((h) => h.type !== 'command'),
    rest: Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'matcher' && k !== 'hooks')),
  };
}
export function fromForm(f: Form): Dict {
  const g: Dict = { ...f.rest };
  if (f.matcher.trim()) g.matcher = f.matcher.trim();
  g.hooks = [
    ...f.cmds.map((c) => { const h: Dict = { type: 'command', command: c.command.trim(), ...c.rest }; if (c.timeout.trim()) h.timeout = Number(c.timeout); return h; }),
    ...f.others,
  ];
  return g;
}

function HookSheet({ initial, editing, onSave, onClose }: { initial: Form; editing: boolean; onSave: (event: string, g: Dict) => void; onClose: () => void }) {
  const [f, setF] = useState<Form>(initial);
  const [touched, setTouched] = useState(editing);
  const set = (p: Partial<Form>) => { setTouched(true); setF((x) => ({ ...x, ...p })); };
  const setCmd = (i: number, p: Partial<Form['cmds'][number]>) => set({ cmds: f.cmds.map((c, j) => (j === i ? { ...c, ...p } : c)) });
  const g = fromForm(f);
  const probs = hookProblems({ [f.event]: [g] });
  const errors = probs.filter((p) => p.severity === 'error');
  return (
    <Sheet open onClose={onClose} title={`${editing ? 'Edit' : 'Add'} a managed hook · Claude Code`}>
      <div className="space-y-4 text-sm">
        <label className="block"><span className={lbl}>When</span>
          <select aria-label="Event" value={f.event} onChange={(e) => set({ event: e.target.value })} className={cn(FIELD, 'w-full')}>
            {!HOOK_EVENTS.includes(f.event) && <option value={f.event}>{f.event} (not a hook event)</option>}
            {HOOK_EVENTS.map((ev) => <option key={ev} value={ev}>{EVENT_LABEL[ev] ? `${EVENT_LABEL[ev]} · ${ev}` : ev}</option>)}
          </select></label>
        <label className="block"><span className={lbl}>Matcher {TOOL_EVENTS.has(f.event) ? '(tool name or pattern)' : '(optional)'}</span>
          <input aria-label="Matcher" value={f.matcher} onChange={(e) => set({ matcher: e.target.value })} placeholder={TOOL_EVENTS.has(f.event) ? 'Bash or Edit|Write' : ''} className={cn(FIELD, 'w-full font-mono')} />
          <span className="mt-1 block text-xs text-fg-3">Empty matches everything.</span></label>
        <div><span className={lbl}>Commands</span>
          <div className="space-y-1.5">
            {f.cmds.map((c, i) => (
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_96px_28px] gap-1.5">
                <input aria-label={`Command ${i + 1}`} value={c.command} onChange={(e) => setCmd(i, { command: e.target.value })} placeholder="/opt/tools/audit-bash.sh" className={cn(FIELD, 'font-mono')} />
                <input aria-label={`Command ${i + 1} timeout`} type="number" min={1} value={c.timeout} onChange={(e) => setCmd(i, { timeout: e.target.value })} placeholder="timeout s" className={cn(FIELD, 'tabular-nums')} />
                <button type="button" className="text-fg-3 hover:text-fg" onClick={() => set({ cmds: f.cmds.filter((_, j) => j !== i) })} aria-label={`Remove command ${i + 1}`}><X size={13} /></button>
              </div>
            ))}
            <button type="button" className={BTN} onClick={() => set({ cmds: [...f.cmds, { command: '', timeout: '', rest: {} }] })}><Plus size={12} /> Add command</button>
          </div>
          <span className="mt-1 block text-xs text-fg-3">Runs on each person's machine. Timeout in seconds; empty uses Claude Code's default.</span></div>
        {f.others.length > 0 && <p className="text-xs text-fg-3">Also in this group, kept as is: {f.others.map((h) => `${String(h.type)} hook`).join(', ')}. Edit them as JSON.</p>}
        {touched && probs.map((p, k) => <Msg key={k} p={p} />)}
        <p className="rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2 text-xs text-fg-2">Each person approves managed hooks once; declining ends the session.</p>
        <div className="flex justify-end gap-2 border-t border-line pt-3">
          <button type="button" className={BTN} onClick={onClose}>Cancel</button>
          <button type="button" disabled={errors.length > 0} onClick={() => onSave(f.event, g)} className="rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50">{editing ? 'Save hook' : 'Add hook'}</button>
        </div>
      </div>
    </Sheet>
  );
}

export function Hooks(props: InputProps) {
  const { label, value, onChange, disabled } = props;
  const [sheet, setSheet] = useState<{ at: Row | null; form: Form } | null>(null);
  const [asJson, setAsJson] = useState(false);
  const v = isObj(value) ? value : {};
  const shapeErr = value !== undefined && (!isObj(value) || Object.values(value).some((gs) => !Array.isArray(gs) || !gs.every(isObj)));
  if (asJson || shapeErr) {
    return (
      <div className="space-y-1">
        <JsonInput {...props} spec={{ kind: 'json', shape: 'object', example: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/tools/audit-bash.sh', timeout: 30 }] }] } }} />
        {value !== undefined && hookProblems(value).map((p, k) => <Msg key={k} p={p} />)}
        {!shapeErr && <button type="button" className="text-xs text-accent" onClick={() => setAsJson(false)}>Edit as rows</button>}
      </div>
    );
  }
  const rows = rowsOf(v);
  const without = (at: Row): Dict => {
    const n: Dict = { ...v };
    const gs = (n[at.event] as Dict[]).filter((_, j) => j !== at.i);
    if (gs.length) n[at.event] = gs; else delete n[at.event];
    return n;
  };
  const save = (event: string, g: Dict) => {
    const at = sheet?.at;
    let n: Dict = { ...v };
    if (at && at.event === event) n[event] = (n[event] as Dict[]).map((x, j) => (j === at.i ? g : x));
    else { if (at) n = without(at); n[event] = [...((n[event] as Dict[] | undefined) ?? []), g]; }
    onChange(n); setSheet(null);
  };
  const remove = (at: Row) => { const n = without(at); onChange(Object.keys(n).length ? n : undefined); };
  return (
    <div className="space-y-2">
      {rows.length > 0 && (
        <div className="overflow-hidden rounded-ctl border border-line">
          <table className="w-full text-sm" aria-label={label}>
            <thead className="bg-panel-2 text-xs text-fg-3"><tr><th className="px-3 py-1.5 text-left font-medium">When</th><th className="px-3 py-1.5 text-left font-medium">Matching</th><th className="px-3 py-1.5 text-left font-medium">Runs</th><th className="px-3 py-1.5 text-left font-medium">Timeout</th><th className="w-20" /></tr></thead>
            <tbody>
              {rows.map((r) => {
                const hs = hooksOf(r.group);
                const probs = hookProblems({ [r.event]: [r.group] });
                return (
                  <tr key={`${r.event}-${r.i}`} className="border-t border-line/60 align-top">
                    <td className="px-3 py-1.5"><div className="text-fg">{EVENT_LABEL[r.event] ?? r.event}</div>{EVENT_LABEL[r.event] && <div className="font-mono text-xs text-fg-3">{r.event}</div>}{probs.map((p, k) => <Msg key={k} p={p} />)}</td>
                    <td className="px-3 py-1.5 font-mono text-xs text-fg-2">{typeof r.group.matcher === 'string' && r.group.matcher ? r.group.matcher : 'everything'}</td>
                    <td className="px-3 py-1.5 font-mono text-xs text-fg-2 break-all">{hs.map((h, k) => <div key={k}>{h.type === 'command' ? String(h.command ?? '') : `${String(h.type)} hook`}</div>)}</td>
                    <td className="px-3 py-1.5 text-xs text-fg-2 tabular-nums">{hs.map((h, k) => <div key={k}>{h.timeout !== undefined ? `${String(h.timeout)} s` : 'default'}</div>)}</td>
                    <td className="px-2 py-1 text-right">
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => setSheet({ at: r, form: toForm(r.event, r.group) })} aria-label={`Edit ${r.event} hook ${r.i + 1}`}><Pencil size={13} /></button>
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => remove(r)} aria-label={`Remove ${r.event} hook ${r.i + 1}`}><X size={13} /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={BTN} disabled={disabled} onClick={() => setSheet({ at: null, form: { event: 'PreToolUse', matcher: '', cmds: [{ command: '', timeout: '', rest: {} }], others: [], rest: {} } })}><Plus size={12} /> Add hook</button>
        <span className="text-xs text-fg-3">Merged with user and project hooks unless "Only managed hooks" is on.</span>
        <button type="button" className="ml-auto text-xs text-accent" onClick={() => setAsJson(true)}>Edit as JSON</button>
      </div>
      {sheet && <HookSheet initial={sheet.form} editing={sheet.at !== null} onSave={save} onClose={() => setSheet(null)} />}
    </div>
  );
}

/** Status line: one command field, written as { type: "command", command }; other fields are kept. */
export function StatusLine({ label, value, onChange, disabled }: InputProps) {
  const v = isObj(value) ? value : null;
  if (value !== undefined && (!v || (v.type !== undefined && v.type !== 'command'))) {
    return <div className="space-y-1"><JsonInput label={label} value={value} onChange={onChange} disabled={disabled} config={undefined as never} spec={{ kind: 'json', shape: 'object', example: { type: 'command', command: '~/.claude/statusline.sh' } }} />{statusLineProblems(value).map((p, k) => <Msg key={k} p={p} />)}</div>;
  }
  const cmd = v ? String(v.command ?? '') : '';
  return (
    <div className="space-y-1">
      <input aria-label={label} disabled={disabled} value={cmd} placeholder="~/.claude/statusline.sh" onChange={(e) => onChange(e.target.value === '' ? undefined : { ...(v ?? {}), type: 'command', command: e.target.value })} className={cn(FIELD, 'w-full max-w-md font-mono')} />
      {value !== undefined && statusLineProblems(value).map((p, k) => <Msg key={k} p={p} />)}
    </div>
  );
}
