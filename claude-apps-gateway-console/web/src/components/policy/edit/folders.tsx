// Desktop workspace folders and Claude Code sandbox paths as rows.
// Folder entries are a bare path or { path, mode, isDefaultSelected }; a bare path stays bare until a mode or
// "pre-selected" is set. Sandbox paths flatten { allowWrite, denyWrite, denyRead, allowRead } into path + rule rows;
// other keys under sandbox.filesystem are kept. Both checked by the real gateway 2.1.274.
import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { FOLDER_VARS, SANDBOX_PATH_LISTS, folderProblems, sandboxPathProblems } from '@shared/policyEdit';
import { cn } from '@/components/ui';
import { FIELD, JsonInput, type InputProps } from './inputs';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
const Msg = ({ p }: { p: { severity: string; message: string } }) => <p role={p.severity === 'error' ? 'alert' : undefined} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>;
const EMPTY_WARNING = /allows no folder at all/;

/* ---------- Desktop workspace folders ---------- */

export function WorkspaceFolders(props: InputProps) {
  const { label, value, onChange, disabled } = props;
  const [draft, setDraft] = useState('');
  const [asJson, setAsJson] = useState(false);
  const shapeErr = value !== undefined && !Array.isArray(value);
  const list = Array.isArray(value) ? value : [];
  if (asJson || shapeErr || list.some((e) => typeof e !== 'string' && !isObj(e))) {
    return (
      <div className="space-y-1">
        <JsonInput {...props} spec={{ kind: 'json', shape: 'array', example: [{ path: '~/Projects', mode: 'rw', isDefaultSelected: true }] }} />
        {value !== undefined && folderProblems(value).map((p, k) => <Msg key={k} p={p} />)}
        {!shapeErr && <button type="button" className="text-xs text-accent" onClick={() => setAsJson(false)}>Edit as rows</button>}
      </div>
    );
  }
  const rows = list.map((e) => (typeof e === 'string' ? { path: e } : (e as Dict)));
  // A row written back: bare string when it only has a path and started as one.
  const put = (i: number, patch: Dict) => onChange(list.map((e, j) => {
    if (j !== i) return e;
    const n: Dict = { ...rows[i], ...patch };
    for (const k of Object.keys(n)) if (n[k] === undefined) delete n[k];
    return typeof e === 'string' && Object.keys(n).length === 1 ? n.path : n;
  }));
  const add = () => { const p = draft.trim(); if (!p) return; onChange([...list, { path: p }]); setDraft(''); };
  const draftProblems = draft.trim() ? folderProblems([{ path: draft.trim() }]) : [];
  return (
    <div className="space-y-2">
      {rows.length > 0 && (
        <div className="overflow-hidden rounded-ctl border border-line">
          <table className="w-full text-sm" aria-label={label}>
            <thead className="bg-panel-2 text-xs text-fg-3"><tr><th className="px-3 py-1.5 text-left font-medium">Folder</th><th className="px-3 py-1.5 text-left font-medium">Access</th><th className="px-3 py-1.5 text-left font-medium">Pre-selected</th><th className="w-10" /></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} className="border-t border-line/60 align-top">
                  <td className="px-3 py-1.5">
                    <input aria-label={`Folder ${i + 1} path`} disabled={disabled} value={String(r.path ?? '')} onChange={(e) => put(i, { path: e.target.value })} className={cn(FIELD, 'w-full font-mono')} />
                    {folderProblems([r]).map((p, k) => <Msg key={k} p={p} />)}
                  </td>
                  <td className="px-3 py-1.5">
                    <select aria-label={`Folder ${i + 1} access`} disabled={disabled} value={r.mode === undefined ? '' : String(r.mode)} onChange={(e) => put(i, { mode: e.target.value || undefined })} className={FIELD}>
                      <option value="">Not set</option><option value="rw">Read + write</option><option value="ro">Read only</option>
                      {r.mode !== undefined && r.mode !== 'rw' && r.mode !== 'ro' && <option value={String(r.mode)}>{String(r.mode)}</option>}
                    </select>
                  </td>
                  <td className="px-3 py-1.5"><input type="checkbox" aria-label={`Folder ${i + 1} pre-selected`} disabled={disabled} checked={r.isDefaultSelected === true} onChange={(e) => put(i, { isDefaultSelected: e.target.checked ? true : undefined })} /></td>
                  <td className="px-2 py-1.5 text-right"><button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => onChange(list.filter((_, j) => j !== i))} aria-label={`Remove folder ${i + 1}`}><X size={13} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {Array.isArray(value) && folderProblems(value).filter((p) => EMPTY_WARNING.test(p.message)).map((p, k) => <Msg key={k} p={p} />)}
      <div className="flex gap-1.5">
        <input aria-label={`Add to ${label}`} disabled={disabled} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} placeholder="~/Projects or %OneDriveCommercial%\Documents" className={cn(FIELD, 'min-w-0 flex-1 font-mono')} />
        <button type="button" className={BTN} disabled={disabled || !draft.trim() || draftProblems.some((p) => p.severity === 'error')} onClick={add}><Plus size={12} /> Add folder</button>
      </div>
      {draftProblems.map((p, k) => <Msg key={k} p={p} />)}
      <div className="flex flex-wrap items-center gap-3 text-xs text-fg-3">
        <span>Absolute paths, ~, or {FOLDER_VARS.join(' ')}. Cowork and Code sessions can only open these folders.</span>
        <button type="button" className="ml-auto text-accent" onClick={() => setAsJson(true)}>Edit as JSON</button>
      </div>
    </div>
  );
}

/* ---------- Claude Code sandbox paths ---------- */

const RULE_LABEL: Record<string, string> = { allowWrite: 'Allow write', denyWrite: 'Deny write', denyRead: 'Deny read', allowRead: 'Allow read' };

export function SandboxPaths(props: InputProps) {
  const { label, value, onChange, disabled } = props;
  const [draft, setDraft] = useState('');
  const [rule, setRule] = useState('allowWrite');
  const [asJson, setAsJson] = useState(false);
  const fs = isObj(value) ? value : {};
  const listsOk = SANDBOX_PATH_LISTS.every((k) => fs[k] === undefined || (Array.isArray(fs[k]) && (fs[k] as unknown[]).every((x) => typeof x === 'string')));
  if (asJson || (value !== undefined && !isObj(value)) || !listsOk) {
    return (
      <div className="space-y-1">
        <JsonInput {...props} spec={{ kind: 'json', shape: 'object', example: { allowWrite: ['./build'], denyRead: ['~/.ssh'] } }} />
        {value !== undefined && sandboxPathProblems(value).map((p, k) => <Msg key={k} p={p} />)}
        {isObj(value) && listsOk && <button type="button" className="text-xs text-accent" onClick={() => setAsJson(false)}>Edit as rows</button>}
      </div>
    );
  }
  const rows = SANDBOX_PATH_LISTS.flatMap((k) => ((fs[k] as string[] | undefined) ?? []).map((path) => ({ list: k, path })));
  const write = (next: Array<{ list: string; path: string }>) => {
    const n: Dict = Object.fromEntries(Object.entries(fs).filter(([k]) => !SANDBOX_PATH_LISTS.includes(k)));
    for (const k of SANDBOX_PATH_LISTS) { const ps = next.filter((r) => r.list === k).map((r) => r.path); if (ps.length) n[k] = ps; }
    onChange(Object.keys(n).length ? n : undefined);
  };
  const p = draft.trim();
  const dup = rows.some((r) => r.list === rule && r.path === p);
  const add = () => { if (!p || dup) return; write([...rows, { list: rule, path: p }]); setDraft(''); };
  const other = Object.keys(fs).filter((k) => !SANDBOX_PATH_LISTS.includes(k));
  return (
    <div className="space-y-2">
      {rows.length > 0 && (
        <div className="overflow-hidden rounded-ctl border border-line">
          <table className="w-full text-sm" aria-label={label}>
            <thead className="bg-panel-2 text-xs text-fg-3"><tr><th className="px-3 py-1.5 text-left font-medium">Path</th><th className="px-3 py-1.5 text-left font-medium">Rule</th><th className="w-10" /></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.list}-${r.path}-${i}`} className="border-t border-line/60 align-top">
                  <td className="px-3 py-1.5 font-mono text-xs text-fg">{r.path}{sandboxPathProblems({ [r.list]: [r.path] }).map((m, k) => <Msg key={k} p={m} />)}</td>
                  <td className="px-3 py-1.5">
                    <select aria-label={`${r.path} rule`} disabled={disabled} value={r.list} onChange={(e) => write(rows.map((x, j) => (j === i ? { ...x, list: e.target.value } : x)))} className={FIELD}>
                      {SANDBOX_PATH_LISTS.map((k) => <option key={k} value={k}>{RULE_LABEL[k]}</option>)}
                    </select>
                  </td>
                  <td className="px-2 py-1.5 text-right"><button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => write(rows.filter((_, j) => j !== i))} aria-label={`Remove ${r.path}`}><X size={13} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex gap-1.5">
        <input aria-label={`Add to ${label}`} disabled={disabled} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} placeholder="./build, /tmp/cache or ~/.ssh" className={cn(FIELD, 'min-w-0 flex-1 font-mono')} />
        <select aria-label="Rule for the new path" disabled={disabled} value={rule} onChange={(e) => setRule(e.target.value)} className={FIELD}>{SANDBOX_PATH_LISTS.map((k) => <option key={k} value={k}>{RULE_LABEL[k]}</option>)}</select>
        <button type="button" className={BTN} disabled={disabled || !p || dup} onClick={add}><Plus size={12} /> Add</button>
      </div>
      {p && sandboxPathProblems({ [rule]: [p] }).map((m, k) => <Msg key={k} p={m} />)}
      <div className="flex flex-wrap items-center gap-3 text-xs text-fg-3">
        <span>/absolute, ~ for home, or relative to the project. Not the // form used in permission rules. Merged with user and project paths.</span>
        {other.length > 0 && <span>Also kept: <span className="font-mono">{other.join(', ')}</span></span>}
        <button type="button" className="ml-auto text-accent" onClick={() => setAsJson(true)}>Edit as JSON</button>
      </div>
    </div>
  );
}
