// People's "More: groups and orphans" tables. Found on live data 2026-11-04: an orphan whose audit-log row has no
// request count arrives with requests: null, and the Orphans table's cell called null.toLocaleString(), so the whole
// People page went blank.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { UsersResp } from '@/lib/api';
import { People } from '@/pages/access/People';
import { q, renderWithProviders } from '../utils';
import users from '../../../api/test/fixtures/responses/users.json';
import config from '../../../api/test/fixtures/responses/config.json';
import quotas from '../../../api/test/fixtures/responses/quotas.json';
import clients from '../../../api/test/fixtures/responses/usage_clients.json';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useUsers: vi.fn(), useUsageClients: vi.fn(), useQuotas: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...m }));
vi.mock('@/lib/groups', async (orig) => ({ ...(await orig<typeof import('@/lib/groups')>()), useGroups: () => q({ groups: [], groupLimitMode: 'min' }) }));
vi.mock('@/lib/onboarding', async (orig) => ({ ...(await orig<typeof import('@/lib/onboarding')>()), useOnboarding: () => q(undefined) }));
vi.mock('@/lib/offboarding', async (orig) => ({ ...(await orig<typeof import('@/lib/offboarding')>()), useOffboarding: () => q({ records: [] }) }));

const base = users as unknown as UsersResp;
const orphan = (sub: string, requests: number | null, lastSeen: string) => ({ sub, email: null, requests, lastSeen, former: null });

describe('People · orphans', () => {
  beforeEach(() => {
    m.useApi.mockImplementation((path: string) => (path === '/config' ? q(config) : q(undefined)));
    m.useUsageClients.mockReturnValue(q(clients));
    m.useQuotas.mockReturnValue(q(quotas));
  });
  test('an orphan with no request count shows "—" and the page still renders', () => {
    m.useUsers.mockReturnValue(q({ ...base, orphans: [orphan('aaaa1111-0000-0000-0000-000000000001', null, '2026-10-30T04:00:19.345Z'), orphan('aaaa1111-0000-0000-0000-000000000002', 16, '2026-10-30T16:33:46.669Z')] }));
    renderWithProviders(<People />, { route: '/access/people?range=7d' });
    fireEvent.click(screen.getByText(/More: groups and orphans/));
    const table = screen.getByRole('table', { name: 'Orphans' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => within(r).getAllByRole('cell')[1].textContent)).toEqual(['16', '—']); // newest first
  });
});

// "Rank by": presets that are column sorts over the list already loaded, kept in the URL, shown in the table.
describe('People · Rank by', () => {
  const row = (i: number, o: { usd?: number; tokens?: number; mtd?: number; cap?: number | null; requests?: number }) => ({
    ...base.users[0], username: `u${i}`, sub: `sub-${i}`, email: `p${i}@example.test`,
    activity: o.requests == null ? null : { requests: o.requests, errors: 0, sessions: 1, bootstraps: 0, managed: 0, lastSeen: `2026-10-0${i}T00:00:00.000Z` },
    usage: o.usd == null ? null : { cost: o.usd, tokens: o.tokens ?? 0, sessions: 1, todayUsd: 0 },
    spend: o.mtd == null ? null : { monthToDate: o.mtd, cap: o.cap ?? null, utilization: o.cap ? o.mtd / o.cap : null },
  });
  const people = [row(1, { usd: 5, tokens: 900, mtd: 40, cap: 50, requests: 3 }), row(2, { usd: 50, tokens: 100, mtd: 10, cap: 100, requests: 30 }), row(3, { usd: 20, tokens: 500, mtd: 90, cap: null, requests: 1 })];
  beforeEach(() => {
    localStorage.clear();
    m.useApi.mockImplementation((path: string) => (path === '/config' ? q(config) : q(undefined)));
    m.useUsageClients.mockReturnValue(q(clients));
    m.useQuotas.mockReturnValue(q(quotas));
    m.useUsers.mockReturnValue(q({ ...base, users: people, orphans: [] }));
  });
  const order = () => within(screen.getByRole('table', { name: undefined, hidden: false })).getAllByRole('row').slice(1).map((r) => r.textContent?.match(/p\d@example\.test/)?.[0]);
  test('defaults to spend this month (meter), highest first', () => {
    renderWithProviders(<People />, { route: '/access/people?range=7d' });
    expect(screen.getByRole('combobox', { name: 'Rank by' })).toHaveValue('mtd');
    expect(order()).toEqual(['p3@example.test', 'p1@example.test', 'p2@example.test']);
  });
  test('a preset re-sorts and shows its column even though it is hidden by default', () => {
    renderWithProviders(<People />, { route: '/access/people?range=7d' });
    expect(screen.queryByRole('columnheader', { name: /Telemetry USD/ })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Rank by' }), { target: { value: 'usd' } });
    expect(screen.getByRole('columnheader', { name: /Telemetry USD/ })).toHaveAttribute('aria-sort', 'descending');
    expect(order()).toEqual(['p2@example.test', 'p3@example.test', 'p1@example.test']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Rank by' }), { target: { value: 'cap' } });
    // p3 has no cap, so they sort last
    expect(order()).toEqual(['p1@example.test', 'p2@example.test', 'p3@example.test']);
  });
  test('the link from Usage (?sort=-Tokens) lands on the matching preset; a header sort reads as Custom', () => {
    renderWithProviders(<People />, { route: '/access/people?range=7d&sort=-Tokens' });
    expect(screen.getByRole('combobox', { name: 'Rank by' })).toHaveValue('tokens');
    expect(order()).toEqual(['p1@example.test', 'p3@example.test', 'p2@example.test']);
    fireEvent.click(screen.getByRole('columnheader', { name: 'Status' }));
    expect(screen.getByRole('combobox', { name: 'Rank by' })).toHaveValue('custom');
  });
  test('Export CSV keeps the order on screen', async () => {
    const blobs: Blob[] = [];
    const create = vi.fn((b: Blob) => { blobs.push(b); return 'blob:x'; });
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderWithProviders(<People />, { route: '/access/people?range=7d&sort=-requests' });
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    const text = await new Promise<string>((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.readAsText(blobs[0]); });
    expect(text.split('\n').slice(1).map((l) => l.split(',')[0].replace(/"/g, ''))).toEqual(['p2@example.test', 'p1@example.test', 'p3@example.test']);
    click.mockRestore();
  });
});

// The 500-person scale test: "Isla Diaz" and "data-science" found nobody, and names weren't shown.
describe('People · names and search', () => {
  const person = (i: number, name: string | null, groups: string[]) => ({ ...base.users[0], username: `u${i}`, sub: `sub-${i}`, email: `p${i}@example.test`, name, groups, activity: null, usage: null, spend: null });
  beforeEach(() => {
    localStorage.clear();
    m.useApi.mockImplementation((path: string) => (path === '/config' ? q(config) : q(undefined)));
    m.useUsageClients.mockReturnValue(q(clients));
    m.useQuotas.mockReturnValue(q(quotas));
    m.useUsers.mockReturnValue(q({ ...base, users: [person(1, 'Isla Diaz', ['data-science']), person(2, null, ['sales']), person(3, 'Omar Ito', ['sales', 'data-science'])], orphans: [] }));
  });
  const shown = () => within(screen.getByRole('table')).getAllByRole('row').slice(1).map((r) => r.textContent?.match(/p\d@example\.test/)?.[0]).sort();
  test('shows the name with the email under it, or the email alone', () => {
    renderWithProviders(<People />, { route: '/access/people?range=7d' });
    const r1 = screen.getByText('Isla Diaz').closest('tr')!;
    expect(within(r1).getByText('p1@example.test')).toBeTruthy();
    expect(screen.getByText('p2@example.test')).toBeTruthy();
  });
  // 2026-12-01: "#0 Everyone (base)" repeated on all 500 rows.
  test('one policy for everyone: the column shows groups and the policy is named once above the table', () => {
    renderWithProviders(<People />, { route: '/access/people?range=7d' });
    expect(screen.getByRole('columnheader', { name: /^Groups/ })).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: /^Policy/ })).toBeNull();
    expect(screen.getByText(/Everyone gets/)).toBeTruthy();
    expect(within(screen.getByText('Isla Diaz').closest('tr')!).getByText('data-science')).toBeTruthy();
  });
  test('people on different policies keep the Policy column', () => {
    m.useUsers.mockReturnValue(q({ ...base, users: [{ ...person(1, 'Isla Diaz', ['data-science']), policyIndex: 0 }, { ...person(2, null, ['sales']), policyIndex: 1 }], orphans: [] }));
    renderWithProviders(<People />, { route: '/access/people?range=7d' });
    expect(screen.getByRole('columnheader', { name: /^Policy/ })).toBeTruthy();
    expect(screen.queryByText(/Everyone gets/)).toBeNull();
  });
  test('searches names, emails and groups', () => {
    renderWithProviders(<People />, { route: '/access/people?range=7d' });
    const box = screen.getByPlaceholderText('Search name, email or group…');
    fireEvent.change(box, { target: { value: 'Isla Diaz' } }); expect(shown()).toEqual(['p1@example.test']);
    fireEvent.change(box, { target: { value: 'p2@' } }); expect(shown()).toEqual(['p2@example.test']);
    fireEvent.change(box, { target: { value: 'data-science' } }); expect(shown()).toEqual(['p1@example.test', 'p3@example.test']);
  });
});
