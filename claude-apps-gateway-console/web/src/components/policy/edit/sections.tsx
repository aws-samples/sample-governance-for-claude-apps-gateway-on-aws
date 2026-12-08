// Editable sections for one policy in a draft: Basics (name), the six setting groups, and Assignment
// (who it matches and where it sits in the order). Same section list as the read-only Settings tab.
import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Lock, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { isBase, type Lint, type RawPolicy } from '@shared/policyEdit';
import { Badge, Seg, cn } from '@/components/ui';
import type { ConfigResp } from '@/lib/api';
import { CONTROLS, GROUPS, controlInfo, type Control, type GroupId } from '../controls';
import { ClientMarks, ControlHint, Value, versionAtLeast } from '../view/parts';
import { ControlInput, FIELD } from './inputs';
import { controlForKey, getValue, inputFor, setValue } from './model';

const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function LintList({ lints }: { lints: Lint[] }) {
  if (!lints.length) return null;
  return (
    <ul className="space-y-0.5">
      {lints.map((l, k) => <li key={k} role={l.severity === 'error' ? 'alert' : undefined} className={cn('text-xs', l.severity === 'error' ? 'text-bad' : 'text-warn')}>{l.severity === 'error' ? 'Error: ' : 'Warning: '}{l.message}</li>)}
    </ul>
  );
}

const SHOWS_OWN_CHECKS = new Set(['mcp', 'marketplaces', 'folders', 'sandboxPaths', 'hooks', 'statusLine']);

/** One editable setting. Group policies show the inherited base value until you override it. */
function EditRow({ c, p, base, config, running, lints, disabled, onChange }: {
  c: Control; p: RawPolicy; base: RawPolicy | null; config: ConfigResp; running: string | null; lints: Lint[]; disabled?: boolean; onChange: (p: RawPolicy) => void;
}) {
  const v = getValue(p, c.key);
  const bv = base ? getValue(base, c.key) : undefined;
  const inherited = !!base && v === undefined && bv !== undefined;
  const locked = !!c.minGateway && versionAtLeast(running, c.minGateway) !== true;
  const set = (next: unknown) => onChange(setValue(p, c.key, next));
  const label = c.row === 'tabs' ? `${c.label} tab` : c.label;
  const state = base
    ? v === undefined ? (inherited ? <Badge sev="off">Inherited</Badge> : null) : bv !== undefined && !same(v, bv) ? <Badge sev="info">{c.merge === 'union' ? 'Adds to base' : 'Overrides base'}</Badge> : <Badge sev="off">Set here</Badge>
    : null;
  return (
    <li className="grid gap-x-4 gap-y-1.5 px-4 py-3 md:grid-cols-[240px_minmax(0,1fr)]">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5"><span className="text-sm font-medium text-fg">{label}</span><ControlHint c={c} /></div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5"><ClientMarks client={c.client} />{state}{c.asks && <Badge sev="off">asks each user</Badge>}</div>
      </div>
      <div className="min-w-0 space-y-1.5">
        <p className="text-xs text-fg-3">{controlInfo(c).desc}</p>
        {locked && v === undefined ? (
          <span className="inline-flex items-center gap-1 text-sm text-fg-3"><Lock size={12} aria-hidden /> Needs gateway {c.minGateway}+{running ? ` · running ${running}` : ''}. The gateway would fail to boot with this key.</span>
        ) : inherited ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-fg-3">From base:</span><Value c={c} v={bv} config={config} />
            <button type="button" className={BTN} disabled={disabled} onClick={() => set(structuredClone(bv))}>Override for this group</button>
            {c.merge === 'union' && <span className="text-xs text-fg-3">Entries you add here join the base list.</span>}
          </div>
        ) : (
          <ControlInput spec={inputFor(c)} label={label} value={v} onChange={set} disabled={disabled} config={config} policy={p} controlKey={c.key}
            read={(k) => getValue(p, k)} patch={(changes) => onChange(changes.reduce((acc, [k, val]) => setValue(acc, k, val), p))} />
        )}
        {/* Row-level forms show the same shared checks next to each entry, so the list would repeat them. */}
        {!(SHOWS_OWN_CHECKS.has(inputFor(c).kind) && !inherited && !(locked && v === undefined)) && <LintList lints={lints} />}
        {v !== undefined && (
          <button type="button" className="inline-flex items-center gap-1 text-xs text-fg-3 hover:text-fg" disabled={disabled} onClick={() => set(undefined)}>
            {base ? <><RotateCcw size={11} aria-hidden /> Reset to base</> : <><Trash2 size={11} aria-hidden /> Remove (back to the client default)</>}
          </button>
        )}
      </div>
    </li>
  );
}

/** One settings group for the policy being edited. */
export function EditGroup({ group, p, base, config, running, lints, disabled, onChange }: {
  group: GroupId; p: RawPolicy; base: RawPolicy | null; config: ConfigResp; running: string | null; lints: Lint[]; disabled?: boolean; onChange: (p: RawPolicy) => void;
}) {
  const g = GROUPS.find((x) => x.id === group)!;
  const all = CONTROLS.filter((c) => c.group === group);
  const isSet = (c: Control) => getValue(p, c.key) !== undefined || (!!base && getValue(base, c.key) !== undefined);
  const [view, setView] = useState<'configured' | 'all' | null>(null);
  const [added, setAdded] = useState<string[]>([]);
  const lintsFor = (c: Control) => lints.filter((l) => controlForKey(l.key)?.key === c.key);
  // A setting with a check on it (e.g. "turn this on") shows in Configured too, so its message is never hidden.
  const flagged = (c: Control) => lintsFor(c).length > 0;
  const shown = view ?? (all.some(isSet) ? 'configured' : 'all');
  const items = shown === 'all' ? all : all.filter((c) => isSet(c) || added.includes(c.key) || flagged(c));
  const addable = all.filter((c) => !isSet(c) && !added.includes(c.key) && !flagged(c));
  const subs = [...new Set(items.map((c) => controlInfo(c).sub))];
  const optedIn = p.desktop != null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div><h2 className="text-md font-semibold text-fg">{g.label}</h2><p className="text-xs text-fg-3">{g.clients} · {g.blurb}</p></div>
        <Seg ariaLabel="Settings shown" value={shown} onChange={setView} options={[{ id: 'configured', label: 'Configured' }, { id: 'all', label: `All ${all.length}` }]} />
      </div>
      {group === 'desktop' && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-ctl border border-line border-l-[3px] border-l-accent bg-panel px-3 py-2 text-sm">
          <span className="text-fg-2">
            {base
              ? optedIn ? 'This group adds its own Desktop settings on top of the base\'s.' : base.desktop ? 'This group gets the base\'s Desktop settings. Settings you set here are layered on top.' : 'The base has no desktop: block, so Desktop gets 404 for this group unless you add one.'
              : optedIn ? <>Serving Desktop: the <span className="font-mono">desktop:</span> block makes /user/bootstrap answer.</> : <>Not serving Desktop: without a <span className="font-mono">desktop:</span> block, /user/bootstrap returns 404 and Desktop keeps its own defaults.</>}
          </span>
          {!base && (
            <label className="inline-flex items-center gap-2 font-medium text-fg">
              <input type="checkbox" disabled={disabled} checked={optedIn} onChange={(e) => onChange({ ...p, desktop: e.target.checked ? (p.desktop ?? {}) : undefined })} />
              Serve Desktop config
            </label>
          )}
        </div>
      )}
      {items.length ? (
        <div className="panel overflow-hidden">
          {subs.map((sub) => (
            <div key={sub}>
              <div className="border-t border-line bg-panel-2/60 px-4 py-1.5 kicker first:border-t-0">{sub}</div>
              <ul className="divide-y divide-line/50">
                {items.filter((c) => controlInfo(c).sub === sub).map((c) => <EditRow key={c.key} c={c} p={p} base={base} config={config} running={running} lints={lintsFor(c)} disabled={disabled} onChange={onChange} />)}
              </ul>
            </div>
          ))}
        </div>
      ) : <div className="panel px-4 py-4 text-sm text-fg-2">Nothing configured in this section, so the client defaults apply.</div>}
      {shown === 'configured' && addable.length > 0 && (
        <label className="flex items-center gap-2 text-sm">
          <Plus size={14} className="text-accent" aria-hidden />
          <select aria-label="Add a setting" disabled={disabled} value="" onChange={(e) => e.target.value && setAdded((a) => [...a, e.target.value])} className={FIELD}>
            <option value="">Add a setting ({addable.length} at client defaults)…</option>
            {addable.map((c) => <option key={c.key} value={c.key}>{c.label} · {controlInfo(c).sub}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}

/** Basics: the name people see in the console (written as a comment; gateway.yaml has no name field). */
export function EditBasics({ p, lints, disabled, onChange }: { p: RawPolicy; lints: Lint[]; disabled?: boolean; onChange: (p: RawPolicy) => void }) {
  if (isBase(p)) return (
    <div className="space-y-3">
      <h2 className="text-md font-semibold text-fg">Basics</h2>
      <div className="panel px-4 py-3 text-sm text-fg-2">This is the base policy, <span className="font-medium text-fg">Everyone (base)</span>. It matches every signed-in person and is always checked last. Its name and assignment are fixed.</div>
    </div>
  );
  const name = p.name ?? '';
  return (
    <div className="space-y-3">
      <h2 className="text-md font-semibold text-fg">Basics</h2>
      <div className="panel space-y-2 px-4 py-3">
        <label className="block text-sm font-medium text-fg" htmlFor="policy-name">Name</label>
        <input id="policy-name" disabled={disabled} value={name} maxLength={60} onChange={(e) => onChange({ ...p, name: e.target.value })} placeholder="Engineering" className={cn(FIELD, 'w-full max-w-md')} />
        <p className="text-xs text-fg-3">Shown in the Admin Center only. Saved as a <span className="font-mono"># name:</span> comment above the policy, because gateway.yaml has no name field. 1–60 characters, unique. <span className="tabular-nums">{name.length}/60</span></p>
        <LintList lints={lints.filter((l) => l.key === 'name')} />
      </div>
    </div>
  );
}

type Mode = 'groups' | 'domain' | 'both';
/** Assignment: groups and/or email domain, and the position among group policies. */
export function EditAssignment({ policies, ids, at, knownGroups, lints, disabled, onChange }: {
  policies: RawPolicy[]; ids: string[]; at: number; knownGroups: string[] | null; lints: Lint[]; disabled?: boolean; onChange: (policies: RawPolicy[], ids: string[]) => void;
}) {
  const p = policies[at];
  const m = p.match;
  const mode: Mode = m.groups !== undefined && m.email_domain !== undefined ? 'both' : m.email_domain !== undefined ? 'domain' : 'groups';
  const [g, setG] = useState('');
  const setMatch = (match: RawPolicy['match']) => { const next = [...policies]; next[at] = { ...p, match }; onChange(next, ids); };
  const setMode = (to: Mode) => setMatch({ ...(to !== 'domain' ? { groups: m.groups ?? [] } : {}), ...(to !== 'groups' ? { email_domain: m.email_domain ?? '' } : {}) });
  const groups = m.groups ?? [];
  const addGroup = (name: string) => { const n = name.trim(); if (n && !groups.includes(n)) setMatch({ ...m, groups: [...groups, n] }); setG(''); };
  const order = useMemo(() => policies.map((x, i) => ({ x, i })).filter(({ x }) => !isBase(x)), [policies]);
  const pos = order.findIndex((o) => o.i === at);
  const move = (d: -1 | 1) => {
    const j = order[pos + d]?.i; if (j === undefined) return;
    const ps = [...policies], is = [...ids];
    [ps[at], ps[j]] = [ps[j], ps[at]]; [is[at], is[j]] = [is[j], is[at]];
    onChange(ps, is);
  };
  if (isBase(p)) return <div className="space-y-3"><h2 className="text-md font-semibold text-fg">Assignment</h2><div className="panel px-4 py-3 text-sm text-fg-2">The base matches everyone (<span className="font-mono">match: {'{}'}</span>) and is pinned last.</div></div>;
  const ml = lints.filter((l) => l.key?.startsWith('match'));
  return (
    <div className="space-y-3">
      <h2 className="text-md font-semibold text-fg">Assignment</h2>
      <div className="panel space-y-4 px-4 py-3">
        <fieldset className="space-y-1.5">
          <legend className="text-sm font-medium text-fg">Applies to</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            {([['groups', 'Groups'], ['domain', 'Email domain'], ['both', 'Both (both must match)']] as Array<[Mode, string]>).map(([id, label]) => (
              <label key={id} className="inline-flex items-center gap-1.5"><input type="radio" name="applies" disabled={disabled} checked={mode === id} onChange={() => setMode(id)} />{label}</label>
            ))}
          </div>
        </fieldset>
        {mode !== 'domain' && (
          <div className="space-y-1.5">
            <div className="text-sm font-medium text-fg">Groups <span className="font-normal text-fg-3">· any of these; exact, case-sensitive names from the id_token</span></div>
            <div className="flex flex-wrap gap-1.5">
              {groups.map((x) => (
                <span key={x} className="inline-flex items-center gap-1 rounded-ctl border border-line px-2 py-0.5 font-mono text-xs">{x}
                  {knownGroups && !knownGroups.includes(x) && <span className="text-warn" title="Not a Cognito group yet">· no such group yet</span>}
                  <button type="button" disabled={disabled} onClick={() => setMatch({ ...m, groups: groups.filter((y) => y !== x) })} aria-label={`Remove ${x}`} className="text-fg-3 hover:text-fg">×</button>
                </span>
              ))}
            </div>
            <div className="flex gap-1.5">
              <input list="known-groups" disabled={disabled} value={g} onChange={(e) => setG(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addGroup(g); } }} placeholder={knownGroups?.length ? 'Pick or type a group' : 'Type a group name'} aria-label="Add group" className={cn(FIELD, 'w-72 font-mono')} />
              <datalist id="known-groups">{(knownGroups ?? []).filter((x) => !groups.includes(x)).map((x) => <option key={x} value={x} />)}</datalist>
              <button type="button" className={BTN} disabled={disabled || !g.trim()} onClick={() => addGroup(g)}><Plus size={12} /> Add</button>
            </div>
            {knownGroups && knownGroups.length === 0 && <p className="text-xs text-fg-3">Cognito has no groups yet, so any name you add here matches nobody until the group exists and the gateway reads it from the token.</p>}
          </div>
        )}
        {mode !== 'groups' && (
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-fg">Email domain <span className="font-normal text-fg-3">· the part after @, exact, case-insensitive</span></span>
            <input disabled={disabled} value={m.email_domain ?? ''} onChange={(e) => setMatch({ ...m, email_domain: e.target.value.trim().replace(/^@/, '').toLowerCase() })} placeholder="example.com" className={cn(FIELD, 'block w-72 font-mono')} />
          </label>
        )}
        <div className="space-y-1.5">
          <div className="text-sm font-medium text-fg">Position</div>
          <div className="flex items-center gap-2 text-sm text-fg-2">
            Checked <span className="font-semibold tabular-nums text-fg">{pos + 1}</span> of {order.length} group policies, before the base.
            <button type="button" className={BTN} disabled={disabled || pos <= 0} onClick={() => move(-1)} aria-label="Move up"><ArrowUp size={12} /> Earlier</button>
            <button type="button" className={BTN} disabled={disabled || pos >= order.length - 1} onClick={() => move(1)} aria-label="Move down"><ArrowDown size={12} /> Later</button>
          </div>
          <p className="text-xs text-fg-3">The first matching policy wins, so put narrower policies first.</p>
        </div>
        <LintList lints={ml} />
      </div>
    </div>
  );
}

