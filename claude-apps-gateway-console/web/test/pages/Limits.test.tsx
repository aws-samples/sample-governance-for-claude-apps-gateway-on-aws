// Spend limits page: row ⋯ menus for an own cap, a group cap and a
// viewer; Remove in the console's dialog (busy, failure stays, success notification + View change); Cap settings'
// version conflict; cap history filters and deep link; export notifications; paging at scale; every page state.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type EffectiveSpendResp, type EffectiveSpendRow, type QuotaAuditResp, type QuotaReason, type QuotasResp, type SpendLimit, type UserRow } from '@/lib/api';
import { __resetViewOnly } from '@/lib/caps';
import { Limits, describeChange } from '@/pages/spend/Limits';
import { q, renderWithProviders } from '../utils';

const a = vi.hoisted(() => ({ useQuotas: vi.fn(), useEffectiveSpend: vi.fn(), useQuotaAudit: vi.fn(), useUsers: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...a }));
const g = vi.hoisted(() => ({ useGroups: vi.fn(), useCapPreview: vi.fn(), setCap: vi.fn() }));
vi.mock('@/lib/groups', async (orig) => ({ ...(await orig<typeof import('@/lib/groups')>()), useGroups: g.useGroups, useCapPreview: g.useCapPreview, useSetCap: () => g.setCap }));

const RILEY = 'sub-riley', AVERY = 'sub-avery', CAPTEST = 'sub-captest', TESTP = 'sub-test';
const LIMITS: SpendLimit[] = [
  { id: 'spl_g', type: 'spend_limit', scope: { type: 'rbac_group', rbac_group_id: 'gw-test' }, amount: '50000', amountUsd: 500, period: 'monthly' },
  { id: 'spl_h', type: 'spend_limit', scope: { type: 'user', user_id: RILEY }, amount: '1500', amountUsd: 15, period: 'monthly' },
  { id: 'spl_t', type: 'spend_limit', scope: { type: 'user', user_id: TESTP }, amount: '0', amountUsd: 0, period: 'monthly' },
];
const quotas = (over: Partial<QuotasResp> = {}): QuotasResp => ({ writable: true, defaultMonthlyCapUsd: 10, settingsUpdatedAt: null, settingsUpdatedBy: null, settingsVersion: 'v1', enabled: true, available: true, groupLimitMode: 'min', blockedMessage: null, failClosed: false, retention: {}, keyIds: { read: ['r'], write: ['w'] }, adminGroups: [], pricing: null, limits: LIMITS, truncated: false, summary: { organization: 0, groups: 1, users: 2 }, ...over });
const er = (userId: string, email: string, spendUsd: number, capUsd: number | null, source: EffectiveSpendRow['capSource'], extra: Partial<EffectiveSpendRow> = {}): EffectiveSpendRow => ({ userId, email, name: null, groups: [], period: 'monthly', spendUsd, capUsd, capSource: source, spendLimitId: null, utilization: capUsd ? spendUsd / capUsd : null, blocked: capUsd === 0, suspended: false, ...extra });
const ROWS = [
  er(AVERY, 'avery@example.com', 115.5, 500, { type: 'rbac_group', rbac_group_id: 'gw-test' }, { groups: ['gw-test', 'console-admins'] }),
  er(TESTP, 'avery+test@example.com', 28.76, 0, { type: 'user', user_id: TESTP }, { suspended: true }),
  er(RILEY, 'riley@example.com', 6.84, 15, { type: 'user', user_id: RILEY }, { groups: ['console-viewers'] }),
  er(CAPTEST, 'avery+captest@example.com', 0.04, null, null),
];
const effective = (over: Partial<EffectiveSpendResp> = {}): EffectiveSpendResp => ({ available: true, rows: ROWS, hasMore: false, period: 'monthly', page: 1, limit: 25, pageCount: 1, total: 7, sort: 'spend_desc', filter: 'all', counts: { all: 7, capped: 5, near: 0, none: 2, suspended: 1 }, totals: { people: 7, spentUsd: 152.66, near: 0, highest: { userId: RILEY, email: 'riley@example.com', name: null, utilization: 0.456 } }, truncated: false, ...over });
const auditRow = (id: string, over: Record<string, unknown> = {}) => ({ id, created_at: '2026-10-09T02:56:13Z', actor: 'admin-key:operator', action: 'spend_limit.delete', target_id: 'spl_x', before: { scope: { type: 'rbac_group', rbac_group_id: 'cap-test-b' }, amount: '100', period: 'monthly' }, after: null, kind: 'removed' as const, ...over });
const audit = (over: Partial<QuotaAuditResp> = {}): QuotaAuditResp => ({ available: true, rows: [auditRow('aud_1'), auditRow('aud_2', { action: 'spend_limit.create', before: null, after: { scope: { type: 'user', user_id: RILEY }, amount: '1500', period: 'monthly' }, kind: 'set' })], hasMore: false, page: 1, pageCount: 1, limit: 25, total: 31, all: 31, counts: { all: 31, set: 19, changed: 0, removed: 12 }, who: null, ...over });
const person = (sub: string, email: string, groups: string[] = []) => ({ username: sub, sub, email, groups, enabled: true, status: 'CONFIRMED', offboarding: null, neverSignedIn: false }) as unknown as UserRow;
const PEOPLE = [person(AVERY, 'avery@example.com', ['gw-test']), person(RILEY, 'riley@example.com'), person(CAPTEST, 'avery+captest@example.com'), person(TESTP, 'avery+test@example.com')];

beforeEach(() => {
  __resetViewOnly();
  sessionStorage.clear();
  for (const f of [...Object.values(a), ...Object.values(g)]) f.mockReset();
  a.useQuotas.mockReturnValue(q(quotas()));
  a.useEffectiveSpend.mockReturnValue(q(effective()));
  a.useQuotaAudit.mockReturnValue(q(audit()));
  a.useUsers.mockReturnValue(q({ users: PEOPLE }));
  g.useGroups.mockReturnValue(q({ groups: [{ name: 'gw-test' }], groupLimitMode: 'min' }));
  g.useCapPreview.mockReturnValue(q({ period: 'monthly', rows: [], spendAvailable: true }));
});
afterEach(() => { vi.unstubAllGlobals(); });
/** Pretend the viewport is `px` wide (min-/max-width media queries only). */
const setWidth = (px: number | null) => Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (m: string) => {
  const min = /min-width:\s*([\d.]+)px/.exec(m), max = /max-width:\s*([\d.]+)px/.exec(m);
  const matches = px != null && (!!min || !!max) && (!min || px >= Number(min[1])) && (!max || px <= Number(max[1]));
  return { matches, media: m, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false };
} });
afterEach(() => setWidth(null));
const page = (route = '/spend/limits') => renderWithProviders(<Limits />, { route });
const openMenu = (who: string, prefix = 'Actions for ') => { fireEvent.click(screen.getByRole('button', { name: `${prefix}${who}` })); return screen.getByRole('menu'); };
const item = (menu: HTMLElement, name: RegExp | string) => within(menu).getByRole('menuitem', { name: typeof name === 'string' ? new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) : name });

describe('layout and data', () => {
  test('four facts from the full walk, the list with groups under the email, caps and recent changes', () => {
    setWidth(1440);
    page();
    expect(screen.getByLabelText('Spent this month')).toHaveTextContent('$152.66');
    expect(screen.getByLabelText('Spent this month')).toHaveTextContent('7 people · meter estimate');
    expect(screen.getByLabelText('At 75% of a cap or more')).toHaveTextContent('highest: riley 46%');
    expect(screen.getByRole('region', { name: 'Caps' })).toHaveTextContent('3');
    expect(screen.getByLabelText('New people get')).toHaveTextContent('$10.00 / month');
    const table = screen.getByRole('table', { name: 'Spend against caps' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Person · groups', 'Spend', 'Cap · from', 'Used', 'Actions']);
    expect(table).toHaveTextContent('avery@example.comgw-test · console-admins$115.50$500.00group gw-test23%');
    // suspended and $0 caps never show a share
    expect(within(table).getByText('Suspended')).toBeInTheDocument();
    expect(within(table).queryByText('0%')).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Show people' })).toHaveTextContent('All7Capped5At 75%+0No cap2Suspended1');
    expect(screen.getByRole('table', { name: 'Caps · monthly' })).toHaveTextContent('gw-testgroup · 1 person$500.00');
    expect(screen.getByRole('button', { name: 'All 3 caps →' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Recent changes' })).toHaveTextContent('Removed the group cap on cap-test-b$1.00 monthly · console');
    expect(screen.getByRole('button', { name: 'All 31 changes →' })).toBeInTheDocument();
    expect(a.useEffectiveSpend).toHaveBeenLastCalledWith({ period: 'monthly', page: 1, limit: 25, sort: 'spend_desc', q: undefined, filter: 'all' });
  });
  // A 49-person bulk change was 49 lines; it's one, and the page asks for the grouped head.
  test('Recent changes shows a bulk change to many people as one line', () => {
    a.useQuotaAudit.mockReturnValue(q(audit({ rows: [auditRow('aud_9', { action: 'spend_limit.create', before: null, after: { scope: { type: 'user', user_id: RILEY }, amount: '15000', period: 'monthly' }, kind: 'set', actor: 'console:admin@example.com', batch: { count: 49, subs: [RILEY], oldestAt: '2026-10-09T02:55:40Z' } })] })));
    renderWithProviders(<Limits />, { route: '/spend/limits' });
    expect(screen.getByRole('list', { name: 'Recent changes' })).toHaveTextContent(/Set caps on 49 people\$150\.00 monthly · /);
    expect(a.useQuotaAudit).toHaveBeenCalledWith(expect.objectContaining({ head: true, group: true, limit: 6 }));
  });
  test('at scale: "1–25 of 4,812 · sorted by spend", page count, and paging/sorting go to the API (and the URL)', () => {
    a.useEffectiveSpend.mockReturnValue(q(effective({ total: 4812, pageCount: 193, hasMore: true })));
    page('/spend/limits?q=eng&period=weekly');
    expect(screen.getByText('1–25 of 4,812 · sorted by spend')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 193')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(a.useEffectiveSpend).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, period: 'weekly', q: 'eng' }));
    fireEvent.click(screen.getByRole('columnheader', { name: /Used/ }));
    expect(a.useEffectiveSpend).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, sort: 'used_desc' }));
    expect(screen.getByLabelText('Search people')).toHaveValue('eng');
  });
  test('768: Person | Spend · cap | Used | ⋯, Export moves into ⋯; 1024: short card labels', () => {
    {
      setWidth(768);
      const { unmount } = page();
      expect(within(screen.getByRole('table', { name: 'Spend against caps' })).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Person', 'Spend · cap', 'Used', 'Actions']);
      expect(screen.queryByRole('button', { name: 'Export CSV' })).not.toBeInTheDocument();
      expect(within(openMenu('More actions', '')).getByRole('menuitem', { name: 'Export CSV' })).toBeInTheDocument();
      expect(screen.getByLabelText('Spent this month')).toHaveTextContent('Spent this month');
      unmount();
      setWidth(1024);
      page();
      expect(screen.getByLabelText('Spent this month')).toHaveTextContent('Spent · month');
      expect(screen.getByRole('button', { name: 'Export CSV' })).toBeInTheDocument();
    }
  });
  test('390: row cards, the filter as a select with counts, search behind a button, collapsed sections', () => {
    setWidth(390);
    {
      page();
      expect(screen.queryByRole('table', { name: 'Spend against caps' })).not.toBeInTheDocument();
      const cards = screen.getByRole('list', { name: 'Spend against caps' });
      expect(cards).toHaveTextContent('avery@example.com$115.50 of $500.00 · group gw-test23%');
      const show = screen.getByRole('combobox', { name: 'Show people' });
      expect([...(show as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['All 7', 'Capped 5', 'At 75%+ 0', 'No cap 2', 'Suspended 1']);
      expect(screen.queryByRole('textbox', { name: 'Search people' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Search people' }));
      expect(screen.getByRole('textbox', { name: 'Search people' })).toBeInTheDocument();
      expect(screen.getByText('Caps', { selector: 'summary span' }).closest('details')).not.toHaveAttribute('open');
      expect(screen.getByLabelText('Spent this month')).toHaveTextContent('Spent · month');
    }
  });
});

describe('row ⋯ menu', () => {
  test('own cap: Change cap… opens Set a cap locked to them; Remove enabled; Cap history; Open person', () => {
    page();
    const m = openMenu('riley@example.com');
    expect(within(m).getByText('riley@example.com · own cap $15.00')).toBeInTheDocument();
    expect(within(m).getAllByRole('menuitem').map((x) => x.textContent)).toEqual(['Change cap…', 'Remove their cap…', 'Cap history', 'Open person']);
    expect(item(m, 'Remove their cap…')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(item(m, 'Change cap…'));
    const sheet = screen.getByRole('dialog', { name: 'Set a cap' });
    expect(within(sheet).getByText('riley@example.com')).toBeInTheDocument();
    expect(within(sheet).queryByRole('radiogroup', { name: 'Who' })).not.toBeInTheDocument();
    expect(within(sheet).getByLabelText('Monthly cap (USD)')).toHaveValue('15');
  });
  test('cap from a group: no "Remove their cap" (they have none); the group cap is offered instead', () => {
    page();
    const m = openMenu('avery@example.com');
    expect(within(m).getByText('avery@example.com · cap from group gw-test')).toBeInTheDocument();
    expect(within(m).queryByRole('menuitem', { name: /Remove their cap/ })).toBeNull();
    expect(item(m, 'Give them their own cap…')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(item(m, 'Change the gw-test cap…'));
    expect(within(screen.getByRole('dialog', { name: 'Set a cap' })).getByText('The gw-test group')).toBeInTheDocument();
  });
  test('Cap history opens the history filtered to them', () => {
    page();
    fireEvent.click(item(openMenu('riley@example.com'), 'Cap history'));
    expect(screen.getByRole('dialog', { name: 'Cap history' })).toBeInTheDocument();
    expect(a.useQuotaAudit).toHaveBeenLastCalledWith(expect.objectContaining({ who: 'riley@example.com' }), { enabled: true });
  });
  test('viewer: Change and Remove greyed with "Admins only" (not hidden); history and Open person still work', () => {
    a.useQuotas.mockReturnValue(q(quotas({ writable: false })));
    page();
    expect(screen.getByRole('button', { name: 'Set a cap' })).toBeDisabled();
    expect(screen.getAllByText("Admins only. You're signed in as a viewer.").length).toBeGreaterThan(0);
    const m = openMenu('riley@example.com');
    expect(item(m, 'Change cap…')).toHaveAttribute('aria-disabled', 'true');
    expect(item(m, 'Change cap…')).toHaveTextContent("Admins only. You're signed in as a viewer.");
    expect(item(m, 'Remove their cap…')).toHaveAttribute('aria-disabled', 'true');
    expect(item(m, 'Cap history')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(item(m, 'Change cap…'));
    expect(screen.queryByRole('dialog', { name: 'Set a cap' })).not.toBeInTheDocument();
  });
});

describe('Remove a cap', () => {
  test('asks with the consequence from live data; busy can\'t close; failure stays in the dialog; success notifies with View change', async () => {
    let fail!: (e: unknown) => void;
    g.setCap.mockImplementationOnce(() => new Promise((_r, rej) => { fail = rej; }));
    page();
    fireEvent.click(item(openMenu('riley@example.com'), 'Remove their cap…'));
    const dlg = await screen.findByRole('alertdialog', { name: "Remove riley's monthly cap?" });
    expect(dlg).toHaveTextContent("riley@example.com goes from $15.00 to no cap of their own. No group or organization cap applies to them, so they'll be unlimited this month. They've spent $6.84 so far.");
    const confirm = within(dlg).getByRole('button', { name: 'Remove cap' });
    expect(confirm.className).not.toContain('bg-bad'); // nobody gets refused
    fireEvent.click(confirm);
    expect(await within(dlg).findByRole('button', { name: 'Removing…' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(g.setCap).toHaveBeenCalledWith({ scope: 'user', users: [RILEY] }, 'monthly', null, { [RILEY]: { id: 'spl_h', amountUsd: 15 } });
    await act(async () => { fail(new ApiError(502, { message: 'gateway: upstream reset' })); });
    expect(await within(screen.getByRole('alertdialog')).findByText('gateway: upstream reset')).toBeInTheDocument();
    g.setCap.mockResolvedValueOnce({ results: [{ target: RILEY, ok: true, message: 'Cap removed.', auditId: 'aud_9' }], capUsd: null, lands: '' });
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    const note = await screen.findByText(/Removed riley's monthly cap/);
    fireEvent.click(within(note.closest('[role="status"]') as HTMLElement).getByRole('button', { name: 'View change' }));
    expect(screen.getByRole('dialog', { name: 'Cap history' })).toBeInTheDocument();
    expect(a.useQuotaAudit).toHaveBeenLastCalledWith(expect.objectContaining({ who: 'riley@example.com', entry: 'aud_9' }), { enabled: true });
  });
  test('a cap below what they spent after removal is red and says so; a dismissed failure leaves a notification with Retry', async () => {
    // riley is in gw-test ($500) here, but has spent $600: removing their $15 cap lets the group cap stop them.
    a.useEffectiveSpend.mockReturnValue(q(effective({ rows: [er(RILEY, 'riley@example.com', 600, 15, { type: 'user', user_id: RILEY }, { groups: ['gw-test'] })] })));
    g.setCap.mockRejectedValueOnce(new ApiError(502, { message: 'boom' }));
    page();
    fireEvent.click(item(openMenu('riley@example.com'), 'Remove their cap…'));
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg).toHaveTextContent('The gw-test group cap of $500.00 applies to them instead');
    expect(dlg).toHaveTextContent('their requests are refused from the next one');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Remove cap' }));
    expect(await within(dlg).findByText('boom')).toBeInTheDocument();
    expect(within(dlg).getByRole('button', { name: 'Retry' }).className).toContain('bg-bad');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    const note = await screen.findByText("Couldn't remove riley's cap");
    expect(within(note.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
  test('a write refused with 403 (now a viewer): notification and the page turns read-only', async () => {
    g.setCap.mockRejectedValueOnce(new ApiError(403, { error: 'view_only', message: 'You have view-only access to the Admin Center.' }));
    page();
    fireEvent.click(item(openMenu('riley@example.com'), 'Remove their cap…'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove cap' }));
    expect(await screen.findByText("You're now a viewer; nothing was changed")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set a cap' })).toBeDisabled());
  });
});

describe('Cap settings', () => {
  test('Save only when changed and valid; a stale version is refused and both values are shown', async () => {
    const calls: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)); calls.push(body);
      if (calls.length === 1) return new Response(JSON.stringify({ error: 'changed', message: 'The settings changed since you opened them. Nothing was saved.', current: { defaultMonthlyCapUsd: 20, updatedAt: '2026-10-10T14:05:00Z', updatedBy: 'admin2@example.com', version: '2026-10-10T14:05:00Z' } }), { status: 409 });
      return new Response(JSON.stringify({ defaultMonthlyCapUsd: 12, updatedAt: '2026-10-10T14:06:00Z', updatedBy: 'me@example.com', version: '2026-10-10T14:06:00Z' }), { status: 200 });
    }));
    page('/spend/limits?settings=1');
    const sheet = screen.getByRole('dialog', { name: 'Cap settings' });
    const save = within(sheet).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(within(sheet).getByLabelText('Monthly cap for new people, USD'), { target: { value: 'abc' } });
    expect(save).toBeDisabled();
    fireEvent.change(within(sheet).getByLabelText('Monthly cap for new people, USD'), { target: { value: '12' } });
    expect(save).toBeEnabled();
    expect(within(sheet).getByText('was $10.00')).toBeInTheDocument();
    fireEvent.click(save);
    const alert = await within(sheet).findByText(/Changed while you were editing\./);
    expect(alert.closest('[role="alert"]')).toHaveTextContent("admin2@example.com set it to $20.00 at 14:05 UTC. Your $12.00 wasn't saved.");
    expect(calls[0]).toEqual({ defaultMonthlyCapUsd: 12, version: 'v1' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save $12.00 instead' }));
    expect(await screen.findByText(/New people now get \$12\.00 \/ month/)).toBeInTheDocument();
    expect(calls[1]).toEqual({ defaultMonthlyCapUsd: 12, version: '2026-10-10T14:05:00Z' });
  });
  test('viewer: read-only text, no Save; gateway settings stay read-only with their config key', () => {
    a.useQuotas.mockReturnValue(q(quotas({ writable: false })));
    page('/spend/limits?settings=1');
    const sheet = screen.getByRole('dialog', { name: 'Cap settings' });
    expect(within(sheet).getByText('$10.00 / month')).toBeInTheDocument();
    expect(within(sheet).getByText("Admins only. You're signed in as a viewer.")).toBeInTheDocument();
    expect(within(sheet).queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    // gateway settings are text with how to change them, never disabled controls
    expect(within(sheet).queryByRole('radio')).toBeNull();
    expect(within(sheet).getByText('Set by the gateway (read-only)')).toBeInTheDocument();
    expect(within(sheet).getByText(/^enforcement\.fail_closed_on_error: /)).toBeInTheDocument();
    expect(within(sheet).getByText('admin.blocked_message')).toBeInTheDocument();
    expect(within(sheet).getByText(/Nobody is suspended/)).toBeInTheDocument();
  });
});

describe('Cap history', () => {
  test('deep link opens filtered and highlights the entry; action pills and period go to the API', () => {
    a.useQuotaAudit.mockImplementation((p: { limit?: number; who?: string }) => q(p.limit === 6 ? audit() : audit({ total: 3, who: { type: 'user', id: RILEY, label: 'riley@example.com' } })));
    page('/spend/limits?history=riley&hentry=aud_2');
    const sheet = screen.getByRole('dialog', { name: 'Cap history' });
    expect(a.useQuotaAudit).toHaveBeenCalledWith(expect.objectContaining({ who: 'riley', entry: 'aud_2', limit: 25 }), { enabled: true });
    expect(within(sheet).getByText('3 of 31 changes · riley@example.com')).toBeInTheDocument();
    const lines = within(sheet).getByRole('list', { name: 'Changes' });
    expect(within(lines).getAllByRole('listitem')[1]).toHaveAttribute('aria-current', 'true');
    fireEvent.click(within(sheet).getByRole('radio', { name: /Removed/ }));
    expect(a.useQuotaAudit).toHaveBeenLastCalledWith(expect.objectContaining({ who: 'riley', action: 'removed' }), { enabled: true });
    fireEvent.change(within(sheet).getByRole('combobox', { name: 'Period' }), { target: { value: 'daily' } });
    expect(a.useQuotaAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'removed', period: 'daily' }), { enabled: true });
    // Record shows the raw entry
    fireEvent.click(within(lines).getAllByRole('button', { name: 'Record' })[0]);
    expect(within(sheet).getByText(/"action": "spend_limit.delete"/)).toBeInTheDocument();
  });
  test('pages with a count; failed keeps the filters and offers Retry; no matches clears', () => {
    a.useQuotaAudit.mockImplementation((p: { limit?: number; page?: number }) => q(p.limit === 6 ? audit() : audit({ total: 60, page: p.page ?? 1, pageCount: 3 })));
    page('/spend/limits?history=');
    let sheet = screen.getByRole('dialog', { name: 'Cap history' });
    expect(within(sheet).getByText('page 1 of 3')).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Older ›' }));
    expect(a.useQuotaAudit).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }), { enabled: true });
    const refetch = vi.fn(async () => {});
    a.useQuotaAudit.mockImplementation((p: { limit?: number }) => (p.limit === 6 ? q(audit()) : { ...q<QuotaAuditResp>(undefined, { error: new ApiError(502, { message: 'gateway: audit read failed' }) }), refetch }));
    fireEvent.click(within(sheet).getByRole('radio', { name: /Set/ }));
    sheet = screen.getByRole('dialog', { name: 'Cap history' });
    expect(within(sheet).getByText("Couldn't load the change history.")).toBeInTheDocument();
    expect(within(sheet).getByText('gateway: audit read failed')).toBeInTheDocument();
    expect(within(sheet).getByRole('textbox', { name: 'Person or group' })).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
    a.useQuotaAudit.mockImplementation((p: { limit?: number }) => q(p.limit === 6 ? audit() : audit({ rows: [], total: 0, who: { type: 'text', id: 'xyz', label: 'xyz' } })));
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Person or group' }), { target: { value: 'xyz' } });
    return waitFor(() => expect(within(screen.getByRole('dialog', { name: 'Cap history' })).getByText(/No changes match/)).toHaveTextContent('No changes match “xyz”. Clear filters'));
  });
});

describe('Export CSV', () => {
  const stubDownload = () => {
    const created = vi.fn(() => 'blob:csv'); const revoked = vi.fn();
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: revoked });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    return { created, revoked, click };
  };
  test('progress, then the download and a success notification; the object URL is revoked', async () => {
    const d = stubDownload();
    const fetch = vi.fn(async () => new Response(JSON.stringify({ filename: 'gateway-spend-monthly-all-2026-10-10T14-02-00Z.csv', rows: 7, truncated: false, csv: 'email\r\n' }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    page('/spend/limits?show=capped&q=avery');
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(await screen.findByText(/Preparing CSV · 7 people/)).toBeInTheDocument();
    expect(await screen.findByText(/CSV downloaded · 7 rows/)).toBeInTheDocument();
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/quotas\/export\?period=monthly&sort=spend_desc&q=avery&filter=capped$/);
    expect(d.click).toHaveBeenCalled();
    await waitFor(() => expect(d.revoked).toHaveBeenCalledWith('blob:csv'));
    d.click.mockRestore();
  });
  test('a failure stays with the message and Retry', async () => {
    const d = stubDownload();
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'network', message: 'Gateway unreachable from the Admin Center: fetch failed' }), { status: 502 }));
    vi.stubGlobal('fetch', fetch);
    page();
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    const note = await screen.findByText("Couldn't export the CSV");
    const box = note.closest('[role="alert"]') as HTMLElement;
    expect(box).toHaveTextContent('Gateway unreachable from the Admin Center: fetch failed');
    fireEvent.click(within(box).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    d.click.mockRestore();
  });
});

describe('page states', () => {
  test('loading keeps the layout: header actions, the list frame and placeholders', () => {
    a.useQuotas.mockReturnValue(q(undefined));
    a.useEffectiveSpend.mockReturnValue(q(undefined));
    a.useQuotaAudit.mockReturnValue(q(undefined));
    page();
    expect(screen.getByRole('radiogroup', { name: 'Period' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Set a cap' })).toBeDisabled();
    expect(screen.getByText('Spend against caps')).toBeInTheDocument();
    expect(screen.getByLabelText('Loading spend')).toBeInTheDocument();
  });
  test('refresh failed: old data stays, marked with its time, with Retry', () => {
    const refetch = vi.fn(async () => {});
    a.useQuotas.mockReturnValue({ ...q(quotas()), error: new ApiError(502, { message: 'Admin Center API timed out' }), refetch });
    page();
    const banner = screen.getByText(/Couldn.t refresh\./).closest('[role="alert"]') as HTMLElement;
    expect(banner).toHaveTextContent('Admin Center API timed out');
    fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
    expect(screen.getByRole('table', { name: 'Spend against caps' })).toBeInTheDocument();
  });
  test('unavailable (no read key): the API\'s reason, message and hint, Retry, and the configured facts', () => {
    a.useQuotas.mockReturnValue(q(quotas({ available: false, reason: 'no_key', message: 'Secret claude-gateway-admin-read-key not readable', hint: 'Create <gatewayName>-admin-read-key in Secrets Manager and grant the Admin Center GetSecretValue on it.', limits: undefined })));
    page();
    expect(screen.getByText('Live caps unavailable')).toBeInTheDocument();
    expect(screen.getByText('no_key')).toBeInTheDocument();
    expect(screen.getByText('Secret claude-gateway-admin-read-key not readable')).toBeInTheDocument();
    expect(screen.getByText(/grant the Admin Center GetSecretValue/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByText('Configured')).toBeInTheDocument();
    expect(screen.getByLabelText('New people get')).toHaveTextContent('$10.00 / month');
  });
  test('partly available: caps load, spend to date fails with its message and Retry', () => {
    const refetch = vi.fn(async () => {});
    a.useEffectiveSpend.mockReturnValue({ ...q<EffectiveSpendResp>(undefined, { error: new ApiError(502, { message: 'spend read failed' }) }), refetch });
    page();
    expect(screen.getByText('Spend to date unavailable')).toBeInTheDocument();
    expect(screen.getByText('spend read failed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
    expect(screen.getByRole('table', { name: 'Caps · monthly' })).toHaveTextContent('riley@example.com');
  });
  test('first run: no caps says what that means and offers Set a cap; no history points to Set a cap', () => {
    a.useQuotas.mockReturnValue(q(quotas({ limits: [], summary: { organization: 0, groups: 0, users: 0 } })));
    a.useQuotaAudit.mockReturnValue(q(audit({ rows: [], total: 0 })));
    page();
    expect(screen.getByText(/Everyone can spend without limit\. New people invited from the Admin Center get \$10\.00 \/ month\./)).toBeInTheDocument();
    expect(screen.getByText(/No cap changes recorded yet\./)).toHaveTextContent('No cap changes recorded yet. Set a cap to start the history.');
    expect(screen.queryByText(/Set caps from People/)).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Set a cap' })[1]);
    expect(screen.getByRole('dialog', { name: 'Set a cap' })).toBeInTheDocument();
  });
  test('no matches names the filter and the search, with Clear search and Show all', () => {
    a.useEffectiveSpend.mockReturnValue(q(effective({ rows: [], total: 0, pageCount: 1 })));
    page('/spend/limits?show=near&q=xyz');
    const msg = screen.getByText(/Nobody at 75% of a cap or more matches/);
    expect(msg).toHaveTextContent('Nobody at 75% of a cap or more matches “xyz”. Clear search · Show all 7');
    fireEvent.click(within(msg).getByRole('button', { name: 'Show all 7' }));
    expect(a.useEffectiveSpend).toHaveBeenLastCalledWith(expect.objectContaining({ filter: 'all', q: undefined }));
  });
  test('the caps list says when the gateway read limit was hit', () => {
    a.useQuotas.mockReturnValue(q(quotas({ truncated: true })));
    page('/spend/limits?caps=all');
    // The notice says how many were read (the read limit is the API's to set), not a fixed number.
    expect(within(screen.getByRole('dialog', { name: 'All caps' })).getByText(/Showing the first 3 caps/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Caps' })).toHaveTextContent('3+');
  });
  test('caps fail on their own: spend and history still show; Caps says so with Retry; Set a cap is off with the reason', () => {
    const refetch = vi.fn(async () => {});
    a.useQuotas.mockReturnValue({ ...q<QuotasResp>(undefined, { error: new ApiError(502, { message: 'Admin Center API timed out' }) }), refetch });
    page();
    expect(screen.queryByText('Spend limits unavailable')).not.toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Spend against caps' })).toHaveTextContent('riley@example.com');
    expect(screen.getByRole('list', { name: 'Recent changes' })).toBeInTheDocument();
    expect(screen.getByText('Caps unavailable')).toBeInTheDocument();
    expect(screen.getByText('Admin Center API timed out')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' })); // the only failure on the page
    expect(refetch).toHaveBeenCalled();
    expect(screen.getByLabelText('Caps')).toHaveTextContent("—couldn't read caps");
    expect(screen.getAllByRole('button', { name: 'Set a cap' })[0]).toBeDisabled();
    expect(screen.getByText(/Caps couldn't be read, so the panel can't show what a cap would change\. Retry first\./)).toBeInTheDocument();
  });
  test.each([
    ['disabled', 'Admin API not mounted on the gateway (admin: block disabled or routes missing)', 'Enable the admin: block in gateway.yaml and redeploy the gateway.'],
    ['network', 'Gateway unreachable from the Admin Center: fetch failed', 'The gateway only admits allow-listed IPs; from a deployed Lambda this needs an in-VPC path (see README).'],
    ['denied', 'Gateway refused the admin read key (401): unauthorized', 'The key exists but the gateway refused it: check admin.read_keys.'],
    ['error', 'Admin API 500: internal error', 'Retry. If it persists, see Logs for admin API errors.'],
  ])('unavailable (%s): the API\'s own reason, message and hint, word for word', (reason, message, hint) => {
    a.useQuotas.mockReturnValue(q(quotas({ available: false, reason: reason as QuotaReason, message, hint, limits: undefined })));
    page();
    expect(screen.getByText('Live caps unavailable')).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByText(hint)).toBeInTheDocument();
  });
  test('session timed out with Set a cap open: after sign-in the panel reopens with what was typed and says it wasn\'t sent', () => {
    sessionStorage.setItem('console.resume.setcap', JSON.stringify({ at: Date.now(), value: { scope: 'user', users: [RILEY], group: '', period: 'monthly', text: '25', lock: true } }));
    page();
    const dlg = screen.getByRole('dialog', { name: 'Set a cap' });
    expect(within(dlg).getByRole('status')).toHaveTextContent("Your session timed out. The cap wasn't sent.");
    expect(within(dlg).getByLabelText('Monthly cap (USD)')).toHaveValue('25');
    expect(within(dlg).getByText('riley@example.com')).toBeInTheDocument();
    expect(sessionStorage.getItem('console.resume.setcap')).toBeNull();
  });
});

describe('change sentences', () => {
  test('audit amounts are the gateway\'s cents: "99800" reads $998.00 (found live: it read $99,800.00)', () => {
    const c = describeChange({ ...auditRow('aud_9'), action: 'spend_limit.upsert', before: { scope: { type: 'user', user_id: RILEY }, amount: '1500', period: 'weekly' }, after: { scope: { type: 'user', user_id: RILEY }, amount: '99800', period: 'weekly' }, kind: 'changed' } as never, () => 'riley@example.com');
    expect(c.detail).toBe('$15.00 weekly → $998.00 weekly · console');
  });
});

describe('All caps · states', () => {
  test('loading shows placeholders, never "No caps yet"; a failure says so with Retry', () => {
    a.useQuotas.mockReturnValue(q(undefined));
    const { unmount } = page('/spend/limits?caps=all');
    const dlg = screen.getByRole('dialog', { name: 'All caps' });
    expect(within(dlg).getByLabelText('Loading caps')).toBeInTheDocument();
    expect(within(dlg).queryByText(/No caps yet/)).not.toBeInTheDocument();
    unmount();
    const refetch = vi.fn(async () => {});
    a.useQuotas.mockReturnValue({ ...q<QuotasResp>(undefined, { error: new ApiError(502, { message: 'gateway: timed out' }) }), refetch });
    page('/spend/limits?caps=all');
    const d2 = screen.getByRole('dialog', { name: 'All caps' });
    expect(within(d2).getByText('Caps unavailable')).toBeInTheDocument();
    expect(within(d2).getByText('gateway: timed out')).toBeInTheDocument();
    fireEvent.click(within(d2).getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
  });
  test('below 1024 the 480 px panel shows cards; on phones search is behind ⌕ and the footer counts caps', () => {
    setWidth(390);
    page('/spend/limits?caps=all');
    const dlg = screen.getByRole('dialog', { name: 'All caps' });
    expect(within(dlg).getByRole('list', { name: 'Caps' })).toHaveTextContent('gw-testgroup · monthly · $500.00');
    expect(within(dlg).queryByRole('textbox', { name: 'Search caps' })).not.toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Search caps' }));
    expect(within(dlg).getByRole('textbox', { name: 'Search caps' })).toBeInTheDocument();
    expect(within(dlg).getByText('3 caps')).toBeInTheDocument();
  });
});

describe('Cap history · phone', () => {
  test('390: filters fold behind "Filters · N"; the summary names the person; one column with the time inline', () => {
    setWidth(390);
    a.useQuotaAudit.mockReturnValue(q(audit({ total: 3, all: 31, who: { type: 'user', id: RILEY, label: 'riley@example.com' } })));
    page(`/spend/limits?history=${RILEY}`);
    const dlg = screen.getByRole('dialog', { name: 'Cap history' });
    expect(within(dlg).queryByRole('radiogroup', { name: 'Action' })).not.toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole('button', { name: /Filters · 1/ }));
    expect(within(dlg).getByRole('radiogroup', { name: 'Action' })).toBeInTheDocument();
    expect(within(dlg).getByText(/3 changes for riley · newest first/)).toBeInTheDocument();
    expect(within(dlg).getByRole('list', { name: 'Changes' })).toHaveTextContent('10-09 02:56 · $1.00 monthly · console');
  });
});

describe('All caps', () => {
  test('scope pills with counts, search, and ⋯ per cap (Change / Remove / Cap history)', () => {
    page('/spend/limits?caps=all');
    const sheet = screen.getByRole('dialog', { name: 'All caps' });
    expect(within(sheet).getByRole('radiogroup', { name: 'Show caps' })).toHaveTextContent('All3People2Groups1Everyone0');
    const table = within(sheet).getByRole('table', { name: 'All caps' });
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(table).toHaveTextContent('avery+test@example.compersonmonthly$0.00blocked · $0 cap');
    fireEvent.change(within(sheet).getByLabelText('Search caps'), { target: { value: 'riley' } });
    expect(within(within(sheet).getByRole('table', { name: 'All caps' })).getAllByRole('row')).toHaveLength(2);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cap actions for riley@example.com' }));
    const m = screen.getByRole('menu');
    expect(within(m).getAllByRole('menuitem').map((x) => x.textContent)).toEqual(['Change…', 'Remove…', 'Cap history']);
  });
});
