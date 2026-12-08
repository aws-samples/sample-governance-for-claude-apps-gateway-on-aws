// MCP servers form: one table per client and an add / edit sheet.
// Claude Desktop takes a LIST of entries (name + transport, or a built-in `server`); Claude Code takes an OBJECT
// keyed by server name with http / sse entries. Field rules come from the Desktop configuration reference and were
// confirmed against gateway 2.1.274 (see api/test/accuracy/policyEditForms.test.ts). Unknown fields are kept.
import { useState } from 'react';
import { Pencil, Plus, X } from 'lucide-react';
import { DESKTOP_MCP_BUILTINS, MCP_TOOL_POLICY, WEBSEARCH_PROVIDERS, credentialHeader, mcpProblems } from '@shared/policyEdit';
import { Seg, Sheet, cn } from '@/components/ui';
import { FIELD, JsonInput, type InputProps } from './inputs';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
type Kind = 'http' | 'sse' | 'stdio' | 'builtin';
const BUILTIN_LABEL: Record<string, string> = { microsoft365: 'Microsoft 365', websearch: 'Web search', github: 'GitHub' };

/** One server, as the form edits it (Desktop and Claude Code share it). `rest` keeps fields the form doesn't show. */
interface Server { name: string; kind: Kind; url: string; command: string; args: string[]; server: string; headers: Array<[string, string]>; headersHelper: string; tools: Array<[string, string]>; extra: Dict; rest: Dict }
const KNOWN = ['name', 'transport', 'type', 'url', 'command', 'args', 'server', 'headers', 'headersHelper', 'toolPolicy', 'tenantId', 'clientId', 'provider', 'customUrl'];
function toServer(e: Dict, name: string, client: 'desktop' | 'code'): Server {
  const t = String((client === 'code' ? e.type : e.transport) ?? 'http');
  const kind: Kind = client === 'desktop' && e.server !== undefined ? 'builtin' : t === 'sse' ? 'sse' : t === 'stdio' ? 'stdio' : 'http';
  const extra: Dict = {}; for (const k of ['tenantId', 'clientId', 'provider', 'customUrl']) if (e[k] !== undefined) extra[k] = e[k];
  return {
    name, kind, url: String(e.url ?? ''), command: String(e.command ?? ''), args: Array.isArray(e.args) ? e.args.map(String) : [], server: String(e.server ?? 'microsoft365'),
    headers: isObj(e.headers) ? Object.entries(e.headers).map(([k, v]) => [k, String(v)]) : [], headersHelper: String(e.headersHelper ?? ''),
    tools: isObj(e.toolPolicy) ? Object.entries(e.toolPolicy).map(([k, v]) => [k, String(v)]) : [], extra,
    rest: Object.fromEntries(Object.entries(e).filter(([k]) => !KNOWN.includes(k))),
  };
}
function fromServer(s: Server, client: 'desktop' | 'code'): Dict {
  const o: Dict = { ...s.rest };
  if (client === 'desktop') o.name = s.name.trim();
  if (s.kind === 'builtin') {
    o.server = s.server;
    const need = s.server === 'microsoft365' ? ['tenantId', 'clientId'] : s.server === 'github' ? ['clientId'] : s.server === 'websearch' ? ['provider', ...(s.extra.provider === 'custom' ? ['customUrl'] : [])] : [];
    for (const k of need) if (s.extra[k] !== undefined && String(s.extra[k]).trim()) o[k] = String(s.extra[k]).trim();
  } else if (client === 'code') { o.type = s.kind; o.url = s.url.trim(); }
  else { o.transport = s.kind; if (s.kind === 'stdio') { o.command = s.command.trim(); if (s.args.length) o.args = s.args; } else o.url = s.url.trim(); }
  const hs = s.headers.filter(([k]) => k.trim());
  if (hs.length && (s.kind === 'http' || s.kind === 'sse')) o.headers = Object.fromEntries(hs.map(([k, v]) => [k.trim(), v]));
  if (s.headersHelper.trim() && (client === 'desktop')) o.headersHelper = s.headersHelper.trim();
  const ts = s.tools.filter(([k]) => k.trim());
  if (client === 'desktop' && ts.length) o.toolPolicy = Object.fromEntries(ts.map(([k, v]) => [k.trim(), v]));
  return o;
}
const blank = (): Server => ({ name: '', kind: 'http', url: '', command: '', args: [], server: 'microsoft365', headers: [], headersHelper: '', tools: [], extra: {}, rest: {} });

function entries(client: 'desktop' | 'code', value: unknown): Array<{ name: string; e: Dict }> {
  if (client === 'desktop') return Array.isArray(value) ? value.filter(isObj).map((e, i) => ({ name: String(e.name ?? `Server ${i + 1}`), e })) : [];
  return isObj(value) ? Object.entries(value).filter(([, e]) => isObj(e)).map(([name, e]) => ({ name, e: e as Dict })) : [];
}
function write(client: 'desktop' | 'code', list: Array<{ name: string; e: Dict }>): unknown {
  if (!list.length) return undefined;
  return client === 'desktop' ? list.map((x) => x.e) : Object.fromEntries(list.map((x) => [x.name, x.e]));
}
function connectsTo(client: 'desktop' | 'code', e: Dict): string {
  if (client === 'desktop' && e.server !== undefined) return `built-in · ${BUILTIN_LABEL[String(e.server)] ?? String(e.server)}`;
  const t = String((client === 'code' ? e.type : e.transport) ?? '?');
  return t === 'stdio' ? `local command · ${String(e.command ?? '')}` : `${t} · ${String(e.url ?? '')}`;
}
function toolsSummary(e: Dict): string {
  if (!isObj(e.toolPolicy)) return 'people choose';
  return Object.entries(e.toolPolicy).map(([k, v]) => `${k === '*' ? 'all' : k}: ${String(v)}`).join(' · ');
}

/* ---------- sheet ---------- */

function Pairs({ label, rows, onChange, keyPh, valuePh, choices }: { label: string; rows: Array<[string, string]>; onChange: (r: Array<[string, string]>) => void; keyPh: string; valuePh?: string; choices?: string[] }) {
  return (
    <div className="space-y-1.5">
      {rows.map(([k, v], i) => (
        <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_28px] gap-1.5">
          <input aria-label={`${label} ${i + 1} name`} value={k} onChange={(e) => onChange(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} placeholder={keyPh} className={cn(FIELD, 'font-mono')} />
          {choices
            ? <select aria-label={`${label} ${i + 1} value`} value={v} onChange={(e) => onChange(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))} className={FIELD}>{choices.map((c) => <option key={c} value={c}>{c}</option>)}</select>
            : <input aria-label={`${label} ${i + 1} value`} value={v} onChange={(e) => onChange(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))} placeholder={valuePh} className={cn(FIELD, 'font-mono', credentialHeader(k, v) && 'border-bad')} />}
          <button type="button" className="text-fg-3 hover:text-fg" onClick={() => onChange(rows.filter((_, j) => j !== i))} aria-label={`Remove ${label} ${i + 1}`}><X size={13} /></button>
        </div>
      ))}
      <button type="button" className={BTN} onClick={() => onChange([...rows, ['', choices ? choices[1] ?? choices[0] : '']])}><Plus size={12} /> Add</button>
    </div>
  );
}

function ServerSheet({ client, initial, editingName, others, onSave, onClose }: { client: 'desktop' | 'code'; initial: Server; editingName: string | null; others: Array<{ name: string; e: Dict }>; onSave: (name: string, e: Dict) => void; onClose: () => void }) {
  const [s, setS] = useState<Server>(initial);
  // Messages wait until something is typed, so a fresh sheet doesn't open full of errors.
  const [touched, setTouched] = useState(editingName !== null);
  const set = (p: Partial<Server>) => { setTouched(true); setS((x) => ({ ...x, ...p })); };
  const setExtra = (k: string, v: string) => { setTouched(true); setS((x) => ({ ...x, extra: { ...x.extra, [k]: v } })); };
  const entry = fromServer(s, client);
  const candidate = [...others, { name: s.name.trim(), e: entry }];
  const probs = mcpProblems(client, write(client, candidate)).filter((p) => !p.server || p.server === s.name.trim() || /^Two servers/.test(p.message));
  const errors = probs.filter((p) => p.severity === 'error');
  const kinds: Array<{ id: Kind; label: string }> = client === 'desktop'
    ? [{ id: 'http', label: 'HTTP' }, { id: 'sse', label: 'SSE' }, { id: 'stdio', label: 'Local command' }, { id: 'builtin', label: 'Built-in' }]
    : [{ id: 'http', label: 'HTTP' }, { id: 'sse', label: 'SSE' }];
  const lbl = 'mb-1 block text-xs font-medium text-fg-3';
  return (
    <Sheet open onClose={onClose} title={`${editingName === null ? 'Add' : 'Edit'} an MCP server · ${client === 'desktop' ? 'Claude Desktop' : 'Claude Code'}`}>
      <div className="space-y-4 text-sm">
        <label className="block"><span className={lbl}>Name</span>
          <input aria-label="Server name" value={s.name} onChange={(e) => set({ name: e.target.value })} placeholder="internal-docs" className={cn(FIELD, 'w-full', client === 'code' && 'font-mono')} />
          <span className="mt-1 block text-xs text-fg-3">{client === 'code' ? 'Letters, digits, - and _. Unique in this policy.' : 'Shown to people. Unique in this policy.'}</span></label>
        <div><span className={lbl}>Connects with</span><Seg<Kind> ariaLabel="Transport" value={s.kind} onChange={(k) => set({ kind: k })} options={kinds} /></div>
        {(s.kind === 'http' || s.kind === 'sse') && (
          <label className="block"><span className={lbl}>URL</span><input aria-label="Server URL" value={s.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://mcp.example.com/mcp" className={cn(FIELD, 'w-full font-mono')} /><span className="mt-1 block text-xs text-fg-3">HTTPS only.</span></label>
        )}
        {s.kind === 'stdio' && (
          <>
            <label className="block"><span className={lbl}>Command</span><input aria-label="Command" value={s.command} onChange={(e) => set({ command: e.target.value })} placeholder="/opt/tools/mcp-server" className={cn(FIELD, 'w-full font-mono')} /><span className="mt-1 block text-xs text-fg-3">Absolute path on each person's machine.</span></label>
            <label className="block"><span className={lbl}>Arguments (one per line)</span><textarea aria-label="Arguments" value={s.args.join('\n')} onChange={(e) => set({ args: e.target.value.split('\n').filter((x) => x !== '') })} rows={2} className={cn(FIELD, 'w-full font-mono text-xs')} /></label>
          </>
        )}
        {s.kind === 'builtin' && (
          <div className="space-y-3">
            <label className="block"><span className={lbl}>Built-in server</span>
              <select aria-label="Built-in server" value={s.server} onChange={(e) => set({ server: e.target.value })} className={cn(FIELD, 'w-full')}>{DESKTOP_MCP_BUILTINS.map((b) => <option key={b} value={b}>{BUILTIN_LABEL[b] ?? b}</option>)}</select></label>
            {s.server === 'microsoft365' && <>
              <label className="block"><span className={lbl}>Microsoft Entra tenant ID</span><input aria-label="Tenant ID" value={String(s.extra.tenantId ?? '')} onChange={(e) => setExtra('tenantId', e.target.value)} className={cn(FIELD, 'w-full font-mono')} /></label>
              <label className="block"><span className={lbl}>App client ID</span><input aria-label="Client ID" value={String(s.extra.clientId ?? '')} onChange={(e) => setExtra('clientId', e.target.value)} className={cn(FIELD, 'w-full font-mono')} /></label>
            </>}
            {s.server === 'github' && <label className="block"><span className={lbl}>OAuth app client ID</span><input aria-label="Client ID" value={String(s.extra.clientId ?? '')} onChange={(e) => setExtra('clientId', e.target.value)} className={cn(FIELD, 'w-full font-mono')} /></label>}
            {s.server === 'websearch' && <>
              <label className="block"><span className={lbl}>Search provider</span>
                <select aria-label="Search provider" value={String(s.extra.provider ?? '')} onChange={(e) => setExtra('provider', e.target.value)} className={cn(FIELD, 'w-full')}><option value="">Choose…</option>{WEBSEARCH_PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
              {s.extra.provider === 'custom' && <label className="block"><span className={lbl}>Custom endpoint</span><input aria-label="Custom endpoint" value={String(s.extra.customUrl ?? '')} onChange={(e) => setExtra('customUrl', e.target.value)} placeholder="https://search.example.com/q" className={cn(FIELD, 'w-full font-mono')} /></label>}
            </>}
          </div>
        )}
        {(s.kind === 'http' || s.kind === 'sse') && (
          <div><span className={lbl}>Headers</span><Pairs label="Header" rows={s.headers} onChange={(r) => set({ headers: r })} keyPh="X-Team" valuePh="platform" />
            <span className="mt-1 block text-xs text-fg-3">Routing and tenant headers only. Every device receives them, so never put a token here.</span></div>
        )}
        {client === 'desktop' && (s.kind !== 'stdio') && (
          <label className="block"><span className={lbl}>Headers helper {s.kind === 'builtin' && s.server === 'websearch' ? '(required: prints the provider API key header)' : '(optional)'}</span>
            <input aria-label="Headers helper" value={s.headersHelper} onChange={(e) => set({ headersHelper: e.target.value })} placeholder="/opt/tools/get-mcp-token.sh" className={cn(FIELD, 'w-full font-mono')} /></label>
        )}
        {client === 'desktop' && (
          <div><span className={lbl}>Tool permissions</span><Pairs label="Tool" rows={s.tools} onChange={(r) => set({ tools: r })} keyPh="* or tool_name" choices={MCP_TOOL_POLICY} />
            <span className="mt-1 block text-xs text-fg-3">blocked removes the tool · ask needs approval each call · allow pre-approves. * matches every tool; unlisted tools stay people's choice.</span></div>
        )}
        {touched && probs.filter((p) => !/give the server a name/.test(p.message)).map((p, k) => <p key={k} role={p.severity === 'error' ? 'alert' : undefined} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>)}
        {client === 'desktop' && <p className="rounded-ctl border border-line border-l-[3px] border-l-warn px-3 py-2 text-xs text-fg-2">People are asked to allow a new server the first time Desktop connects to it.</p>}
        <div className="flex justify-end gap-2 border-t border-line pt-3">
          <button type="button" className={BTN} onClick={onClose}>Cancel</button>
          <button type="button" disabled={errors.length > 0 || !s.name.trim()} onClick={() => onSave(s.name.trim(), entry)} className="rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50">{editingName === null ? 'Add server' : 'Save server'}</button>
        </div>
      </div>
    </Sheet>
  );
}

/* ---------- table ---------- */

export function McpServers(props: InputProps & { client: 'desktop' | 'code' }) {
  const { label, value, onChange, disabled, client } = props;
  const list = entries(client, value);
  const [sheet, setSheet] = useState<{ index: number | null; server: Server } | null>(null);
  const [asJson, setAsJson] = useState(false);
  const shapeErr = value !== undefined && (client === 'desktop' ? !Array.isArray(value) : !isObj(value));
  const listProblems = value === undefined ? [] : mcpProblems(client, value);
  if (asJson || shapeErr) {
    return (
      <div className="space-y-1">
        <JsonInput {...props} spec={{ kind: 'json', shape: client === 'desktop' ? 'array' : 'object', example: client === 'desktop' ? [{ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp' }] : { docs: { type: 'http', url: 'https://mcp.example.com/mcp' } } }} />
        {listProblems.map((p, k) => <p key={k} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>)}
        {!shapeErr && <button type="button" className="text-xs text-accent" onClick={() => setAsJson(false)}>Edit as rows</button>}
      </div>
    );
  }
  const save = (name: string, e: Dict) => {
    const next = sheet?.index === null || sheet?.index === undefined ? [...list, { name, e }] : list.map((x, i) => (i === sheet.index ? { name, e } : x));
    onChange(write(client, next)); setSheet(null);
  };
  return (
    <div className="space-y-2">
      {list.length > 0 && (
        <div className="overflow-hidden rounded-ctl border border-line">
          <table className="w-full text-sm" aria-label={label}>
            <thead className="bg-panel-2 text-xs text-fg-3"><tr><th className="px-3 py-1.5 text-left font-medium">Name</th><th className="px-3 py-1.5 text-left font-medium">Connects to</th>{client === 'desktop' && <th className="px-3 py-1.5 text-left font-medium">Tools</th>}<th className="w-20" /></tr></thead>
            <tbody>
              {list.map((x, i) => {
                const probs = listProblems.filter((p) => p.server === x.name);
                return (
                  <tr key={`${x.name}-${i}`} className="border-t border-line/60 align-top">
                    <td className="px-3 py-1.5 font-medium text-fg">{x.name}{probs.map((p, k) => <div key={k} className={cn('text-xs font-normal', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</div>)}</td>
                    <td className="px-3 py-1.5 font-mono text-xs text-fg-2 break-all">{connectsTo(client, x.e)}</td>
                    {client === 'desktop' && <td className="px-3 py-1.5 text-xs text-fg-2">{toolsSummary(x.e)}</td>}
                    <td className="px-2 py-1 text-right">
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => setSheet({ index: i, server: toServer(x.e, x.name, client) })} aria-label={`Edit ${x.name}`}><Pencil size={13} /></button>
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => onChange(write(client, list.filter((_, j) => j !== i)))} aria-label={`Remove ${x.name}`}><X size={13} /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={BTN} disabled={disabled} onClick={() => setSheet({ index: null, server: blank() })}><Plus size={12} /> Add server</button>
        <span className="text-xs text-fg-3">{client === 'desktop' ? 'Desktop list · replaces the base list in group policies.' : 'Claude Code · remote servers only (http, sse) · needs Claude Code 2.1.259+.'}</span>
        <button type="button" className="ml-auto text-xs text-accent" onClick={() => setAsJson(true)}>Edit as JSON</button>
      </div>
      {listProblems.filter((p) => !p.server && !/^Two servers/.test(p.message)).map((p, k) => <p key={k} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>)}
      {sheet && <ServerSheet client={client} initial={sheet.server} editingName={sheet.index === null ? null : list[sheet.index]?.name ?? null} others={list.filter((_, i) => i !== sheet.index)} onSave={save} onClose={() => setSheet(null)} />}
    </div>
  );
}
