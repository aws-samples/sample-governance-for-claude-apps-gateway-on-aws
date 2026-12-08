// Groups: the Cognito groups policies and caps can match. A group selected in the list
// (?group=) opens its panel: members, the policy it selects, its caps and Delete. Writes are live in Cognito and
// the admin API. Console groups and federated <pool>_<IdP> groups are managed elsewhere and never listed.
import { useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Plus, X } from 'lucide-react';
import { Badge, Empty, Panel, Rows, cn } from '@/components/ui';
import { Page } from '@/components/page';
import { useQuotas, useUsers } from '@/lib/api';
import { useEditMode } from '@/lib/drafts';
import { useGroups, type GroupMember, type GroupRow, type GroupsResp } from '@/lib/groups';
import { DataTable } from '@/components/DataTable';
import type { ColumnDef } from '@tanstack/react-table';
import { usd } from '@/lib/caps';
import { keepRange } from '@/shell/nav';
import { useStartDraft } from '@/components/policy/edit/DraftsPanel';
import { startNewForGroup } from '@/components/policy/edit/start';
import { AddPeopleSheet, CreateGroupSheet, DeleteGroupSheet, RemoveMemberSheet } from '@/components/groups/GroupSheets';
import { SetCapSheet } from '@/components/people/SetCapSheet';
import { ACCESS_LABEL } from '@shared/access';

const BTN = 'inline-flex items-center gap-1 rounded-ctl border border-line bg-panel px-2 py-1 text-sm text-fg-2 hover:text-fg hover:bg-panel-2 disabled:opacity-50';
const PRIMARY = 'inline-flex items-center gap-1.5 rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50';
const Note = ({ tone = 'accent', children }: { tone?: 'accent' | 'warn'; children: React.ReactNode }) => (
  <div className={cn('rounded-ctl border border-line border-l-[3px] bg-panel px-3 py-2 text-sm text-fg-2', tone === 'warn' ? 'border-l-warn' : 'border-l-accent')}>{children}</div>
);
const monthly = (g: GroupRow) => g.caps?.find((c) => c.period === 'monthly');

/** The groups claim, and who owns membership. Hidden once confirmed. */
function ClaimCard({ d }: { d: GroupsResp }) {
  const { search } = useLocation();
  const c = d.claim;
  if (c.state === 'confirmed') return null;
  if (c.state === 'unknown') return <Note>Groups come from your identity provider ({c.issuer}{c.claim ? `, claim ${c.claim}` : ''}). Manage members there; this page shows the groups policies and caps name, read-only. Caps stay editable.</Note>;
  if (c.state === 'not_set') return (
    <Note tone="warn">The gateway doesn't read Cognito groups yet{c.claim ? ` (oidc.groups_claim is ${c.claim})` : ''}, so no group policy can match anyone. Set <span className="font-mono">oidc.groups_claim: cognito:groups</span> in gateway.yaml and redeploy the gateway. <Link to={keepRange('/access/sign-in', search)} className="text-accent">Sign-in setup →</Link></Note>
  );
  return <Note>Groups claim set to <span className="font-mono">{c.claim}</span>. Waiting for a member to sign in: confirmed when their settings fetch is served their group policy{c.reason ? ` (${c.reason})` : ''}.</Note>;
}

function PolicyLine({ g, editable }: { g: GroupRow; editable: boolean }) {
  const { search } = useLocation();
  const start = useStartDraft();
  const p = g.policy;
  if (p.state === 'selects') return <p className="text-sm text-fg-2">Members get <b className="text-fg">{p.label}</b> (first match).{p.partlyShadowed ? ` ${p.partlyShadowed} member${p.partlyShadowed === 1 ? '' : 's'} match an earlier policy first.` : ''} <Link to={keepRange(`/access/policies/${p.index}`, search)} className="text-accent">Open policy →</Link></p>;
  if (p.state === 'shadowed') return <Note tone="warn">Members of <b>{g.name}</b> match <b>{p.shadowedBy.label}</b> first, so the {p.label} policy never applies to them. <Link to={keepRange('/access/policies', search)} className="text-accent">Change order →</Link></Note>;
  return (
    <p className="text-sm text-fg-2">No policy uses this group: members get <b className="text-fg">{p.fallsTo.label}</b>. Caps still apply.{' '}
      {editable ? <button type="button" className="text-accent" disabled={!!start.busy} onClick={() => start.run('new', () => startNewForGroup(g.name), 'basics')}>Create a group policy</button> : <span className="text-fg-3">Create a group policy from the local Admin Center.</span>}
      {start.err && <span role="alert" className="ml-2 text-bad">{start.err}</span>}</p>
  );
}

export function Groups() {
  const g = useGroups();
  const users = useUsers();
  const quotas = useQuotas();
  const { editable } = useEditMode();
  const start = useStartDraft();
  const [params, setParams] = useSearchParams();
  const d = g.data;
  const writable = !!d?.writable && !d.managedElsewhere;
  const selected = d?.groups.find((x) => x.name === params.get('group')) ?? null;
  // Another group's members start at page 1 with no search (the member table keeps m-page / m-q in the URL).
  const select = (name: string | null) => { const n = new URLSearchParams(params); if (name) n.set('group', name); else n.delete('group'); for (const k of ['m-page', 'm-q', 'm-sort', 'm-rows']) n.delete(k); setParams(n, { replace: true }); };
  const groupCols = useMemo<ColumnDef<GroupRow, unknown>[]>(() => [
    { id: 'name', header: 'Group', accessorFn: (x) => x.name, meta: { className: 'w-full max-w-0' }, cell: ({ row: { original: x } }) => <div className="min-w-0"><button type="button" className="font-mono font-medium text-fg hover:text-accent" onClick={(e) => { e.stopPropagation(); select(x.name); }}>{x.name}</button>{x.description && <div className="truncate text-xs text-fg-3">{x.description}</div>}</div> },
    { id: 'members', header: () => <span className="block text-right">Members</span>, accessorFn: (x) => (x.members === null ? -1 : x.members.length), sortDescFirst: true, cell: ({ row: { original: x } }) => <span className="block text-right tabular-nums">{x.members === null ? '—' : x.members.length.toLocaleString('en-US')}</span> },
    { id: 'policy', header: 'Selects policy', enableSorting: false, cell: ({ row: { original: x } }) => (x.policy.state === 'selects' ? x.policy.label : x.policy.state === 'shadowed' ? <Badge sev="warn">shadowed</Badge> : <span className="text-fg-3">none</span>) },
    { id: 'cap', header: 'Monthly cap', enableSorting: false, cell: ({ row: { original: x } }) => (x.caps === null ? <span className="text-fg-3">unknown</span> : monthly(x) ? <span className="whitespace-nowrap">{usd(monthly(x)!.amountUsd)} each</span> : <span className="text-fg-3">none</span>) },
  ], [params]); // eslint-disable-line react-hooks/exhaustive-deps
  const memberCols = useMemo<ColumnDef<GroupMember, unknown>[]>(() => [
    { id: 'who', header: 'Person', accessorFn: (m) => m.email ?? m.username, meta: { className: 'w-full max-w-0' }, cell: ({ row: { original: m } }) => <span className="block truncate">{m.email ?? m.username}</span> },
    { id: 'state', header: 'State', enableSorting: false, cell: ({ row: { original: m } }) => (m.suspended ? <span title={ACCESS_LABEL[m.access ?? 'suspended'].detail}><Badge sev="off">{ACCESS_LABEL[m.access ?? 'suspended'].short.toLowerCase()}</Badge></span> : null) },
    ...(writable && selected ? [{ id: 'remove', header: () => <span className="sr-only">Remove</span>, enableSorting: false, size: 40, cell: ({ row: { original: m } }: { row: { original: GroupMember } }) => <button type="button" className="p-1 text-fg-3 hover:text-fg" aria-label={`Remove ${m.email ?? m.username} from ${selected.name}`} onClick={() => setSheet({ kind: 'remove', username: m.username, email: m.email })}><X size={13} /></button> } as ColumnDef<GroupMember, unknown>] : []),
  ], [writable, selected]);
  const [sheet, setSheet] = useState<null | { kind: 'create' } | { kind: 'add' } | { kind: 'remove'; username: string; email: string | null } | { kind: 'delete' } | { kind: 'cap'; group: string }>(null);
  const people = users.data?.users ?? [];
  const groupNames = useMemo(() => (d?.groups ?? []).map((x) => x.name), [d]);
  const reserved = d?.consoleGroups ?? [];

  const actions = writable ? <button type="button" className={PRIMARY} onClick={() => setSheet({ kind: 'create' })}><Plus size={14} aria-hidden /> Create group</button>
    : d && !d.writable ? <Badge sev="off">View only</Badge> : undefined;
  return (
    <Page actions={actions}>
      {g.error && <Empty title="Groups unavailable" detail={(g.error as Error).message} />}
      {!d ? (!g.error && <Rows n={4} />) : (
        <>
          <ClaimCard d={d} />
          {!!d.directory?.failedGroups.length && (
            <Note tone="warn">Members of {d.directory.failedGroups.length.toLocaleString('en-US')} group{d.directory.failedGroups.length === 1 ? '' : 's'} ({d.directory.failedGroups.slice(0, 3).join(', ')}{d.directory.failedGroups.length > 3 ? ', …' : ''}) couldn&apos;t be read from Cognito just now, so they show as they were at the read before. The directory is read again every few minutes.</Note>
          )}
          {!d.groups.length ? (
            <Panel title="Groups">
              <div className="space-y-2 py-6 text-center text-sm">
                <p className="font-semibold text-fg">No groups yet</p>
                <p className="text-fg-2">Groups let a set of people get their own policy and spend cap. Create one, add people, then make a group policy that matches it.</p>
                {writable && <button type="button" className={PRIMARY} onClick={() => setSheet({ kind: 'create' })}><Plus size={14} aria-hidden /> Create group</button>}
                <p className="text-xs text-fg-3">{reserved.join(' and ')} control Admin Center access and are managed from People.</p>
              </div>
            </Panel>
          ) : (
            <div className={cn('grid gap-4', selected && 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]')}>
              <Panel title="Groups" subtitle={`${d.groups.length.toLocaleString('en-US')} group${d.groups.length === 1 ? '' : 's'}`}>
                <DataTable<GroupRow> id="groups-v1" urlState="g-" label="Groups" data={d.groups} columns={groupCols} rowId={(x) => x.name} onRow={(x) => select(x.name)}
                  rowClass={(x) => (selected?.name === x.name ? 'bg-accent/5 shadow-[inset_3px_0_0_rgb(var(--accent))]' : undefined)}
                  searchable={d.groups.length > 10 ? 'Search groups…' : undefined} searchFn={(x, s) => x.name.toLowerCase().includes(s) || (x.description ?? '').toLowerCase().includes(s)} pagerWhenNeeded />
                {!d.capsAvailable && <p className="px-1 pt-2 text-xs text-fg-3">Caps unavailable: {d.capsMessage}</p>}
              </Panel>
              {selected && (
                <Panel title={selected.name} subtitle={selected.description ?? undefined} right={<span className="flex gap-2">{writable && <button type="button" className={cn(BTN, 'text-bad')} onClick={() => setSheet({ kind: 'delete' })}>Delete group</button>}<button type="button" className={BTN} onClick={() => select(null)} aria-label="Close group"><X size={13} /></button></span>}>
                  <div className="space-y-4">
                    <section aria-label="Members" className="space-y-1.5">
                      <h3 className="text-xs font-medium text-fg-3">Members{selected.members?.length ? ` · ${selected.members.length.toLocaleString('en-US')}` : ''}</h3>
                      {selected.members === null ? <p className="text-sm text-fg-3">Managed in your identity provider.</p>
                        : !selected.members.length ? <p className="rounded-ctl border border-line px-3 py-2 text-sm text-fg-3">Nobody yet.</p> : (
                        <DataTable<GroupMember> id="group-members-v1" urlState="m-" label={`Members of ${selected.name}`} dense data={selected.members} columns={memberCols} rowId={(m) => m.username}
                          defaultSort={{ id: 'who' }} searchable={selected.members.length > 10 ? 'Search members…' : undefined} searchFn={(m, s) => (m.email ?? '').toLowerCase().includes(s) || m.username.toLowerCase().includes(s)} pagerWhenNeeded />
                      )}
                      {writable && <button type="button" className={BTN} onClick={() => setSheet({ kind: 'add' })}><Plus size={12} aria-hidden /> Add people</button>}
                    </section>
                    <section aria-label="Policy" className="space-y-1.5"><h3 className="text-xs font-medium text-fg-3">Policy</h3><PolicyLine g={selected} editable={editable} /></section>
                    <section aria-label="Spend cap for each member" className="space-y-1.5">
                      <h3 className="text-xs font-medium text-fg-3">Spend cap for each member</h3>
                      {selected.caps === null ? <p className="text-sm text-fg-3">Unknown: {d.capsMessage}</p> : (
                        <p className="text-sm text-fg-2">{selected.caps.length ? selected.caps.map((c) => `${usd(c.amountUsd)} ${c.period}`).join(' · ') : 'None'}
                          {quotas.data?.writable && <> · <button type="button" className="text-accent" onClick={() => setSheet({ kind: 'cap', group: selected.name })}>Change</button></>}</p>
                      )}
                      <p className="text-xs text-fg-3">Per member, not shared. A member's own cap beats the group's.</p>
                    </section>
                  </div>
                </Panel>
              )}
            </div>
          )}
        </>
      )}
      {d && sheet?.kind === 'create' && (
        <CreateGroupSheet open onClose={() => setSheet(null)} people={people} existing={groupNames} reserved={reserved} canDraftPolicy={editable}
          onCreated={(name, then) => { select(name); if (then.cap) setSheet({ kind: 'cap', group: name }); else setSheet(null); if (then.policy && editable) void start.run('new', () => startNewForGroup(name), 'basics'); }} />
      )}
      {selected && sheet?.kind === 'add' && <AddPeopleSheet open onClose={() => setSheet(null)} group={selected} people={people} />}
      {selected && sheet?.kind === 'remove' && <RemoveMemberSheet open onClose={() => setSheet(null)} group={selected.name} member={sheet} people={people} />}
      {selected && sheet?.kind === 'delete' && <DeleteGroupSheet open onClose={() => setSheet(null)} group={selected.name} onDeleted={() => { setSheet(null); select(null); }} />}
      {d && sheet?.kind === 'cap' && (
        <SetCapSheet open onClose={() => setSheet(null)} initial={{ scope: 'rbac_group', group: sheet.group }} lockScope groups={[...new Set([...groupNames, sheet.group])]} people={people}
          limits={quotas.data?.limits ?? null} groupLimitMode={d.groupLimitMode} />
      )}
      {start.err && <p role="alert" className="text-sm text-bad">{start.err}</p>}
    </Page>
  );
}
