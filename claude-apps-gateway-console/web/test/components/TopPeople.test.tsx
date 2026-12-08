// Top people (Usage), the Overview card and their ranking: highest first, ties by email, footers that say what the
// list is the top of, and links that open People sorted the same way.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import type { UsageTopResp } from '@/lib/api';
import { rankPeople, TopPeopleList, TopSpendersCard, type RankedPerson } from '@/components/TopPeople';
import { q, qError, renderWithProviders } from '../utils';

const m = vi.hoisted(() => ({ useApi: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...m }));

const person = (i: number, value: number, extra: Partial<RankedPerson> = {}): RankedPerson => ({
  sub: `sub-${String(i).padStart(4, '0')}`, email: `p${String(i).padStart(4, '0')}@example.test`, value, inDirectory: true, monthToDate: null, cap: null, utilization: null, ...extra,
});

describe('rankPeople', () => {
  test('highest first, nobody at zero, ties by email so the order never shuffles', () => {
    const r = rankPeople([person(3, 5), person(1, 0), person(2, 9), person(5, 5), person(4, 5)]);
    expect(r.map((x) => x.email)).toEqual(['p0002@example.test', 'p0003@example.test', 'p0004@example.test', 'p0005@example.test']);
  });
});

describe('TopPeopleList', () => {
  const thirty = rankPeople(Array.from({ length: 30 }, (_, i) => person(i + 1, 100 - i)));
  const total = thirty.reduce((a, r) => a + r.value, 0);
  test('top 10 of 30: ten rows, a footer with the share they hold, and a link to everyone in People', () => {
    renderWithProviders(<TopPeopleList ranked={thirty} by="cost" top={10} total={total} personHref={(s) => `/access/people/${s}`} allHref="/access/people?sort=-USD&range=7d" />);
    const list = screen.getByRole('list', { name: 'Top 10 by estimated spend' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(10);
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('p0001@example.test');
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('$100.00');
    const shown = thirty.slice(0, 10).reduce((a, r) => a + r.value, 0);
    expect(screen.getByText(new RegExp(`Top 10 of 30 people with estimated spend · together ${((100 * shown) / total).toFixed(1)}% of \\$${total.toLocaleString('en-US')}\\.00 estimated spend`))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See all 30 in People, ranked by estimated spend →' })).toHaveAttribute('href', '/access/people?sort=-USD&range=7d');
    expect(screen.getByRole('link', { name: 'p0001@example.test' })).toHaveAttribute('href', '/access/people/sub-0001');
  });
  test('fewer people than asked for: all of them, said so', () => {
    renderWithProviders(<TopPeopleList ranked={thirty.slice(0, 3)} by="tokens" top={10} total={1} personHref={(s) => s} allHref="/x" />);
    expect(screen.getByText('All 3 people with tokens')).toBeInTheDocument();
  });
  test('someone not in the directory is marked; the bar colour follows their spend-cap use', () => {
    const rows = rankPeople([person(1, 9, { inDirectory: false }), person(2, 8, { utilization: 1.2, monthToDate: 12, cap: 10 }), person(3, 7, { utilization: 0.8, monthToDate: 8, cap: 10 }), person(4, 6, { utilization: 0.1, monthToDate: 1, cap: 10 })]);
    const { container } = renderWithProviders(<TopPeopleList ranked={rows} by="requests" top={10} total={30} personHref={(s) => s} allHref="/x" />);
    const items = screen.getAllByRole('listitem');
    expect(within(items[0]).getByText('Not in directory')).toBeInTheDocument();
    expect(within(items[1]).queryByText('Not in directory')).toBeNull();
    const fills = [...container.querySelectorAll('li .hidden.md\\:block span span')].map((e) => e.className);
    expect(fills[0]).toMatch(/bg-fg-3/); expect(fills[1]).toMatch(/bg-bad/); expect(fills[2]).toMatch(/bg-warn/); expect(fills[3]).toMatch(/bg-ok/);
    expect(items[1]).toHaveTextContent('$12.00 / $10.00');
  });
});

describe('TopSpendersCard (Overview)', () => {
  const resp = (rows: UsageTopResp['rows'], people = rows.length, total = 100): UsageTopResp => ({ by: 'cost', n: 5, total, people, rows, source: '' });
  const row = (rank: number, value: number) => ({ rank, sub: `sub-${rank}`, email: `p${rank}@example.test`, value, share: value / 100 });
  beforeEach(() => { m.useApi.mockReset(); });
  test('asks the API for the top five (not the whole list) and shows them with their share of the total', () => {
    m.useApi.mockReturnValue(q(resp([row(1, 30), row(2, 20), row(3, 10), row(4, 5), row(5, 5)], 40)));
    renderWithProviders(<TopSpendersCard />, { route: '/?range=7d' });
    expect(m.useApi).toHaveBeenCalledWith('/usage/top', { by: 'cost', n: 5 });
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByText('Top 5 = 70.0% of $100.00')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'p1@example.test' })).toHaveAttribute('href', '/access/people/sub-1?range=7d');
    expect(screen.getByRole('link', { name: 'Top people →' })).toHaveAttribute('href', '/spend/usage?rank=cost&range=7d#top-people');
  });
  test('loading, empty and unavailable', () => {
    m.useApi.mockReturnValue(q(undefined));
    const { unmount } = renderWithProviders(<TopSpendersCard />);
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    unmount();
    m.useApi.mockReturnValue(q(resp([])));
    const r2 = renderWithProviders(<TopSpendersCard />);
    expect(screen.getByText('No telemetry in this range')).toBeInTheDocument();
    r2.unmount();
    m.useApi.mockReturnValue(qError('PromQL 403: denied'));
    renderWithProviders(<TopSpendersCard />);
    expect(screen.getByText('Telemetry unavailable')).toBeInTheDocument();
  });
});
