// Group sheets: create, add people (with where each lands), remove a
// member (confirm with the policy and cap they move to), delete (impact, then the typed name).
import { useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { capWords } from '@shared/caps';
import { Sheet, cn } from '@/components/ui';
import { ApiError, type UserRow } from '@/lib/api';
import { draftErrorMessage } from '@/lib/drafts';
import { useGroupImpact, useGroupPreview, useGroupWrites, type GroupRow, type MemberResult, type MoveRow } from '@/lib/groups';
import { PeoplePicker } from '@/components/people/PeoplePicker';
import { SEARCH_SELECT_AFTER, SearchSelect } from '@/components/SearchSelect';
import { accessOf } from '@/lib/offboarding';
import { ACCESS_LABEL, cantSignIn } from '@shared/access';
import { money } from '@/lib/caps';

const BTN = 'inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
const PRIMARY = 'inline-flex items-center gap-1.5 rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50';
const DANGER = 'inline-flex items-center gap-1.5 rounded-ctl border border-bad bg-panel px-3 py-1.5 text-sm font-medium text-bad disabled:opacity-50';
const FIELD = 'w-full rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg outline-none focus:border-accent';
const lbl = 'mb-1 block text-sm font-medium text-fg';
const GROUP_RE = /^[\p{L}\p{M}\p{S}\p{N}\p{P}]{1,128}$/u;
const who = (r: { email: string | null; username: string }) => r.email ?? r.username;
const move = (r: MoveRow) => r.from.policy.label === r.to.policy.label ? `stays on ${r.to.policy.label}` : `${r.from.policy.label} → ${r.to.policy.label}`;
const capMove = (r: MoveRow) => (r.from.monthlyCap && r.to.monthlyCap && JSON.stringify(r.from.monthlyCap) !== JSON.stringify(r.to.monthlyCap) ? `cap ${capWords(r.from.monthlyCap, 'monthly')} → ${capWords(r.to.monthlyCap, 'monthly')}` : null);

function Results({ results, people, onRetry, busy }: { results: MemberResult[]; people: UserRow[]; onRetry?: () => void; busy?: boolean }) {
  const failed = results.filter((r) => !r.ok);
  const name = (u: string) => people.find((p) => p.username === u)?.email ?? u;
  return (
    <div className="space-y-2 text-sm">
      <p className={cn('flex items-center gap-2', failed.length ? 'text-bad' : 'text-fg')}>{!failed.length && <CheckCircle2 size={15} className="text-ok" aria-hidden />}{results.length - failed.length} of {results.length} done{failed.length ? `; ${failed.length} failed` : ''}. People feel it at their next gateway session.</p>
      <ul className="space-y-0.5 text-xs">{results.map((r) => <li key={`${r.change}-${r.username}`} className={r.ok ? 'text-fg-2' : 'text-bad'}>{name(r.username)}: {r.message}</li>)}</ul>
      {failed.length > 0 && onRetry && <button type="button" className={BTN} disabled={busy} onClick={onRetry}>{busy ? 'Retrying…' : 'Retry failed'}</button>}
    </div>
  );
}

export function CreateGroupSheet({ open, onClose, people, existing, reserved, canDraftPolicy, onCreated }: {
  open: boolean; onClose: () => void; people: UserRow[]; existing: string[]; reserved: string[]; canDraftPolicy: boolean;
  onCreated: (name: string, then: { policy: boolean; cap: boolean }) => void;
}) {
  const w = useGroupWrites();
  const [name, setName] = useState(''); const [desc, setDesc] = useState(''); const [members, setMembers] = useState<string[]>([]);
  const [policy, setPolicy] = useState(canDraftPolicy); const [cap, setCap] = useState(false);
  const [busy, setBusy] = useState(false); const [fieldErr, setFieldErr] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<{ name: string; results: MemberResult[] } | null>(null);
  const n = name.trim();
  const local = !n ? null : !GROUP_RE.test(n) ? 'Letters, digits and punctuation only, no spaces, up to 128 characters.' : reserved.includes(n) ? `${n} is reserved for Admin Center access.` : existing.includes(n) ? `A group named ${n} already exists.` : null;
  const create = async () => {
    setBusy(true); setErr(null); setFieldErr(null);
    try { const r = await w.create(n, desc, members); setDone({ name: r.created, results: r.results }); if (!r.results.some((x) => !x.ok)) onCreated(r.created, { policy, cap }); }
    catch (e) { const b = e instanceof ApiError ? (e.body as { field?: string; message?: string; detail?: string } | null) : null; if (b?.field === 'name' || /reserved|federated/.test(String(b?.detail ?? ''))) setFieldErr(b?.message ?? String(b?.detail)); else setErr(draftErrorMessage(e)); }
    finally { setBusy(false); }
  };
  return (
    <Sheet open={open} onClose={onClose} title="Create group" width={560}>
      {done ? (
        <div className="space-y-3 text-sm">
          <p className="flex items-center gap-2 text-fg"><CheckCircle2 size={15} className="text-ok" aria-hidden />Created {done.name} in Cognito.</p>
          {done.results.length > 0 && <Results results={done.results} people={people} />}
          <div className="flex justify-end gap-2">{done.results.some((x) => !x.ok) && <button type="button" className={BTN} onClick={() => onCreated(done.name, { policy, cap })}>Continue</button>}<button type="button" className={PRIMARY} onClick={onClose}>Done</button></div>
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <label className="block"><span className={lbl}>Name</span>
            <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="nurses-pilot" className={cn(FIELD, 'font-mono', (local || fieldErr) && 'border-bad')} />
            <span role={local || fieldErr ? 'alert' : undefined} className={cn('mt-1 block text-xs', local || fieldErr ? 'text-bad' : 'text-fg-3')}>{local ?? fieldErr ?? 'Exact and case-sensitive: policies and caps match this name. Lowercase-with-dashes recommended. Cognito can\'t rename a group later.'}</span></label>
          <label className="block"><span className={lbl}>Description</span><input aria-label="Description" value={desc} onChange={(e) => setDesc(e.target.value)} className={FIELD} /></label>
          <div><span className={lbl}>Add people now (optional)</span><PeoplePicker people={people} selected={members} onChange={setMembers} /></div>
          <div className="space-y-1.5"><span className={lbl}>Then</span>
            {/* Only offered where policy drafts can be edited; elsewhere it would be a checkbox that can't be ticked. */}
            {canDraftPolicy && <label className="flex items-start gap-2"><input type="checkbox" checked={policy} onChange={(e) => setPolicy(e.target.checked)} className="mt-0.5" />
              <span>Create a group policy for it <span className="text-xs text-fg-3">(opens a policy draft matching {n || 'the group'}, placed above the base)</span></span></label>}
            <label className="flex items-start gap-2"><input type="checkbox" checked={cap} onChange={(e) => setCap(e.target.checked)} className="mt-0.5" /><span>Set a spend cap for each member</span></label>
          </div>
          <p className="rounded-ctl border border-line border-l-[3px] border-l-accent px-3 py-2 text-xs text-fg-2">Creating the group is live in Cognito. Members feel it at their next gateway session.</p>
          {err && <p role="alert" className="text-bad">{err}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">{!busy && !n && <span className="mr-auto text-xs text-fg-3">Enter a group name.</span>}<button type="button" className={BTN} onClick={onClose}>Cancel</button><button type="button" className={PRIMARY} disabled={busy || !n || !!local} onClick={create}>{busy ? 'Creating…' : 'Create group'}</button></div>
        </div>
      )}
    </Sheet>
  );
}

export function AddPeopleSheet({ open, onClose, group, people }: { open: boolean; onClose: () => void; group: GroupRow; people: UserRow[] }) {
  const w = useGroupWrites();
  const [sel, setSel] = useState<string[]>([]);
  const preview = useGroupPreview(open ? group.name : null, sel);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const [results, setResults] = useState<MemberResult[] | null>(null);
  const members = new Set((group.members ?? []).map((m) => m.username));
  const rowFor = (u: string) => preview.data?.rows.find((r) => r.username === u);
  const run = async (list: string[]) => {
    setBusy(true); setErr(null);
    try { const r = await w.members(group.name, list, []); setResults((prev) => [...(prev ?? []).filter((p) => !list.includes(p.username)), ...r.results]); }
    catch (e) { setErr(draftErrorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet open={open} onClose={onClose} title={`Add people to ${group.name}`} width={560}>
      {results ? (
        <div className="space-y-3"><Results results={results} people={people} busy={busy} onRetry={() => run(results.filter((r) => !r.ok).map((r) => r.username))} />{err && <p role="alert" className="text-sm text-bad">{err}</p>}<div className="flex justify-end"><button type="button" className={PRIMARY} onClick={onClose}>Done</button></div></div>
      ) : (
        <div className="space-y-3 text-sm">
          <PeoplePicker people={people} selected={sel} onChange={setSel}
            disabledWhy={(p) => (members.has(p.username) ? 'already a member' : null)}
            note={(p) => { const r = rowFor(p.username); return sel.includes(p.username) ? (r ? move(r) : '…') : cantSignIn(accessOf(p)) ? ACCESS_LABEL[accessOf(p)].short.toLowerCase() : null; }} />
          {sel.length > 0 && preview.data && (
            <ul className="space-y-0.5 text-xs text-fg-2">{preview.data.rows.filter((r) => capMove(r) || r.suspended).map((r) => <li key={r.username}>{who(r)}: {[capMove(r), r.suspended ? 'suspended; takes effect if restored' : null].filter(Boolean).join(' · ')}</li>)}</ul>
          )}
          <p className="text-xs text-fg-3">Each selected row shows the policy the person moves from and to. Suspended people can be added; it takes effect if they're restored.</p>
          {err && <p role="alert" className="text-bad">{err}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">{!sel.length && <span className="mr-auto text-xs text-fg-3">Pick at least one person.</span>}<button type="button" className={BTN} onClick={onClose}>Cancel</button><button type="button" className={PRIMARY} disabled={busy || !sel.length} onClick={() => run(sel)}>{busy ? 'Adding…' : `Add ${sel.length} ${sel.length === 1 ? 'person' : 'people'}`}</button></div>
        </div>
      )}
    </Sheet>
  );
}

/** People bulk / Person page: add the chosen people to a group, or remove them from one. */
export function BulkGroupSheet({ open, onClose, mode, chosen, groups, people }: { open: boolean; onClose: () => void; mode: 'add' | 'remove'; chosen: UserRow[]; groups: string[]; people: UserRow[] }) {
  const w = useGroupWrites();
  const options = mode === 'remove' ? groups.filter((g) => chosen.some((p) => p.groups.includes(g))) : groups;
  const [group, setGroup] = useState(options[0] ?? '');
  const todo = chosen.filter((p) => (mode === 'add' ? !p.groups.includes(group) : p.groups.includes(group)));
  const skip = chosen.length - todo.length;
  const names = todo.map((p) => p.username);
  const preview = useGroupPreview(open && group ? group : null, mode === 'add' ? names : [], mode === 'remove' ? names : []);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const [results, setResults] = useState<MemberResult[] | null>(null);
  const run = async (list: string[]) => {
    setBusy(true); setErr(null);
    try { const r = await w.members(group, mode === 'add' ? list : [], mode === 'remove' ? list : []); setResults((prev) => [...(prev ?? []).filter((p) => !list.includes(p.username)), ...r.results]); }
    catch (e) { setErr(draftErrorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet open={open} onClose={onClose} title={mode === 'add' ? 'Add to group' : 'Remove from group'} width={540}>
      {results ? (
        <div className="space-y-3"><Results results={results} people={people} busy={busy} onRetry={() => run(results.filter((r) => !r.ok).map((r) => r.username))} />{err && <p role="alert" className="text-sm text-bad">{err}</p>}<div className="flex justify-end"><button type="button" className={PRIMARY} onClick={onClose}>Done</button></div></div>
      ) : (
        <div className="space-y-3 text-sm">
          {!options.length ? <p className="text-fg-3">{mode === 'add' ? 'No policy groups yet. Create one on Groups.' : 'Nobody selected is in a policy group.'}</p> : (
            // 72 groups at 5,000 people (scale test): a list to search, not one long select
            options.length > SEARCH_SELECT_AFTER
              ? <div><span className={lbl}>Group</span><SearchSelect label="Group" className="w-full" value={group} onChange={setGroup} placeholder="Search groups…" options={options.map((g) => ({ value: g, label: g }))} /></div>
              : <label className="block"><span className={lbl}>Group</span>
                <select aria-label="Group" value={group} onChange={(e) => setGroup(e.target.value)} className={FIELD}>{options.map((g) => <option key={g} value={g}>{g}</option>)}</select></label>
          )}
          {group && (
            <ul aria-label="Who moves" className="max-h-64 divide-y divide-line/60 overflow-y-auto rounded-ctl border border-line">
              {todo.map((p) => { const r = preview.data?.rows.find((x) => x.username === p.username); return (
                <li key={p.username} className="flex flex-wrap items-center gap-x-3 px-3 py-1.5 text-xs"><span className="min-w-0 flex-1 truncate text-sm text-fg">{p.email ?? p.username}</span><span className="text-fg-2">{r ? move(r) : '…'}</span>{r && capMove(r) && <span className="text-fg-3">{capMove(r)}</span>}</li>
              ); })}
              {!todo.length && <li className="px-3 py-2 text-xs text-fg-3">{mode === 'add' ? 'Everyone selected is already a member.' : 'Nobody selected is a member.'}</li>}
            </ul>
          )}
          {skip > 0 && todo.length > 0 && <p className="text-xs text-fg-3">{skip} {skip === 1 ? 'person is' : 'people are'} skipped ({mode === 'add' ? 'already a member' : 'not a member'}).</p>}
          {err && <p role="alert" className="text-bad">{err}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">{!busy && !group && <span className="mr-auto text-xs text-fg-3">Pick a group.</span>}<button type="button" className={BTN} onClick={onClose}>Cancel</button>
            <button type="button" className={PRIMARY} disabled={busy || !group || !todo.length} onClick={() => run(names)}>{busy ? 'Working…' : `${mode === 'add' ? 'Add' : 'Remove'} ${todo.length} ${todo.length === 1 ? 'person' : 'people'}`}</button></div>
        </div>
      )}
    </Sheet>
  );
}

export function RemoveMemberSheet({ open, onClose, group, member, people }: { open: boolean; onClose: () => void; group: string; member: { username: string; email: string | null }; people: UserRow[] }) {
  const w = useGroupWrites();
  const preview = useGroupPreview(open ? group : null, [], [member.username]);
  const r = preview.data?.rows[0];
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const [results, setResults] = useState<MemberResult[] | null>(null);
  return (
    <Sheet open={open} onClose={onClose} title={`Remove from ${group}?`} width={480}>
      {results ? <div className="space-y-3"><Results results={results} people={people} /><div className="flex justify-end"><button type="button" className={PRIMARY} onClick={onClose}>Done</button></div></div> : (
        <div className="space-y-3 text-sm">
          <p className="text-fg-2">{!r ? 'Working out where they land…' : <><span className="font-medium text-fg">{who(r)}</span> {r.from.policy.label === r.to.policy.label ? `stays on ${r.to.policy.label}` : <>moves from <b>{r.from.policy.label}</b> to <b>{r.to.policy.label}</b></>} at their next session{capMove(r) ? `, and their monthly ${capMove(r)}` : ''}.</>}</p>
          {err && <p role="alert" className="text-bad">{err}</p>}
          <div className="flex justify-end gap-2"><button type="button" className={BTN} onClick={onClose}>Cancel</button>
            <button type="button" className={PRIMARY} disabled={busy} onClick={async () => { setBusy(true); try { setResults((await w.members(group, [], [member.username])).results); } catch (e) { setErr(draftErrorMessage(e)); } finally { setBusy(false); } }}>{busy ? 'Removing…' : 'Remove'}</button></div>
        </div>
      )}
    </Sheet>
  );
}

/** Up to this many members, deleting a group lists each person; past it, one row per policy change with a count. */
const MOVES_LISTED = 10;
/** Who moves where if the group goes, as one row per (policy now → after) with how many people: engineering had
 *  1,900 members in the scale test, a sheet-long list that said the same thing 1,900 times. */
function MovesByPolicy({ moves }: { moves: MoveRow[] }) {
  const rows = new Map<string, { from: string; to: string; people: MoveRow[] }>();
  for (const m of moves) {
    const k = `${m.from.policy.label}\u0000${m.to.policy.label}`;
    (rows.get(k) ?? rows.set(k, { from: m.from.policy.label, to: m.to.policy.label, people: [] }).get(k)!).people.push(m);
  }
  const list = [...rows.values()].sort((a, b) => b.people.length - a.people.length);
  return (
    <table className="tbl" aria-label="Who moves">
      <thead><tr><th scope="col">Policy now</th><th scope="col">After</th><th scope="col" className="text-right">People</th></tr></thead>
      <tbody>{list.map((r) => (
        <tr key={`${r.from}→${r.to}`}>
          <td>{r.from}</td><td>{r.from === r.to ? <span className="text-fg-3">stays</span> : r.to}</td>
          <td className="text-right"><span className="tabular-nums">{r.people.length.toLocaleString('en-US')}</span>
            <span className="block text-xs text-fg-3">{r.people.slice(0, 2).map(who).join(', ')}{r.people.length > 2 ? ` and ${(r.people.length - 2).toLocaleString('en-US')} more` : ''}</span></td>
        </tr>
      ))}</tbody>
    </table>
  );
}

export function DeleteGroupSheet({ open, onClose, group, onDeleted }: { open: boolean; onClose: () => void; group: string; onDeleted: () => void }) {
  const w = useGroupWrites();
  const im = useGroupImpact(open ? group : null);
  const [typed, setTyped] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<Awaited<ReturnType<typeof w.remove>> | null>(null);
  return (
    <Sheet open={open} onClose={done ? onDeleted : onClose} title={`Delete group ${group}?`} width={560}>
      {done ? (
        <div className="space-y-3 text-sm">
          <p className="flex items-center gap-2 text-fg"><CheckCircle2 size={15} className="text-ok" aria-hidden />Deleted {done.deleted} in Cognito.</p>
          {done.caps.map((c) => <p key={c.id} className={c.ok ? 'text-fg-2' : 'text-bad'}>{c.period} cap: {c.message}</p>)}
          {done.capsUnknown && <p className="text-warn">Couldn't read its caps, so none were removed. Check Spend limits.</p>}
          <div className="flex justify-end"><button type="button" className={PRIMARY} onClick={onDeleted}>Done</button></div>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <p className="text-fg-2">Deleting <b>{group}</b> is immediate in Cognito and can't be undone. Recreating it later starts empty.</p>
          {im.isLoading ? <p className="text-fg-3">Working out the impact…</p> : im.data && (
            <>
              {im.data.moves.length > MOVES_LISTED ? <MovesByPolicy moves={im.data.moves} />
                : im.data.moves.length > 0 ? (
                <table className="tbl" aria-label="Who moves">
                  <thead><tr><th scope="col">Who</th><th scope="col">Policy now</th><th scope="col">After</th></tr></thead>
                  <tbody>{im.data.moves.map((m) => <tr key={m.username}><td>{who(m)}</td><td>{m.from.policy.label}</td><td>{m.to.policy.label}</td></tr>)}</tbody>
                </table>
              ) : <p className="text-fg-3">Nobody is in it.</p>}
              {im.data.policiesMatchingNobody.length > 0 && <p className="text-fg-2">Policies left matching nobody: <b>{im.data.policiesMatchingNobody.map((p) => p.label).join(', ')}</b> (they keep <span className="font-mono">groups: [{group}]</span>; the policy list then flags them).</p>}
              {im.data.caps === null ? <p className="text-warn">Its caps can't be read right now, so they won't be removed.</p> : im.data.caps.length > 0 && <p className="text-fg-2">Its caps are deleted: {im.data.caps.map((c) => `${c.amountUsd === null ? 'unlimited' : money(c.amountUsd)} ${c.period} per member`).join(', ')}.</p>}
            </>
          )}
          <label className="block"><span className={lbl}>Type the group name to delete</span><input aria-label="Type the group name to delete" value={typed} onChange={(e) => setTyped(e.target.value)} className={cn(FIELD, 'font-mono')} /></label>
          {err && <p role="alert" className="text-bad">{err}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">{!busy && typed !== group && <span className="mr-auto text-xs text-fg-3">Type the group name exactly to enable Delete.</span>}<button type="button" className={BTN} onClick={onClose}>Cancel</button>
            <button type="button" className={DANGER} disabled={busy || typed !== group || im.isLoading} onClick={async () => { setBusy(true); setErr(null); try { setDone(await w.remove(group)); } catch (e) { setErr(draftErrorMessage(e)); } finally { setBusy(false); } }}>{busy ? 'Deleting…' : 'Delete group'}</button></div>
        </div>
      )}
    </Sheet>
  );
}
