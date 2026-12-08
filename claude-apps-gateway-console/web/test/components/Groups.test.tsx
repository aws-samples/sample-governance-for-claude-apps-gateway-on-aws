// Groups page states and sheets, and the Set a cap sheet.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { UserRow } from '@/lib/api';
import type { CapPreview, GroupsResp, Landing, MoveRow } from '@/lib/groups';
import { Groups } from '@/pages/access/Groups';
import { BulkGroupSheet, CreateGroupSheet, DeleteGroupSheet } from '@/components/groups/GroupSheets';
import { SetCapSheet } from '@/components/people/SetCapSheet';
import { q, renderWithProviders } from '../utils';

const w = vi.hoisted(() => ({ create: vi.fn(), members: vi.fn(), remove: vi.fn(), setCap: vi.fn() }));
const g = vi.hoisted(() => ({ useGroups: vi.fn(), useGroupPreview: vi.fn(), useGroupImpact: vi.fn(), useCapPreview: vi.fn() }));
vi.mock('@/lib/groups', async (orig) => ({ ...(await orig<typeof import('@/lib/groups')>()), ...g, useGroupWrites: () => ({ create: w.create, members: w.members, remove: w.remove }), useSetCap: () => w.setCap }));
const a = vi.hoisted(() => ({ useUsers: vi.fn(), useQuotas: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...a }));
const e = vi.hoisted(() => ({ useEditMode: vi.fn() }));
vi.mock('@/lib/drafts', async (orig) => ({ ...(await orig<typeof import('@/lib/drafts')>()), ...e }));

const person = (username: string, email: string, groups: string[] = [], extra: Partial<UserRow> = {}) => ({ username, sub: `sub-${username}`, email, groups, enabled: true, status: 'CONFIRMED', offboarding: null, ...extra }) as unknown as UserRow;
const PEOPLE = [person('u1', 'avery@example.com', ['gw-test']), person('u2', 'riley@example.com'), person('u3', 'morgan@example.com')];
const base: GroupsResp = {
  groups: [{ name: 'gw-test', description: 'Testing', created: null, members: [{ username: 'u1', sub: 'sub-u1', email: 'avery@example.com', status: 'CONFIRMED', enabled: true, suspended: false }], policy: { state: 'selects', index: 0, label: 'Testers' }, caps: [{ id: 'spl_g', period: 'monthly', amountUsd: 500 }] }],
  claim: { state: 'confirmed', claim: 'cognito:groups', lastServed: null }, groupMatch: 'directory', managedElsewhere: false, writable: true, capsAvailable: true, capsMessage: null, groupLimitMode: 'min', consoleGroups: ['console-admins', 'console-viewers'],
};
const BASE_LANDING: Landing = { policy: { index: 1, label: 'Everyone (base)' }, monthlyCap: { amountUsd: null, source: null } };
const TESTERS_LANDING: Landing = { policy: { index: 0, label: 'Testers' }, monthlyCap: { amountUsd: 500, source: { type: 'rbac_group', group: 'gw-test' } } };
const moveRow = (u: UserRow, from = BASE_LANDING, to = TESTERS_LANDING): MoveRow => ({ username: u.username, sub: u.sub, email: u.email, suspended: false, from, to });
beforeEach(() => {
  for (const f of Object.values(w)) f.mockReset();
  g.useGroups.mockReturnValue(q(base));
  g.useGroupPreview.mockImplementation((_g: string | null, add: string[], remove: string[] = []) => q({ rows: [...add.map((u) => moveRow(PEOPLE.find((p) => p.username === u)!)), ...remove.map((u) => moveRow(PEOPLE.find((p) => p.username === u)!, TESTERS_LANDING, BASE_LANDING))] }));
  g.useGroupImpact.mockReturnValue(q({ group: 'gw-test', moves: [moveRow(PEOPLE[0], TESTERS_LANDING, BASE_LANDING)], policiesMatchingNobody: [{ index: 0, label: 'Testers' }], caps: [{ id: 'spl_g', period: 'monthly', amountUsd: 500 }] }));
  a.useUsers.mockReturnValue(q({ users: PEOPLE }));
  a.useQuotas.mockReturnValue(q({ writable: true, limits: [] }));
  e.useEditMode.mockReturnValue({ editable: false, loading: false, meta: undefined });
});

describe('Groups page', () => {
  test('list and panel: members, the policy it selects, caps; Admin Center groups are not listed', () => {
    renderWithProviders(<Groups />, { route: '/access/groups?group=gw-test' });
    const rows = within(screen.getByRole('table', { name: 'Groups' })).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('gw-test');
    expect(rows[0]).toHaveTextContent('Testers');
    expect(rows[0]).toHaveTextContent('$500 each');
    expect(screen.getByRole('region', { name: 'Members' })).toHaveTextContent('avery@example.com');
    expect(screen.getByRole('region', { name: 'Policy' })).toHaveTextContent('Members get Testers (first match).');
    expect(screen.getByRole('region', { name: 'Spend cap for each member' })).toHaveTextContent('$500 monthly');
    expect(screen.getByRole('button', { name: /Create group/ })).toBeInTheDocument();
  });
  test('claim states, shadowed and no-policy groups', () => {
    g.useGroups.mockReturnValue(q({ ...base, claim: { state: 'waiting', claim: 'cognito:groups' }, groups: [
      { ...base.groups[0], policy: { state: 'shadowed', index: 1, label: 'Nurses', shadowedBy: { index: 0, label: 'Clinicians' } } },
      { ...base.groups[0], name: 'unused', members: [], policy: { state: 'none', index: null, label: null, fallsTo: { index: 2, label: 'Everyone (base)' } } },
    ] }));
    renderWithProviders(<Groups />, { route: '/access/groups?group=gw-test' });
    expect(screen.getByText(/Waiting for a member to sign in/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Policy' })).toHaveTextContent('match Clinicians first, so the Nurses policy never applies to them');
    fireEvent.click(screen.getByRole('button', { name: 'unused' }));
    expect(screen.getByRole('region', { name: 'Policy' })).toHaveTextContent('No policy uses this group: members get Everyone (base).');
  });
  test('claim not set, another IdP, and view only', () => {
    g.useGroups.mockReturnValue(q({ ...base, claim: { state: 'not_set', claim: null } }));
    const { unmount } = renderWithProviders(<Groups />, { route: '/access/groups' });
    expect(screen.getByText(/doesn't read Cognito groups yet/)).toBeInTheDocument();
    unmount();
    g.useGroups.mockReturnValue(q({ ...base, managedElsewhere: true, claim: { state: 'unknown', claim: 'groups', issuer: 'https://example.okta.com' }, groups: [{ ...base.groups[0], members: null }] }));
    const r2 = renderWithProviders(<Groups />, { route: '/access/groups?group=gw-test' });
    expect(screen.getByText(/Groups come from your identity provider/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create group/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add people/ })).toBeNull();
    r2.unmount();
    g.useGroups.mockReturnValue(q({ ...base, writable: false }));
    a.useQuotas.mockReturnValue(q({ writable: false, limits: [] }));
    renderWithProviders(<Groups />, { route: '/access/groups?group=gw-test' });
    expect(screen.getByText('View only')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete group/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
  });
  test('remove a member: the confirm says where they land', async () => {
    w.members.mockResolvedValue({ results: [{ username: 'u1', change: 'remove', ok: true, message: 'Removed.' }], lands: '' });
    renderWithProviders(<Groups />, { route: '/access/groups?group=gw-test' });
    fireEvent.click(screen.getByRole('button', { name: 'Remove avery@example.com from gw-test' }));
    const sheet = screen.getByRole('dialog');
    expect(sheet).toHaveTextContent('avery@example.com moves from Testers to Everyone (base) at their next session, and their monthly cap $500.00 monthly (group gw-test) → no cap.');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(w.members).toHaveBeenCalledWith('gw-test', [], ['u1']));
  });
});

describe('group sheets', () => {
  test('create: field checks, then results; reserved names are refused before sending', async () => {
    w.create.mockResolvedValue({ created: 'nurses-pilot', results: [{ username: 'u2', change: 'add', ok: true, message: 'Added.' }], lands: '' });
    const onCreated = vi.fn();
    renderWithProviders(<CreateGroupSheet open onClose={() => undefined} people={PEOPLE} existing={['gw-test']} reserved={['console-admins', 'console-viewers']} canDraftPolicy={false} onCreated={onCreated} />);
    const name = screen.getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'console-viewers' } });
    expect(screen.getByRole('alert')).toHaveTextContent('reserved for Admin Center access');
    fireEvent.change(name, { target: { value: 'gw-test' } });
    expect(screen.getByRole('alert')).toHaveTextContent('A group named gw-test already exists.');
    fireEvent.change(name, { target: { value: 'nurses pilot' } });
    expect(screen.getByRole('button', { name: 'Create group' })).toBeDisabled();
    fireEvent.change(name, { target: { value: 'nurses-pilot' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Clinical pilot' } });
    fireEvent.click(screen.getByLabelText('riley@example.com'));
    // policy drafts can't be edited here: the option isn't offered at all (not a greyed-out checkbox)
    expect(screen.queryByLabelText(/Create a group policy for it/)).toBeNull();
    fireEvent.click(screen.getByLabelText('Set a spend cap for each member'));
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(w.create).toHaveBeenCalledWith('nurses-pilot', 'Clinical pilot', ['u2']));
    expect(onCreated).toHaveBeenCalledWith('nurses-pilot', { policy: false, cap: true });
  });
  test('bulk add: shows who moves, skips members, reports per person with Retry failed', async () => {
    w.members.mockResolvedValueOnce({ results: [{ username: 'u2', change: 'add', ok: true, message: 'Added.' }, { username: 'u3', change: 'add', ok: false, message: 'This person isn\'t in the user pool.' }], lands: '' })
      .mockResolvedValueOnce({ results: [{ username: 'u3', change: 'add', ok: true, message: 'Added.' }], lands: '' });
    renderWithProviders(<BulkGroupSheet open onClose={() => undefined} mode="add" chosen={PEOPLE} groups={['gw-test']} people={PEOPLE} />);
    const list = screen.getByRole('list', { name: 'Who moves' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'riley@example.comEveryone (base) → Testerscap no cap → $500.00 monthly (group gw-test)',
      'morgan@example.comEveryone (base) → Testerscap no cap → $500.00 monthly (group gw-test)',
    ]);
    expect(screen.getByText('1 person is skipped (already a member).')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 people' }));
    await waitFor(() => expect(screen.getByText(/1 of 2 done; 1 failed/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(w.members).toHaveBeenLastCalledWith('gw-test', ['u3'], []));
    await waitFor(() => expect(screen.getByText(/2 of 2 done/)).toBeInTheDocument());
  });
  test('delete: impact, then the typed name', async () => {
    w.remove.mockResolvedValue({ deleted: 'gw-test', caps: [{ id: 'spl_g', period: 'monthly', ok: true, message: 'Cap removed.' }], capsUnknown: false });
    renderWithProviders(<DeleteGroupSheet open onClose={() => undefined} group="gw-test" onDeleted={() => undefined} />);
    expect(screen.getByRole('table', { name: 'Who moves' })).toHaveTextContent('avery@example.comTestersEveryone (base)');
    expect(screen.getByRole('dialog')).toHaveTextContent('Policies left matching nobody: Testers');
    expect(screen.getByRole('dialog')).toHaveTextContent('Its caps are deleted: $500.00 monthly per member.');
    const del = screen.getByRole('button', { name: 'Delete group' });
    expect(del).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Type the group name to delete'), { target: { value: 'gw-test' } });
    fireEvent.click(del);
    await waitFor(() => expect(screen.getByText('monthly cap: Cap removed.')).toBeInTheDocument());
  });
});

// 5,000 people (scale test): engineering had 1,900 members and there were 72 groups.
describe('group sheets at directory scale', () => {
  test('deleting a big group: one row per policy change with a count and two names, not 1,900 rows', () => {
    const many = Array.from({ length: 1900 }, (_, i) => person(`e${i}`, `eng.${i}@example.com`, ['engineering']));
    const STAYS: Landing = BASE_LANDING;
    g.useGroupImpact.mockReturnValue(q({ group: 'engineering', moves: many.map((p, i) => (i < 1850 ? moveRow(p, TESTERS_LANDING, BASE_LANDING) : moveRow(p, STAYS, STAYS))), policiesMatchingNobody: [], caps: [] }));
    renderWithProviders(<DeleteGroupSheet open onClose={() => undefined} group="engineering" onDeleted={() => undefined} />);
    const rows = within(screen.getByRole('table', { name: 'Who moves' })).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([
      'TestersEveryone (base)1,850eng.0@example.com, eng.1@example.com and 1,848 more',
      'Everyone (base)stays50eng.1850@example.com, eng.1851@example.com and 48 more',
    ]);
  });
  test('a small group still lists each person', () => {
    renderWithProviders(<DeleteGroupSheet open onClose={() => undefined} group="gw-test" onDeleted={() => undefined} />);
    expect(screen.getByRole('table', { name: 'Who moves' })).toHaveTextContent('avery@example.comTestersEveryone (base)');
  });
  test('adding people to a group with 72 to choose from: a searchable list, not a 72-option select', () => {
    const groups = Array.from({ length: 72 }, (_, i) => `team-${String(i).padStart(2, '0')}`);
    renderWithProviders(<BulkGroupSheet open onClose={() => undefined} mode="add" chosen={PEOPLE} groups={groups} people={PEOPLE} />);
    expect(screen.queryByRole('combobox', { name: 'Group' })).toBeNull(); // no <select>
    fireEvent.click(screen.getByRole('button', { name: 'Group: team-00' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Search group' }), { target: { value: 'team-4' } });
    const options = within(screen.getByRole('listbox', { name: 'Group' })).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(Array.from({ length: 10 }, (_, i) => `team-4${i}`));
    fireEvent.click(options[1]);
    expect(screen.getByRole('button', { name: 'Group: team-41' })).toBeInTheDocument();
  });
});

describe('SetCapSheet', () => {
  const preview = (rows: Partial<CapPreview['rows'][number]>[]): CapPreview => ({ period: 'weekly', spendAvailable: true, rows: rows.map((r) => ({ sub: 'sub-u1', email: 'avery@example.com', username: 'u1', suspended: false, spendUsd: 89.49, before: { amountUsd: null, source: null }, after: { amountUsd: 50, source: { type: 'rbac_group', group: 'gw-test' } }, changes: true, over: true, ...r })) });
  test('group weekly cap: preview names who is over; the red button says how many it stops', async () => {
    g.useCapPreview.mockReturnValue(q(preview([{}])));
    w.setCap.mockResolvedValue({ results: [{ target: 'group:gw-test', ok: true, message: 'Cap set.' }], capUsd: 50, lands: '' });
    const onClose = vi.fn();
    renderWithProviders(<SetCapSheet open onClose={onClose} initial={{ scope: 'rbac_group', group: 'gw-test' }} groups={['gw-test']} people={PEOPLE} limits={[]} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Weekly' }));
    fireEvent.change(screen.getByLabelText('Weekly cap (USD)'), { target: { value: '50' } });
    const btn = await screen.findByRole('button', { name: 'Set group cap and stop 1 person' }, { timeout: 2000 });
    expect(screen.getByRole('list', { name: 'Preview' })).toHaveTextContent('avery@example.comno cap → $50.00spent $89.49 · 179% of the new cap · stopped');
    expect(screen.getByText(/avery has already spent \$89\.49 this week\./)).toBeInTheDocument();
    expect(btn.className).toContain('bg-bad');
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    await waitFor(() => expect(w.setCap).toHaveBeenCalledWith({ scope: 'rbac_group', group: 'gw-test' }, 'weekly', 50, { 'group:gw-test': { id: null, amountUsd: null } }));
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3500 });
    expect(await screen.findByText(/Set the gw-test weekly cap to \$50\.00/)).toBeInTheDocument();
  });
  test('empty removes the existing cap at that level; invalid amounts are refused', async () => {
    g.useCapPreview.mockReturnValue(q(preview([{ over: false, after: { amountUsd: null, source: null }, before: { amountUsd: 100, source: { type: 'organization' } } }])));
    renderWithProviders(<SetCapSheet open onClose={() => undefined} initial={{ scope: 'organization' }} groups={['gw-test']} people={PEOPLE}
      limits={[{ id: 'spl_o', type: 'spend_limit', scope: { type: 'organization' }, amount: '10000', amountUsd: 100, period: 'monthly' }]} />);
    const amount = screen.getByLabelText('Monthly cap (USD)');
    expect(amount).toHaveValue('100');
    expect(screen.getByText(/\$100\.00 → \$100\.00 monthly/)).toBeInTheDocument();
    fireEvent.change(amount, { target: { value: 'ten' } });
    expect(screen.getByText('Enter an amount such as 50 or 12.50.')).toBeInTheDocument();
    fireEvent.change(amount, { target: { value: '' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove organization cap' })).toBeEnabled());
  });
});
