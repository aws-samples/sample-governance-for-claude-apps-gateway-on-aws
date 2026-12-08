// Set a cap: preview failure, per-target results with Retry for the failures only, a panel
// that can't close mid-save, the unsent-input guard, "changed since you opened it" (409), the amount kept across
// period/scope changes, the 200-person limit, the windowed people list and the searchable group list.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type SpendLimit, type UserRow } from '@/lib/api';
import { CapConflictError, type CapPreview } from '@/lib/groups';
import { SetCapSheet } from '@/components/people/SetCapSheet';
import { q, renderWithProviders } from '../utils';

const w = vi.hoisted(() => ({ setCap: vi.fn(), useCapPreview: vi.fn() }));
vi.mock('@/lib/groups', async (orig) => ({ ...(await orig<typeof import('@/lib/groups')>()), useCapPreview: w.useCapPreview, useSetCap: () => w.setCap }));

const person = (username: string, email: string, groups: string[] = []) => ({ username, sub: `sub-${username}`, email, groups, enabled: true, status: 'CONFIRMED', offboarding: null }) as unknown as UserRow;
const PEOPLE = [person('u1', 'avery@example.com', ['gw-test']), person('u2', 'riley@example.com', ['console-viewers']), person('u3', 'morgan@example.com', ['console-viewers'])];
const LIMITS: SpendLimit[] = [
  { id: 'spl_h', type: 'spend_limit', scope: { type: 'user', user_id: 'sub-u2' }, amount: '1500', amountUsd: 15, period: 'monthly' },
  { id: 'spl_k', type: 'spend_limit', scope: { type: 'user', user_id: 'sub-u3' }, amount: '1500', amountUsd: 15, period: 'monthly' },
  { id: 'spl_g', type: 'spend_limit', scope: { type: 'rbac_group', rbac_group_id: 'gw-test' }, amount: '50000', amountUsd: 500, period: 'monthly' },
];
const row = (sub: string, email: string, spendUsd: number, before: number | null, after: number | null, over = false) => ({ sub, email, username: sub.slice(4), suspended: false, spendUsd, before: { amountUsd: before, source: before == null ? null : { type: 'user' as const } }, after: { amountUsd: after, source: after == null ? null : { type: 'user' as const } }, changes: before !== after, over });
const preview = (rows: CapPreview['rows'], summary?: CapPreview['summary']): CapPreview => ({ period: 'monthly', spendAvailable: true, rows, summary });
const TWO = preview([row('sub-u2', 'riley@example.com', 6.84, 15, 25), row('sub-u3', 'morgan@example.com', 1.52, 15, 25)]);
const ok = (target: string) => ({ results: [{ target, ok: true, message: 'Cap set.', auditId: `aud_${target}` }], capUsd: 25, lands: '' });

beforeEach(() => { w.setCap.mockReset(); w.useCapPreview.mockReset(); w.useCapPreview.mockReturnValue(q(TWO)); });
const sheet = (props: Partial<Parameters<typeof SetCapSheet>[0]> = {}) => {
  const onClose = vi.fn();
  renderWithProviders(<SetCapSheet open onClose={onClose} initial={{ scope: 'user', users: ['sub-u2', 'sub-u3'] }} lockScope groups={['gw-test', 'console-viewers']} people={PEOPLE} limits={LIMITS} {...props} />);
  return onClose;
};
const typeAmount = (label: string, v: string) => fireEvent.change(screen.getByLabelText(label), { target: { value: v } });

describe('preview', () => {
  test('lists what changes with the spend; never pretends nobody changes when it failed (Set disabled, API message shown)', async () => {
    sheet();
    typeAmount('Monthly cap (USD)', '25');
    const list = screen.getByRole('list', { name: 'Preview' });
    expect(list).toHaveTextContent('riley@example.com$15.00 → $25.00spent $6.84 · 27% of the new cap');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set cap for 2 people' })).toBeEnabled());
    const refetch = vi.fn(async () => {});
    w.useCapPreview.mockReturnValue({ ...q<CapPreview>(undefined, { error: new ApiError(502, { message: 'gateway: upstream timed out' }) }), refetch });
    typeAmount('Monthly cap (USD)', '26');
    expect(await screen.findByText("Couldn't work out who this changes.")).toBeInTheDocument();
    expect(screen.getByText('gateway: upstream timed out')).toBeInTheDocument();
    expect(screen.queryByText(/Nobody changes/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Set cap for 2 people' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalled();
  });
  test('waits 0.4 s after typing before asking again (debounced key)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      sheet();
      const calls = () => w.useCapPreview.mock.calls.map((c) => c[2]);
      typeAmount('Monthly cap (USD)', '2'); typeAmount('Monthly cap (USD)', '25');
      expect(calls()).not.toContain(25);
      expect(screen.getByRole('button', { name: 'Set cap for 2 people' })).toBeDisabled(); // still settling
      act(() => { vi.advanceTimersByTime(399); });
      expect(calls()).not.toContain(25);
      act(() => { vi.advanceTimersByTime(1); });
      expect(calls()).toContain(25);
      expect(calls()).not.toContain(2);
    } finally { vi.useRealTimers(); }
  });
  test('at most 50 listed, "+N more" and a total line; red "Set cap and stop N" only when someone would be over', async () => {
    const many = Array.from({ length: 50 }, (_, i) => row(`sub-x${i}`, `p${i}@x.test`, 30, null, 5, true));
    w.useCapPreview.mockReturnValue(q(preview(many, { people: 300, changes: 260, over: 120, keep: 40, suspended: 0 })));
    sheet();
    typeAmount('Monthly cap (USD)', '5');
    expect(within(screen.getByRole('list', { name: 'Preview' })).getAllByRole('listitem')).toHaveLength(50);
    expect(screen.getByText(/\+210 more · 260 people change, 120 already over; 40 others keep their cap\./)).toBeInTheDocument();
    const btn = await screen.findByRole('button', { name: 'Set cap and stop 120 people' });
    expect(btn.className).toContain('bg-bad');
  });
});

describe('saving', () => {
  test('locked while saving: Esc and ✕ do nothing, the button counts; all succeeded → results for 2 s, then closes (07·4b)', async () => {
    let resolve!: (v: unknown) => void;
    w.setCap.mockImplementationOnce(() => new Promise((r) => { resolve = r; })).mockResolvedValueOnce(ok('sub-u3'));
    const onClose = sheet();
    typeAmount('Monthly cap (USD)', '25');
    const btn = screen.getByRole('button', { name: 'Set cap for 2 people' });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByRole('button', { name: 'Setting caps… 0 of 2' })).toBeDisabled();
    expect(screen.getByLabelText('Monthly cap (USD)')).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { resolve(ok('sub-u2')); });
    expect(await screen.findByRole('dialog', { name: 'Caps set for 2 people' })).toHaveTextContent('Live on their next request. Closing in 2 s…');
    expect(screen.getByRole('list', { name: 'Results' })).toHaveTextContent('riley@example.com · $25.00 monthly');
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3500 });
    expect(w.setCap.mock.calls.map((c) => c[0])).toEqual([{ scope: 'user', users: ['sub-u2'] }, { scope: 'user', users: ['sub-u3'] }]);
    // What the panel showed goes with the first batch, for every target.
    expect(w.setCap.mock.calls[0][3]).toEqual({ 'sub-u2': { id: 'spl_h', amountUsd: 15 }, 'sub-u3': { id: 'spl_k', amountUsd: 15 } });
    expect(w.setCap.mock.calls[1][3]).toBeUndefined();
    expect((await screen.findAllByText(/Caps set for 2 people/)).length).toBeGreaterThan(0);
  });
  test('all set: Done closes at once, without waiting the 2 s', async () => {
    w.setCap.mockResolvedValueOnce(ok('sub-u2'));
    const onClose = sheet({ initial: { scope: 'user', users: ['sub-u2'] } });
    typeAmount('Monthly cap (USD)', '25');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set cap for 1 person' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Set cap for 1 person' }));
    await screen.findByText(/Closing in 2 s…/);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  test('slow gateway (over 10 s): Keep waiting hides the offer; Close and notify me when done is there too (07·3)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      w.setCap.mockImplementationOnce(() => new Promise(() => {}));
      sheet({ initial: { scope: 'user', users: ['sub-u2'] } });
      typeAmount('Monthly cap (USD)', '25');
      act(() => { vi.advanceTimersByTime(500); });
      fireEvent.click(screen.getByRole('button', { name: 'Set cap for 1 person' }));
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(screen.getByText(/The gateway is taking a while\./)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Close and notify me when done' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Keep waiting' }));
      expect(screen.queryByText(/The gateway is taking a while\./)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Setting cap…' })).toBeDisabled();
    } finally { vi.useRealTimers(); }
  });
  test('partly failed: per-person results, and Retry resends only the failure', async () => {
    w.setCap.mockResolvedValueOnce(ok('sub-u2')).mockResolvedValueOnce({ results: [{ target: 'sub-u3', ok: false, message: 'gateway: rate limited' }], capUsd: 25, lands: '' });
    const onClose = sheet();
    typeAmount('Monthly cap (USD)', '25');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set cap for 2 people' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Set cap for 2 people' }));
    expect(await screen.findByText('Caps set for 1 of 2')).toBeInTheDocument();
    const results = screen.getByRole('list', { name: 'Results' });
    expect(results).toHaveTextContent('riley@example.com · $25.00 monthly · live on the next request');
    expect(results).toHaveTextContent('morgan@example.com · not changed');
    expect(screen.getByText(/The list and the change history now show riley's new cap\./)).toBeInTheDocument();
    expect(results).toHaveTextContent('gateway: rate limited');
    w.setCap.mockResolvedValueOnce(ok('sub-u3'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry morgan' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3500 });
    expect(w.setCap.mock.calls[2][0]).toEqual({ scope: 'user', users: ['sub-u3'] });
    expect(w.setCap.mock.calls[2][3]).toEqual({ 'sub-u3': { id: 'spl_k', amountUsd: 15 } });
  });
  test('changed since you opened it (409): nothing sent, both values shown; "Set $25.00 anyway" expects the new one', async () => {
    w.setCap.mockRejectedValueOnce(new CapConflictError([{ target: 'sub-u2', expected: { id: 'spl_h', amountUsd: 15 }, current: { id: 'spl_h', amountUsd: 20, updatedAt: '2026-10-10T14:02:00Z', updatedBy: 'admin-key:operator' } }], 'This cap changed since you opened it. Nothing was sent.'));
    const onClose = sheet({ initial: { scope: 'user', users: ['sub-u2'] } });
    expect(screen.getByLabelText('Monthly cap (USD)')).toHaveValue('15');
    typeAmount('Monthly cap (USD)', '25');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set cap for 1 person' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Set cap for 1 person' }));
    const alert = await screen.findByText(/riley's cap changed while this was open\./);
    expect(alert.closest('[role="alert"]')).toHaveTextContent("It's now $20.00 (was $15.00 when you opened this) · changed by console at 14:02 UTC. Nothing has been sent yet.");
    expect(screen.getByRole('button', { name: 'Use $20.00 and close' })).toBeInTheDocument();
    w.setCap.mockResolvedValueOnce(ok('sub-u2'));
    fireEvent.click(screen.getByRole('button', { name: 'Set $25.00 anyway' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3500 });
    expect(w.setCap.mock.calls[1][3]).toEqual({ 'sub-u2': { id: 'spl_h', amountUsd: 20 } });
  });
  test('a failed request (not a per-target result) marks the targets failed with the message, word for word', async () => {
    w.setCap.mockRejectedValueOnce(new ApiError(502, { message: 'Gateway unreachable from the console: fetch failed' }));
    sheet({ initial: { scope: 'user', users: ['sub-u2'] } });
    typeAmount('Monthly cap (USD)', '25');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set cap for 1 person' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Set cap for 1 person' }));
    expect(await screen.findByText('Gateway unreachable from the console: fetch failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry riley' })).toBeInTheDocument();
  });
});

describe('inputs', () => {
  test('closing with unsent input asks in the console dialog (Cancel too)', async () => {
    const onClose = sheet({ initial: { scope: 'user', users: ['sub-u2'] } });
    typeAmount('Monthly cap (USD)', '25');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Discard this cap?' });
    expect(dlg).toHaveTextContent('You entered $25.00 monthly for riley. Nothing has been sent.');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Keep editing' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
  test('removing a group or the organization cap says who is left without a limit', () => {
    sheet({ initial: { scope: 'rbac_group', group: 'gw-test' } });
    typeAmount('Monthly cap (USD)', '');
    expect(screen.getByRole('note')).toHaveTextContent(/Members of gw-test without their own monthly cap fall back/);
  });
  test('more than 200 people selected: Set is off and says to split the change', () => {
    const many = Array.from({ length: 201 }, (_, i) => `sub-x${i}`);
    sheet({ initial: { scope: 'user', users: many } });
    typeAmount('Monthly cap (USD)', '25');
    expect(screen.getByText(/at most 200 people at a time\. 201 are selected/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Set cap/ })).toBeDisabled();
  });
  test('the amount is kept when the period or scope changes', () => {
    sheet({ lockScope: false, initial: { scope: 'user', users: ['sub-u2'] } });
    expect(screen.getByLabelText('Monthly cap (USD)')).toHaveValue('15');
    typeAmount('Monthly cap (USD)', '25');
    fireEvent.click(screen.getByRole('radio', { name: 'Weekly' }));
    expect(screen.getByLabelText('Weekly cap (USD)')).toHaveValue('25');
    fireEvent.click(screen.getByRole('radio', { name: 'A group' }));
    expect(screen.getByLabelText('Weekly cap (USD)')).toHaveValue('25');
  });
  test('Remove is disabled with the reason when they have no cap of their own', async () => {
    sheet({ initial: { scope: 'user', users: ['sub-u1'] } });
    expect(screen.getByLabelText('Monthly cap (USD)')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Remove their cap' })).toBeDisabled();
    expect(screen.getByText('They have no cap of their own.')).toBeInTheDocument();
  });
  test('people picker: windowed (5,000 people draw a few dozen rows), says "up to 200" and greys the rest at 200', () => {
    const many = Array.from({ length: 5000 }, (_, i) => person(`p${String(i).padStart(4, '0')}`, `p${String(i).padStart(4, '0')}@x.test`));
    sheet({ lockScope: false, people: many, initial: { scope: 'user', users: many.slice(5, 205).map((p) => p.sub) } });
    const list = screen.getByRole('list', { name: 'People' });
    expect(within(list).getAllByRole('checkbox').length).toBeLessThan(40);
    expect(screen.getByText(/200 selected · up to 200/)).toBeInTheDocument();
    const first = within(list).getByRole('checkbox', { name: 'p0000@x.test' });
    expect(first).toBeDisabled();
    expect(first.closest('li')).toHaveTextContent('Up to 200 at a time');
    expect(within(list).getByRole('checkbox', { name: 'p0005@x.test' })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Search people'), { target: { value: 'p4999' } });
    expect(within(screen.getByRole('list', { name: 'People' })).getAllByRole('checkbox')).toHaveLength(1);
  });
  test('group scope: a searchable list with member count and current cap (not a browser dropdown)', () => {
    sheet({ lockScope: false, initial: { scope: 'rbac_group', group: '' } });
    const list = screen.getByRole('radiogroup', { name: 'Group' });
    expect(list).toHaveTextContent('gw-test1 person · $500.00 monthly');
    expect(list).toHaveTextContent('console-viewers2 people · no cap');
    fireEvent.change(screen.getByLabelText('Search groups'), { target: { value: 'gw' } });
    expect(within(list).getAllByRole('radio')).toHaveLength(1);
    fireEvent.click(within(list).getByRole('radio'));
    expect(screen.getByLabelText('Monthly cap (USD)')).toHaveValue('');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });
});

// People's bulk bar leaves suspended people out before opening the sheet; 50 selected read as
// "49 people" with no reason. The sheet now says how many were skipped and why.
describe('suspended people left out by the bulk bar', () => {
  test('are counted in the skipped note with any the preview finds', async () => {
    sheet({ leftOut: 1 });
    typeAmount('Monthly cap (USD)', '25');
    expect(await screen.findByText(/1 suspended person is skipped: their cap belongs to offboarding/)).toBeInTheDocument();
  });
  test('no note when nobody was left out', async () => {
    sheet();
    typeAmount('Monthly cap (USD)', '25');
    await screen.findByRole('list', { name: 'Preview' });
    expect(screen.queryByText(/suspended (person is|people are) skipped/)).not.toBeInTheDocument();
  });
});
