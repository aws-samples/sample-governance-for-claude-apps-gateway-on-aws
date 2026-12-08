// Spend cap requests in the web app: My spend in each state (no meter row, near the cap, blocked, temporary cap, open
// request, can't request) and its form checks; Spend › Requests (queue, the decision sheet with the three approval
// types and the expected cap sent, view-only, the database panel); the Overview panel; the member shell.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { q, qError, renderWithProviders } from '../utils';
import type { ApprovalRules, DbSettings, Inbox, MySpend as MySpendData, QueueResp, QueueRow, QuotaRequest, RequestDetail, WarningSettings } from '@/lib/quota';

const m = vi.hoisted(() => ({
  useMySpend: vi.fn(), useMyInbox: vi.fn(), useAdminInbox: vi.fn(), useRequestQueue: vi.fn(), useRequestDetail: vi.fn(), useDbSettings: vi.fn(), useWarningSettings: vi.fn(), useApprovalRules: vi.fn(),
  file: vi.fn(), cancel: vi.fn(), decide: vi.fn(), mark: vi.fn(), preset: vi.fn(), saveWarnings: vi.fn(), saveRules: vi.fn(), bulk: vi.fn(), markAll: vi.fn(),
}));
const w = (fn: ReturnType<typeof vi.fn>) => ({ run: fn, busy: false, error: null, reset: () => {} });
vi.mock('@/lib/quota', async (orig) => ({
  ...(await orig<typeof import('@/lib/quota')>()),
  useMySpend: m.useMySpend, useMyInbox: m.useMyInbox, useAdminInbox: m.useAdminInbox, useRequestQueue: m.useRequestQueue, useRequestDetail: m.useRequestDetail, useDbSettings: m.useDbSettings, useWarningSettings: m.useWarningSettings, useApprovalRules: m.useApprovalRules,
  useFileRequest: () => w(m.file), useCancelRequest: () => w(m.cancel), useDecide: () => w(m.decide), useMarkRead: () => w(m.mark), useSetPausePreset: () => w(m.preset), useSaveWarnings: () => w(m.saveWarnings), useSaveRules: () => w(m.saveRules),
  useBulkDecide: () => w(m.bulk), useMarkAllRead: () => w(m.markAll),
}));
const role = vi.hoisted(() => ({ admin: true }));
vi.mock('@/lib/access', async (orig) => ({ ...(await orig<typeof import('@/lib/access')>()), useIsAdmin: () => role.admin }));

import { MySpend } from '@/pages/me/MySpend';
import { Requests } from '@/pages/spend/Requests';
import { SpendRequestsPanel } from '@/components/SpendRequestsPanel';

const req = (over: Partial<QuotaRequest> = {}): QuotaRequest => ({
  id: '11111111-1111-4111-8111-111111111111', sub: 'sub-alice', period: 'monthly', periodKey: '2026-11', currentCapCents: 5000, currentSource: 'organization',
  currentSpendCents: 4800, requestedCapCents: 10000, wantsTemporary: true, justification: 'Finishing the data migration before the quarter closes.', status: 'pending',
  ruleOutcome: { autoApprove: false, reasons: ['automatic approval is off'], rulesVersion: 0 }, createdAt: '2026-11-28T10:00:00.000Z', decidedAt: null, ...over,
});
const spend = (over: Partial<MySpendData> = {}): MySpendData => ({
  period: 'monthly', periodKey: '2026-11', resets: 'Resets in 3 days', periodStartsAt: '2026-11-01T00:00:00.000Z', periodEndsAt: '2026-12-01T00:00:00.000Z', thresholds: [90, 98], requestsUsed: 0,
  standing: { capUsd: 50, source: 'organization', spendUsd: 48, utilization: 0.96, blocked: false }, warnings: [90], temporary: null, openRequest: null, history: [],
  canRequest: { ok: true }, limits: { maxCapUsd: 100000, maxRequestsPerPeriod: 3, justification: { min: 20, max: 500 } }, ...over,
});
const inbox = (over: Partial<Inbox> = {}): Inbox => ({ rows: [], unread: 0, ...over });
const rulesOf = (over: Partial<ApprovalRules> = {}): ApprovalRules => ({ enabled: false, maxCapUsd: null, maxIncreaseUsd: null, maxIncreasePct: null, maxAutoPerPersonPerPeriod: 1,
  excludedTeams: [], requireBudgetHeadroom: true, maxRequestsPerPeriod: 3, version: 0, updatedBy: null, updatedAt: null, canChange: true,
  limits: { maxCapUsd: 100000, maxIncreasePct: 1000, maxAutoPerPersonPerPeriod: 10, maxRequestsPerPeriod: 20, maxExcludedTeams: 50 }, ...over });
const warns = (over: Partial<WarningSettings> = {}): WarningSettings => ({ thresholds: [90, 98], version: 0, updatedBy: null, updatedAt: null, defaults: [90, 98], max: 5, ...over });

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset();
  role.admin = true;
  m.useMySpend.mockReturnValue(q(spend()));
  m.useMyInbox.mockReturnValue(q(inbox()));
  m.useWarningSettings.mockReturnValue(q(warns()));
  m.useApprovalRules.mockReturnValue(q(rulesOf()));
  m.useDbSettings.mockReturnValue(q({ available: false, reason: 'No database on this Admin Center (local or test): requests are kept in memory.', presets: [] } satisfies DbSettings));
  for (const f of [m.file, m.cancel, m.decide, m.mark, m.preset, m.saveWarnings, m.saveRules]) f.mockResolvedValue({ request: req(), autoApproved: false, decision: { outcome: 'approved' }, changed: true });
  m.markAll.mockResolvedValue({ read: 0 }); m.bulk.mockResolvedValue([]);
});

describe('My spend', () => {
  // Halfway through November 2026 (15 of 30 days), so the pace figures are fixed. Only Date is faked: timers stay real.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-16T00:00:00.000Z')); });
  afterEach(() => { vi.useRealTimers(); });
  test('shows spend against the cap, its source and the 90% warning', () => {
    renderWithProviders(<MySpend />);
    expect(screen.getByText('$48.00')).toBeTruthy();
    expect(screen.getByText(/of \$50\.00 this month/)).toBeTruthy();
    expect(screen.getByText(/the organization default/)).toBeTruthy();
    expect(screen.getByText(/used 90% or more/)).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('96');
    expect(screen.getByText("You're close to your cap")).toBeTruthy();
    expect(screen.getByText('$2.00')).toBeTruthy();                  // left
    expect(screen.getByText('$3.20')).toBeTruthy();                  // daily average: $48 over 15 days
    expect(screen.getByText('$96.00')).toBeTruthy();                 // at that average by Dec 1
    expect(screen.getByText('more than your cap')).toBeTruthy();
    expect(screen.getByText('Warnings at 90% and 98%')).toBeTruthy();
    expect(screen.getByText('3 of 3 requests left')).toBeTruthy();
  });
  test('says when the average so far reaches the cap before the month resets', () => {
    m.useMySpend.mockReturnValue(q(spend({ standing: { capUsd: 50, source: 'user', spendUsd: 30, utilization: 0.6, blocked: false }, warnings: [] })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText('On pace to reach your cap')).toBeTruthy();
    expect(screen.getByText(/you'd reach it around Nov 26/)).toBeTruthy();   // $2 a day, $20 left
  });
  test('within the cap, says where the average ends the month', () => {
    m.useMySpend.mockReturnValue(q(spend({ standing: { capUsd: 50, source: 'user', spendUsd: 15, utilization: 0.3, blocked: false }, warnings: [] })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText("You're within your cap")).toBeTruthy();
    expect(screen.getByText(/you'd spend about \$30\.00 by Dec 1/)).toBeTruthy();
    expect(screen.getByText('within your cap')).toBeTruthy();
  });
  test('says when the cap is reached', () => {
    m.useMySpend.mockReturnValue(q(spend({ standing: { capUsd: 50, source: 'user', spendUsd: 50, utilization: 1, blocked: true }, warnings: [90, 98] })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText(/reached your cap/)).toBeTruthy();
    expect(screen.getByText(/refused until Dec 1, 2026 \(UTC\)/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ask for a higher cap' })).toBeTruthy();
    expect(screen.getByText('requests refused at the cap')).toBeTruthy();
  });
  test('says when nothing is metered yet, and why a request is not possible', () => {
    m.useMySpend.mockReturnValue(q(spend({ standing: null, warnings: [], canRequest: { ok: false, reason: "The gateway hasn't metered any spend for you yet, so there's no cap to raise." } })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText('No spend metered yet')).toBeTruthy();
    expect(screen.getByText(/no cap to raise/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send request' })).toBeNull();
  });
  test('explains a this-month-only cap', () => {
    m.useMySpend.mockReturnValue(q(spend({ temporary: { until: '2026-12-01T00:00:00.000Z', restoresToUsd: null, restoreRemove: true } })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText(/Raised for this month only/)).toBeTruthy();
    expect(screen.getByText(/your group or organization cap/)).toBeTruthy();
  });
  test('the revert date is the UTC month boundary, even west of UTC', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles'); // local time here would show 2026-12-01T00:00Z as Nov 30
    try {
      m.useMySpend.mockReturnValue(q(spend({ temporary: { until: '2026-12-01T00:00:00.000Z', restoresToUsd: 50, restoreRemove: false } })));
      renderWithProviders(<MySpend />);
      expect(screen.getByText(/On Dec 1, 2026 \(UTC\) your cap goes back to \$50\.00/)).toBeTruthy();
    } finally { vi.unstubAllEnvs(); }
  });
  test('the form checks the amount and the reason before it sends, then sends them', async () => {
    renderWithProviders(<MySpend />);
    const send = screen.getByRole('button', { name: 'Send request' });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/New monthly cap/), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText(/Why do you need it/), { target: { value: 'short' } });
    expect(screen.getByText(/Ask for more than your current \$50\.00/)).toBeTruthy();
    expect(screen.getByText(/at least 20 characters/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/New monthly cap/), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText(/Why do you need it/), { target: { value: 'Finishing the data migration before the quarter closes.' } });
    expect((send as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(m.file).toHaveBeenCalledWith({ requestedCapUsd: 100, justification: 'Finishing the data migration before the quarter closes.', wantsTemporary: true }));
  });
  test('the suggestions fill the amount, and "from now on" sends a standing request', async () => {
    renderWithProviders(<MySpend />);
    fireEvent.click(screen.getByRole('button', { name: /\$100/ }));
    expect((screen.getByLabelText(/New monthly cap/) as HTMLInputElement).value).toBe('100');
    expect(screen.getByText(/\(\+\$50\.00\)/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/From now on/));
    fireEvent.change(screen.getByLabelText(/Why do you need it/), { target: { value: 'The team moved the nightly evals onto Claude Code.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(m.file).toHaveBeenCalledWith({ requestedCapUsd: 100, justification: 'The team moved the nightly evals onto Claude Code.', wantsTemporary: false }));
  });
  test('once the monthly limit is used, says so instead of showing the form', () => {
    m.useMySpend.mockReturnValue(q(spend({ requestsUsed: 3, canRequest: { ok: false, reason: "You've made 3 requests this month, the most allowed. You can ask again when the month resets." } })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText('0 of 3 requests left')).toBeTruthy();
    expect(screen.getByText(/the most allowed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send request' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ask for a higher cap' })).toBeNull();
  });
  test('an open request shows what was asked and can be withdrawn', async () => {
    m.useMySpend.mockReturnValue(q(spend({ openRequest: req(), canRequest: { ok: false, reason: 'You already have a request waiting for a decision.' } })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText('Your request is waiting')).toBeTruthy();
    expect(screen.getByText(/Request waiting · \$100\.00/)).toBeTruthy();
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toMatch(/With the admin/);
    expect(screen.getByText(/Needs an admin: automatic approval is off/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw request' }));
    await waitFor(() => expect(m.cancel).toHaveBeenCalledWith(req().id));
  });
  test('lists earlier requests with the decision, and notifications; marks unread ones read', async () => {
    m.useMySpend.mockReturnValue(q(spend({ history: [{ ...req({ status: 'denied' }), decision: { id: 'd', requestId: req().id, decidedBy: 'admin@example.com', outcome: 'denied', approvalType: null, capCents: null, note: 'Budget is tight.', overBudget: false, gatewayAuditId: null, createdAt: '2026-11-28T11:00:00.000Z' } }] })));
    m.useMyInbox.mockReturnValue(q(inbox({ unread: 1, rows: [{ id: 'n1', kind: 'request.decided', severity: 'info', title: 'Request denied', body: 'Your request for $100.00 a month was denied.', link: '/my/spend', createdAt: '2026-11-28T11:00:00.000Z', readAt: null }] })));
    renderWithProviders(<MySpend />);
    expect(screen.getByText('Your earlier requests')).toBeTruthy();
    expect(screen.getByText('Budget is tight.')).toBeTruthy();
    expect(screen.getByText('Request denied')).toBeTruthy();
    await waitFor(() => expect(m.mark).toHaveBeenCalledWith(['n1']), { timeout: 3000 });
  });
  test('says when the page is unavailable', () => {
    m.useMySpend.mockReturnValue(qError('gateway unreachable'));
    renderWithProviders(<MySpend />);
    expect(screen.getByText('Your spend is unavailable')).toBeTruthy();
  });
});

/** The inbox marks read only once it's on screen: this observer reports every element as visible at once. */
function onScreen() {
  const prev = globalThis.IntersectionObserver;
  class Visible { constructor(private cb: IntersectionObserverCallback) {} observe(el: Element) { this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as unknown as IntersectionObserver); } unobserve() {} disconnect() {} takeRecords() { return []; } }
  Object.defineProperty(globalThis, 'IntersectionObserver', { writable: true, configurable: true, value: Visible });
  return () => Object.defineProperty(globalThis, 'IntersectionObserver', { writable: true, configurable: true, value: prev });
}
const queue = (over: Partial<QueueResp> = {}): QueueResp => ({ rows: [{ ...req(), person: { email: 'alice@example.com', name: null, username: 'alice', teams: ['eng'], status: 'active' }, decision: null }], total: 1, page: 1, limit: 50, pending: 1, ...over });
const detail = (over: Partial<RequestDetail> = {}): RequestDetail => ({ request: req(), decision: null, person: { sub: 'sub-alice', email: 'alice@example.com', username: 'alice', teams: ['eng'], status: 'active' },
  live: { capUsd: 50, source: 'organization', spendUsd: 48, capCents: 5000 }, temporary: null, history: [], ...over });
const renderRequests = (route = '/spend/requests') => renderWithProviders(<Routes><Route path="/spend/requests" element={<Requests />} /><Route path="/spend/requests/:id" element={<Requests />} /></Routes>, { route });

describe('Spend › Requests', () => {
  beforeEach(() => { m.useRequestQueue.mockReturnValue(q(queue())); m.useRequestDetail.mockReturnValue(q(undefined)); m.useAdminInbox.mockReturnValue(q(inbox())); });
  test('lists waiting requests with who, how much and the current cap', () => {
    renderRequests();
    expect(screen.getByText('1 waiting')).toBeTruthy();
    const row = screen.getByText('alice@example.com').closest('tr')!;
    expect(within(row).getByText('$100.00')).toBeTruthy();
    expect(within(row).getByText('organization default')).toBeTruthy();                 // the cap they asked under: $50.00
    expect(within(row).getByText('$48.00 spent')).toBeTruthy();
    expect(within(row).queryByText('Waiting')).toBeNull();                               // under Waiting, every row is
  });
  test('All shows each request\'s status', () => {
    renderRequests('/spend/requests?view=all');
    expect(within(screen.getByText('alice@example.com').closest('tr')!).getByText('Waiting')).toBeTruthy();
  });
  test('an empty queue says where requests come from', () => {
    m.useRequestQueue.mockReturnValue(q(queue({ rows: [], total: 0, pending: 0 })));
    renderRequests();
    expect(screen.getByText('Nothing waiting')).toBeTruthy();
  });
  test('approving sends the type, the amount and the cap the admin saw', async () => {
    m.useRequestDetail.mockReturnValue(q(detail()));
    renderRequests(`/spend/requests/${req().id}`);
    expect(await screen.findByText('Cap request')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Standing cap' }));
    fireEvent.change(screen.getByLabelText(/Cap \(USD a month\)/), { target: { value: '75' } });
    fireEvent.change(screen.getByLabelText(/Note to them/), { target: { value: 'Go for it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(m.decide).toHaveBeenCalledWith(req().id, { outcome: 'approved', approvalType: 'standing', capUsd: 75, note: 'Go for it.', expected: { capUsd: 50, source: 'organization' } }));
  });
  // Two tests, each on its own sheet: a decision closes the sheet when it succeeds.
  test('approving with no cap sends no amount', async () => {
    m.useRequestDetail.mockReturnValue(q(detail()));
    renderRequests(`/spend/requests/${req().id}`);
    await screen.findByText('Cap request');
    fireEvent.click(screen.getByRole('radio', { name: 'No cap' }));
    expect(screen.queryByLabelText(/Cap \(USD a month\)/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(m.decide).toHaveBeenLastCalledWith(req().id, { outcome: 'approved', approvalType: 'exempt', note: undefined, expected: { capUsd: 50, source: 'organization' } }));
  });
  test('denying sends only the note', async () => {
    m.useRequestDetail.mockReturnValue(q(detail()));
    renderRequests(`/spend/requests/${req().id}`);
    await screen.findByText('Cap request');
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(m.decide).toHaveBeenLastCalledWith(req().id, { outcome: 'denied', note: undefined, expected: { capUsd: 50, source: 'organization' } }));
  });
  test('viewers see the request but no decision controls', async () => {
    role.admin = false;
    m.useRequestDetail.mockReturnValue(q(detail()));
    renderRequests(`/spend/requests/${req().id}`);
    expect(await screen.findByText(/view-only access/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
  test('a decided request shows who decided and how', async () => {
    m.useRequestDetail.mockReturnValue(q(detail({ request: req({ status: 'approved' }), decision: { id: 'd', requestId: req().id, decidedBy: 'admin@example.com', outcome: 'approved', approvalType: 'this_period', capCents: 10000, note: null, overBudget: false, gatewayAuditId: 'aud-1', createdAt: '2026-11-28T11:00:00.000Z' } })));
    renderRequests(`/spend/requests/${req().id}`);
    expect(await screen.findByText(/by admin@example\.com/)).toBeTruthy();
    expect(screen.getByText(/This month only, \$100\.00/)).toBeTruthy();
    expect(screen.getByText(/on Nov 28, 11:00 UTC/)).toBeTruthy();                       // UTC, labelled (2026-12-01)
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
  test('an automatic approval says which version of the rules approved it', async () => {
    m.useRequestDetail.mockReturnValue(q(detail({ request: req({ status: 'auto_approved' }), decision: { id: 'd', requestId: req().id, decidedBy: 'rule:4', outcome: 'approved', approvalType: 'standing', capCents: 10000, note: 'Approved automatically: within the rules.', overBudget: false, gatewayAuditId: 'aud-1', createdAt: '2026-11-28T11:00:00.000Z' } })));
    renderRequests(`/spend/requests/${req().id}`);
    expect(await screen.findByText(/by the automatic-approval rules \(version 4\)/)).toBeTruthy();
  });
  test('admin notifications show and are marked read; viewers see them without marking', async () => {
    m.useAdminInbox.mockReturnValue(q({ unread: 1, rows: [{ id: 'n9', kind: 'revert.skipped', severity: 'warn', title: 'Temporary cap not reverted', body: 'sub-alice: someone changed it since.', link: '/spend/requests/x', createdAt: '2026-12-01T01:00:00.000Z', readAt: null }] } satisfies Inbox));
    const restore = onScreen();
    try {
      renderRequests();
      expect(screen.getByText('Temporary cap not reverted')).toBeTruthy();
      expect(screen.getByText('1 new')).toBeTruthy();
      await waitFor(() => expect(m.mark).toHaveBeenCalledWith(['n9'], { n9: 1 }), { timeout: 3000 });
    } finally { restore(); }
  });
  test('automatic approval starts off; the admin turns it on with a limit and a left-out group', async () => {
    renderRequests();
    expect(screen.getByText('Every request waits for an admin.')).toBeTruthy();
    expect(screen.getByText('Off')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change automatic approval' }));
    fireEvent.click(screen.getByLabelText(/Approve automatically when a request is within these limits/));
    expect(screen.getByText(/Set at least one limit/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/New cap at most/), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText('Add a group'), { target: { value: 'contractors' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(m.saveRules).toHaveBeenCalledWith({ enabled: true, maxCapUsd: 200, maxIncreaseUsd: null, maxIncreasePct: null, maxAutoPerPersonPerPeriod: 1, maxRequestsPerPeriod: 3, excludedTeams: ['contractors'] }, 0));
  });
  test('automatic approval reads as rules in words, with the version and who set it', () => {
    m.useApprovalRules.mockReturnValue(q(rulesOf({ enabled: true, maxCapUsd: 200, maxIncreaseUsd: 100, maxIncreasePct: 50, maxAutoPerPersonPerPeriod: 2, excludedTeams: ['contractors'], version: 4, updatedBy: 'admin@example.com', updatedAt: '2026-11-20T10:00:00.000Z' })));
    renderRequests();
    expect(screen.getByText('On')).toBeTruthy();
    expect(screen.getByText('The new cap is at most $200 a month.')).toBeTruthy();
    expect(screen.getByText('The increase is at most $100 and at most 50% of their current cap (the lower wins).')).toBeTruthy();
    expect(screen.getByText('At most 2 automatic approvals per person a month.')).toBeTruthy();
    expect(screen.getByText('Never for contractors: an admin decides.')).toBeTruthy();
    expect(screen.getByText(/Version 4, set by admin@example\.com on/)).toBeTruthy();
  });
  test('automatic approval checks the numbers before saving', () => {
    renderRequests();
    fireEvent.click(screen.getByRole('button', { name: 'Change automatic approval' }));
    fireEvent.change(screen.getByLabelText(/Increase at most \(%\)/), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText(/Automatic approvals per person/), { target: { value: '' } });
    expect(screen.getByText('Increase in percent: a whole number from 1 to 1000.')).toBeTruthy();
    expect(screen.getByText('Automatic approvals per person: a whole number from 1 to 10.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });
  test('without people management the rules say why they don\'t act and can\'t be changed; viewers get no controls', () => {
    m.useApprovalRules.mockReturnValue(q(rulesOf({ enabled: true, maxCapUsd: 200, canChange: false })));
    const { unmount } = renderRequests();
    expect(screen.getByText('On, not acting')).toBeTruthy();
    expect(screen.getByText(/People management is off on this Admin Center/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Change automatic approval' })).toBeNull();
    unmount();
    role.admin = false;
    m.useApprovalRules.mockReturnValue(q(rulesOf()));
    renderRequests();
    expect(screen.queryByRole('button', { name: 'Change automatic approval' })).toBeNull();
  });
  test('the warnings panel shows the thresholds, and the admin changes them', async () => {
    renderRequests();
    expect(screen.getByText(/The defaults \(90%, 98%\): nothing changed yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change cap warnings' }));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);   // nothing changed yet
    fireEvent.click(screen.getByRole('button', { name: 'Remove 98%' }));
    fireEvent.change(screen.getByLabelText(/Add a threshold/), { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(m.saveWarnings).toHaveBeenCalledWith([75, 90], 0));
  });
  test('the warnings panel refuses a repeat or an out-of-range value, and offers the defaults', () => {
    m.useWarningSettings.mockReturnValue(q(warns({ thresholds: [80], version: 3, updatedBy: 'admin@example.com', updatedAt: '2026-11-20T10:00:00.000Z' })));
    renderRequests();
    expect(screen.getByText(/Set by admin@example\.com on/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change cap warnings' }));
    const box = screen.getByLabelText(/Add a threshold/);
    fireEvent.change(box, { target: { value: '80' } });
    expect(screen.getByText('80% is already there.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: '0' } });
    expect(screen.getByText('A whole percentage from 1 to 100.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Use the defaults \(90%, 98%\)/ }));
    expect(screen.getByText('98%')).toBeTruthy();
  });
  test('viewers see the thresholds without the controls; an empty list reads as off', () => {
    role.admin = false;
    m.useWarningSettings.mockReturnValue(q(warns({ thresholds: [], version: 1, updatedBy: 'admin@example.com', updatedAt: '2026-11-20T10:00:00.000Z' })));
    renderRequests();
    expect(screen.getByText(/Off: no warnings before the cap/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Change cap warnings' })).toBeNull();
  });
  test('the database panel shows the pause window and changes it', async () => {
    m.useDbSettings.mockReturnValue(q({ available: true, state: { clusterId: 'claude-gateway-console-quota', status: 'available', minCapacity: 0, maxCapacity: 2, secondsUntilAutoPause: 3600, preset: '1h' },
      presets: [{ preset: '5m', estimateUsdPerMonth: 13 }, { preset: '1h', estimateUsdPerMonth: 15 }, { preset: 'never', estimateUsdPerMonth: 44 }] } satisfies DbSettings));
    renderRequests();
    expect(screen.getByText(/Pause after:/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /1 hour/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /5 minutes/ }));
    await waitFor(() => expect(m.preset).toHaveBeenCalledWith('5m'));
  });
});

// The 500-person scale test: 150 waiting with no pager, ids as names, no search, no bulk
// decisions, and an inbox that marked unseen notices read.
const rowN = (i: number, over: Partial<QueueRow> = {}): QueueRow => ({
  ...req({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, sub: `sub-${i}` }),
  person: { email: `p${i}@example.com`, name: `Person ${i}`, username: `sub-${i}`, teams: ['eng'], status: 'active' }, decision: null, ...over,
});
describe('Spend › Requests at scale', () => {
  beforeEach(() => { m.useRequestQueue.mockReturnValue(q(queue())); m.useRequestDetail.mockReturnValue(q(undefined)); m.useAdminInbox.mockReturnValue(q(inbox())); });
  test('shows each person by name and email, never their id', () => {
    m.useRequestQueue.mockReturnValue(q(queue({ rows: [rowN(1)] })));
    renderRequests();
    const r = screen.getByText('Person 1').closest('tr')!;
    expect(within(r).getByText('p1@example.com')).toBeTruthy();
    expect(within(r).queryByText('sub-1')).toBeNull();
    expect(within(r).getByText('Finishing the data migration before the quarter closes.')).toBeTruthy();   // the reason, in the row
    expect(within(r).getByText('+$50.00 · this month only')).toBeTruthy();
  });
  test('amounts have thousands separators', () => {
    m.useRequestQueue.mockReturnValue(q(queue({ rows: [rowN(1, { requestedCapCents: 150000, currentCapCents: 50000 })] })));
    renderRequests();
    expect(screen.getByText('$1,500.00')).toBeTruthy();
  });
  test('pages through a long queue', async () => {
    m.useRequestQueue.mockReturnValue(q(queue({ rows: Array.from({ length: 50 }, (_, i) => rowN(i)), total: 150, pending: 150 })));
    renderRequests();
    expect(screen.getByText('150 waiting')).toBeTruthy();
    expect(screen.getByText('Page 1 of 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(m.useRequestQueue).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 })));
  });
  test('searches names, emails and reasons, and filters by team, through the API', async () => {
    m.useRequestQueue.mockReturnValue(q(queue({ teams: ['eng', 'sales'] })));
    renderRequests('/spend/requests?page=3');
    fireEvent.change(screen.getByLabelText('Search requests'), { target: { value: 'isla' } });
    await waitFor(() => expect(m.useRequestQueue).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'isla', page: 1 })));
    fireEvent.change(screen.getByLabelText('Filter by team'), { target: { value: 'sales' } });
    await waitFor(() => expect(m.useRequestQueue).toHaveBeenLastCalledWith(expect.objectContaining({ team: 'sales', q: 'isla' })));
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(m.useRequestQueue).toHaveBeenLastCalledWith(expect.objectContaining({ team: '', q: '' })));
  });
  test('the admin selects requests and approves them as each asked; one that changed stays selected with the reason', async () => {
    const rows = [rowN(1, { wantsTemporary: true }), rowN(2, { wantsTemporary: false, requestedCapCents: 8000 })];
    m.useRequestQueue.mockReturnValue(q(queue({ rows, total: 2, pending: 2 })));
    m.bulk.mockResolvedValue([{ id: rows[0].id, ok: true }, { id: rows[1].id, ok: false, code: 'changed', message: 'Their cap changed since they asked (now $150.00). Open the request to decide.' }]);
    renderRequests();
    fireEvent.click(screen.getByLabelText('Select all rows on this page'));
    const bar = screen.getByRole('toolbar', { name: 'Bulk decisions' });
    expect(within(bar).getByText('2 selected')).toBeTruthy();
    expect(within(bar).getByText('+$80.00 a month as asked')).toBeTruthy();                   // $50 + $30 more
    fireEvent.click(within(bar).getByRole('button', { name: 'Approve…' }));
    const go = await screen.findByRole('button', { name: 'Approve 2 requests' });
    expect(screen.getByText(/1 request for this month only .*, 1 standing cap\./)).toBeTruthy();
    fireEvent.click(go);
    await waitFor(() => expect(m.bulk).toHaveBeenCalledWith([rows[0].id, rows[1].id], { outcome: 'approved', approvalType: 'as_asked' }, expect.any(Function)));
    expect(await screen.findByText('Approved 1 of 2 requests')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe(`/spend/requests/${rows[1].id}`);
    expect(screen.getByText(/Their cap changed since they asked/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(within(screen.getByRole('toolbar', { name: 'Bulk decisions' })).getByText('1 selected')).toBeTruthy());
  });
  test('a bulk denial carries the note to each person, and the decided ones leave the selection', async () => {
    const rows = [rowN(1)];
    m.useRequestQueue.mockReturnValue(q(queue({ rows, total: 1, pending: 1 })));
    m.bulk.mockResolvedValue([{ id: rows[0].id, ok: true }]);
    renderRequests();
    fireEvent.click(screen.getByLabelText('Select Person 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Deny…' }));
    fireEvent.change(await screen.findByLabelText(/Why \(they see this\)/), { target: { value: 'Budget is committed.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Deny 1 request' }));
    await waitFor(() => expect(m.bulk).toHaveBeenCalledWith([rows[0].id], { outcome: 'denied', note: 'Budget is committed.' }, expect.any(Function)));
    expect(await screen.findByText('Denied 1 of 1 request')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Bulk decisions' })).toBeNull());
  });
  test('a page past the end (its last requests just decided) moves to the last page', async () => {
    m.useRequestQueue.mockReturnValue(q(queue({ rows: [], total: 120, page: 4, pending: 120 })));
    renderRequests('/spend/requests?page=4');
    await waitFor(() => expect(m.useRequestQueue).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3 })));
  });
  test('a request decided elsewhere leaves the selection when it shows as decided', async () => {
    const rows = [rowN(1), rowN(2)];
    m.useRequestQueue.mockReturnValue(q(queue({ rows, total: 2, pending: 2 })));
    renderRequests();
    fireEvent.click(screen.getByLabelText('Select all rows on this page'));
    expect(within(screen.getByRole('toolbar', { name: 'Bulk decisions' })).getByText('2 selected')).toBeTruthy();
    m.useRequestQueue.mockReturnValue(q(queue({ rows: [rowN(1, { status: 'approved' }), rows[1]], total: 2, pending: 1 })));
    fireEvent.change(screen.getByLabelText('Search requests'), { target: { value: 'p' } });   // any re-render with the new data
    await waitFor(() => expect(within(screen.getByRole('toolbar', { name: 'Bulk decisions' })).getByText('1 selected')).toBeTruthy());
  });
  test('viewers and the Decided view get no selection', () => {
    role.admin = false;
    const { unmount } = renderRequests();
    expect(screen.queryByLabelText('Select all rows on this page')).toBeNull();
    unmount();
    role.admin = true;
    renderRequests('/spend/requests?view=decided');
    expect(screen.queryByLabelText('Select all rows on this page')).toBeNull();
  });
  test('the inbox lists the newest ten, marks only those read, and offers Show more and Mark all read', async () => {
    const notes = Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, kind: 'revert.skipped', severity: 'warn' as const, title: `Notice ${i}`, body: 'b', link: null, createdAt: '2026-12-01T01:00:00.000Z', readAt: null }));
    m.useAdminInbox.mockReturnValue(q({ rows: notes, unread: 25, total: 25 } satisfies Inbox));
    const restore = onScreen();
    renderRequests();
    restore();
    expect(screen.getByText('Notice 9')).toBeTruthy(); expect(screen.queryByText('Notice 10')).toBeNull();
    expect(screen.getByText('10 of 25')).toBeTruthy();
    await waitFor(() => expect(m.mark).toHaveBeenCalledWith(notes.slice(0, 10).map((n) => n.id), Object.fromEntries(notes.slice(0, 10).map((n) => [n.id, 1]))), { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(m.markAll).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getByText('Notice 24')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });
  test('notices below the fold are not marked read until the panel is on screen', async () => {
    m.useAdminInbox.mockReturnValue(q({ unread: 1, total: 1, rows: [{ id: 'n1', kind: 'revert.skipped', severity: 'warn', title: 'Temporary cap not reverted', body: 'x', link: null, createdAt: '2026-12-01T01:00:00.000Z', readAt: null }] } satisfies Inbox));
    renderRequests();                                                                       // the setup's observer never reports it visible
    await new Promise((r) => setTimeout(r, 2300));
    expect(m.mark).not.toHaveBeenCalled();
  });
  test('a digest says how many and opens the queue', () => {
    m.useAdminInbox.mockReturnValue(q({ unread: 1, total: 1, rows: [{ id: 'd1', kind: 'request.created', severity: 'info', title: '12 new spend cap requests', body: 'Latest: p1@example.com asks for $100.00 a month (now $50.00, spent $48.00). 12 waiting in all.', link: '/spend/requests', createdAt: '2026-12-01T01:00:00.000Z', readAt: null, count: 12 }] } satisfies Inbox));
    renderRequests();
    expect(screen.getByRole('link', { name: '12 new spend cap requests' }).getAttribute('href')).toBe('/spend/requests');
  });
});

describe('Overview panel', () => {
  test('shows waiting and the week\'s decisions', () => {
    renderWithProviders(<SpendRequestsPanel b={{ pending: 2, oldestPendingAt: new Date(Date.now() - 5 * 3_600_000).toISOString(), decided7d: { approved: 3, autoApproved: 1, denied: 1 } }} />);
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText(/waiting, oldest 5 hours/)).toBeTruthy();
    expect(screen.getByText(/in 7 days/)).toBeTruthy();
  });
});
