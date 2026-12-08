// Desktop plugin marketplaces: a table and an add / edit sheet.
// The source decides which fields exist. Gateway 2.1.274 refuses to boot on a sub-key the source doesn't take, so the
// sheet only writes that source's keys (MARKETPLACE_KEYS); fields from other sources are dropped when the source
// changes. Keys the form doesn't know are kept so the lint can point at them. Checked by the real gateway in
// api/test/accuracy/policyEditSlice3.test.ts.
import { useState } from 'react';
import { Pencil, Plus, X } from 'lucide-react';
import { MARKETPLACE_KEYS, marketplaceProblems } from '@shared/policyEdit';
import { Seg, Sheet, cn } from '@/components/ui';
import { FIELD, JsonInput, type InputProps } from './inputs';

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
const lbl = 'mb-1 block text-xs font-medium text-fg-3';
const help = 'mt-1 block text-xs text-fg-3';
type Source = 'github' | 'git' | 'url';
const SOURCES: Array<{ id: Source; label: string }> = [{ id: 'github', label: 'GitHub' }, { id: 'git', label: 'Git URL' }, { id: 'url', label: 'marketplace.json URL' }];
const INSTALL: Record<string, string> = { available: 'Available', auto_install: 'Auto-install', required: 'Required' };
const INSTALL_HINT: Record<string, string> = {
  available: 'People install plugins themselves from the Organization tab.',
  auto_install: 'Installed once per pin; a plugin someone removes stays removed until the pin changes.',
  required: 'Reinstalled on every sync, so it can\'t stay removed.',
};
const ACCESS: Record<string, string> = { anonymous: 'Public (nothing sent)', userGit: 'The person\'s git sign-in', credentialHelper: 'Credential helper', inferenceCredential: 'Same sign-in as the gateway' };
const KNOWN = new Set(Object.values(MARKETPLACE_KEYS).flat());
const FIELDS = ['repo', 'url', 'ref', 'path', 'expectedName', 'installationPreference', 'credentialKind', 'credentialHelper', 'manifestSha256'];

/** The form's state: one string per field ('' = not set), plus keys the form doesn't know. */
interface Form { source: Source; f: Record<string, string>; rest: Dict }
function toForm(e: Dict): Form {
  const source = (['github', 'git', 'url'].includes(String(e.source)) ? e.source : 'github') as Source;
  return { source, f: Object.fromEntries(FIELDS.map((k) => [k, e[k] === undefined ? '' : String(e[k])])), rest: Object.fromEntries(Object.entries(e).filter(([k]) => !KNOWN.has(k))) };
}
export function fromForm(x: Form): Dict {
  const o: Dict = { source: x.source };
  for (const k of MARKETPLACE_KEYS[x.source]) if (k !== 'source' && x.f[k]?.trim()) o[k] = x.f[k].trim();
  if (o.credentialKind !== 'credentialHelper') delete o.credentialHelper;
  return { ...o, ...x.rest };
}
const blank = (): Form => ({ source: 'github', f: Object.fromEntries(FIELDS.map((k) => [k, ''])), rest: {} });
const nameOf = (e: Dict, i: number) => String(e.expectedName ?? e.repo ?? e.url ?? `Marketplace ${i + 1}`);
function pinned(e: Dict): { text: string; ok: boolean } {
  if (e.source === 'url') return e.manifestSha256 ? { text: 'manifest SHA-256', ok: true } : { text: 'not pinned', ok: false };
  return /^[0-9a-f]{40}$/i.test(String(e.ref ?? '')) ? { text: 'commit', ok: true } : e.ref ? { text: `tracks ${String(e.ref)}`, ok: false } : { text: 'default branch', ok: false };
}

function MarketplaceSheet({ initial, editing, onSave, onClose }: { initial: Form; editing: boolean; onSave: (e: Dict) => void; onClose: () => void }) {
  const [x, setX] = useState<Form>(initial);
  const [touched, setTouched] = useState(editing);
  const set = (k: string, v: string) => { setTouched(true); setX((s) => ({ ...s, f: { ...s.f, [k]: v } })); };
  const entry = fromForm(x);
  const probs = marketplaceProblems([entry]);
  const errors = probs.filter((p) => p.severity === 'error');
  const has = (k: string) => MARKETPLACE_KEYS[x.source].includes(k);
  const input = (k: string, label: string, ph: string, note?: string) => (
    <label className="block"><span className={lbl}>{label}</span>
      <input aria-label={label} value={x.f[k]} onChange={(e) => set(k, e.target.value)} placeholder={ph} className={cn(FIELD, 'w-full font-mono')} />
      {note && <span className={help}>{note}</span>}</label>
  );
  const install = x.f.installationPreference;
  return (
    <Sheet open onClose={onClose} title={`${editing ? 'Edit' : 'Add'} a plugin marketplace · Claude Desktop`}>
      <div className="space-y-4 text-sm">
        <div><span className={lbl}>Source</span><Seg<Source> ariaLabel="Source" value={x.source} onChange={(s) => { setTouched(true); setX((v) => ({ ...v, source: s })); }} options={SOURCES} /></div>
        {x.source === 'github'
          ? input('repo', 'Repository', 'example-org/claude-plugins', 'owner/repo on GitHub.')
          : input('url', x.source === 'git' ? 'Git remote' : 'marketplace.json URL', x.source === 'git' ? 'https://git.example.com/plugins.git' : 'https://plugins.example.com/marketplace.json', 'HTTPS only.')}
        {has('ref') && (
          <div className="grid grid-cols-2 gap-3">
            {input('ref', 'Ref', '40-character commit SHA, branch or tag', 'Empty tracks the default branch.')}
            {input('path', 'Subpath (optional)', 'marketplace')}
          </div>
        )}
        <label className="block"><span className={lbl}>Installation</span>
          <select aria-label="Installation" value={install} onChange={(e) => set('installationPreference', e.target.value)} className={cn(FIELD, 'w-full')}>
            <option value="">Not set (available)</option>
            {Object.entries(INSTALL).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select>
          <span className={help}>{INSTALL_HINT[install || 'available']}</span></label>
        {has('manifestSha256') && input('manifestSha256', 'Manifest SHA-256', '64 hex characters', 'SHA-256 of the exact marketplace.json to accept. Needed for Auto-install and Required.')}
        {(install === 'auto_install' || install === 'required') && x.source !== 'url' && !/^[0-9a-f]{40}$/i.test(x.f.ref.trim()) && !touched && <p className="text-xs text-fg-3">{INSTALL[install]} needs the ref pinned to a full 40-character commit SHA.</p>}
        {input('expectedName', 'Expected name (optional)', 'corp-plugins', 'Rejects the marketplace if its manifest name differs.')}
        <label className="block"><span className={lbl}>Access</span>
          <select aria-label="Access" value={x.f.credentialKind} onChange={(e) => set('credentialKind', e.target.value)} className={cn(FIELD, 'w-full')}>
            <option value="">Not set (public)</option>
            {Object.entries(ACCESS).filter(([v]) => v !== 'inferenceCredential' || x.source === 'url').map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select>
          {x.f.credentialKind === 'inferenceCredential' && <span className={help}>Sends the credential Desktop already uses for the gateway, so the manifest must be served from the gateway's own origin.</span>}</label>
        {x.f.credentialKind === 'credentialHelper' && input('credentialHelper', 'Credential helper', '/opt/tools/marketplace-token.sh', 'Executable on each person\'s machine that prints an access token.')}
        {Object.keys(x.rest).length > 0 && <p className="text-xs text-fg-3">Also kept as is: <span className="font-mono">{Object.keys(x.rest).join(', ')}</span></p>}
        {touched && probs.map((p, k) => <p key={k} role={p.severity === 'error' ? 'alert' : undefined} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>)}
        <div className="flex justify-end gap-2 border-t border-line pt-3">
          <button type="button" className={BTN} onClick={onClose}>Cancel</button>
          <button type="button" disabled={errors.length > 0} onClick={() => onSave(entry)} className="rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50">{editing ? 'Save marketplace' : 'Add marketplace'}</button>
        </div>
      </div>
    </Sheet>
  );
}

export function Marketplaces(props: InputProps) {
  const { label, value, onChange, disabled } = props;
  const list = Array.isArray(value) ? value : [];
  const [sheet, setSheet] = useState<{ index: number | null; form: Form } | null>(null);
  const [asJson, setAsJson] = useState(false);
  const shapeErr = value !== undefined && !Array.isArray(value);
  const all = value === undefined ? [] : marketplaceProblems(value);
  if (asJson || shapeErr || list.some((e) => !isObj(e))) {
    return (
      <div className="space-y-1">
        <JsonInput {...props} spec={{ kind: 'json', shape: 'array', example: [{ source: 'github', repo: 'example-org/claude-plugins' }] }} />
        {all.map((p, k) => <p key={k} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</p>)}
        {!shapeErr && <button type="button" className="text-xs text-accent" onClick={() => setAsJson(false)}>Edit as rows</button>}
      </div>
    );
  }
  const save = (e: Dict) => {
    const next = sheet?.index == null ? [...list, e] : list.map((x, i) => (i === sheet.index ? e : x));
    onChange(next); setSheet(null);
  };
  return (
    <div className="space-y-2">
      {list.length > 0 && (
        <div className="overflow-hidden rounded-ctl border border-line">
          <table className="w-full text-sm" aria-label={label}>
            <thead className="bg-panel-2 text-xs text-fg-3"><tr><th className="px-3 py-1.5 text-left font-medium">Marketplace</th><th className="px-3 py-1.5 text-left font-medium">Installation</th><th className="px-3 py-1.5 text-left font-medium">Pinned</th><th className="w-20" /></tr></thead>
            <tbody>
              {(list as Dict[]).map((e, i) => {
                const probs = marketplaceProblems([e]); const pin = pinned(e);
                return (
                  <tr key={i} className="border-t border-line/60 align-top">
                    <td className="px-3 py-1.5">
                      <div className="font-medium text-fg">{nameOf(e, i)}</div>
                      <div className="font-mono text-xs text-fg-3 break-all">{String(e.source)} · {String(e.repo ?? e.url ?? '')}{e.path ? ` · ${String(e.path)}` : ''}</div>
                      {probs.map((p, k) => <div key={k} className={cn('text-xs', p.severity === 'error' ? 'text-bad' : 'text-warn')}>{p.message}</div>)}
                    </td>
                    <td className="px-3 py-1.5 text-xs text-fg-2">{INSTALL[String(e.installationPreference ?? 'available')] ?? String(e.installationPreference)}</td>
                    <td className={cn('whitespace-nowrap px-3 py-1.5 text-xs', pin.ok ? 'text-fg-2' : 'text-fg-3')}>{pin.text}</td>
                    <td className="px-2 py-1 text-right">
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => setSheet({ index: i, form: toForm(e) })} aria-label={`Edit ${nameOf(e, i)}`}><Pencil size={13} /></button>
                      <button type="button" className="p-1 text-fg-3 hover:text-fg" disabled={disabled} onClick={() => onChange(list.length > 1 ? list.filter((_, j) => j !== i) : undefined)} aria-label={`Remove ${nameOf(e, i)}`}><X size={13} /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={BTN} disabled={disabled} onClick={() => setSheet({ index: null, form: blank() })}><Plus size={12} /> Add marketplace</button>
        <span className="text-xs text-fg-3">Shown in Desktop's Organization tab · replaces the base list in group policies.</span>
        <button type="button" className="ml-auto text-xs text-accent" onClick={() => setAsJson(true)}>Edit as JSON</button>
      </div>
      {sheet && <MarketplaceSheet initial={sheet.form} editing={sheet.index !== null} onSave={save} onClose={() => setSheet(null)} />}
    </div>
  );
}
