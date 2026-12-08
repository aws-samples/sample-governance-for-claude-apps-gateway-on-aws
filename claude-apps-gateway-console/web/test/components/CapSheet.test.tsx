import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CapSheet } from '@/components/people/CapSheet';
import { parseUsd, usd, monthlyReset } from '@/lib/caps';
import { renderWithProviders } from '../utils';

const sent: Array<{ url: string; method: string; body: any }> = [];
function mockFetch(results?: Array<{ sub: string; ok: boolean; capUsd: number | null; message: string }>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url: String(url), method: init?.method ?? 'GET', body });
    return new Response(JSON.stringify({ capUsd: body?.monthlyUsd ?? null, results: results ?? body.users.map((sub: string) => ({ sub, ok: true, capUsd: body.monthlyUsd, message: 'Cap set.' })) }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
}
afterEach(() => { vi.unstubAllGlobals(); sent.length = 0; });
const people = [
  { sub: 'sub-aaaa', email: 'a@example.com', monthToDate: 109.26, cap: null },
  { sub: 'sub-bbbb', email: 'b@example.com', monthToDate: 2, cap: null },
];

describe('caps helpers', () => {
  it('parses dollar amounts and formats them', () => {
    expect(parseUsd('10')).toBe(10); expect(parseUsd('$12.50')).toBe(12.5); expect(parseUsd('')).toBeNull(); expect(parseUsd('ten')).toBeNaN(); expect(parseUsd('1.234')).toBeNaN();
    expect(usd(10)).toBe('$10'); expect(usd(12.5)).toBe('$12.50'); expect(usd(null)).toBe('No cap');
    expect(monthlyReset(new Date('2026-10-05T18:00:00Z')).toISOString()).toBe('2026-11-01T00:00:00.000Z');
  });
});

describe('CapSheet', () => {
  it('prefills the default, warns who is already over, and sets the cap for everyone selected', async () => {
    mockFetch();
    const done = vi.fn();
    renderWithProviders(<CapSheet open onClose={() => {}} people={people} defaultUsd={10} onDone={done} />);
    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('10');
    expect(screen.getByText(/1 of these people have already spent \$10 or more/)).toBeInTheDocument();
    expect(screen.getByText(/a@example\.com \(\$109\.26\)/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Set $10 cap for 2' }));
    await waitFor(() => expect(sent[0]).toMatchObject({ url: '/api/quotas/users', method: 'PUT', body: { users: ['sub-aaaa', 'sub-bbbb'], monthlyUsd: 10 } }));
    expect(await screen.findByText(/2 of 2 updated/)).toBeInTheDocument();
    expect(done).toHaveBeenCalled();
  });
  it('blocks invalid amounts and can remove the cap', async () => {
    mockFetch();
    renderWithProviders(<CapSheet open onClose={() => {}} people={[{ ...people[1], cap: 5, source: 'user' }]} defaultUsd={10} />);
    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('5'); // a single person starts at their current cap
    await userEvent.clear(input); await userEvent.type(input, 'abc');
    expect(screen.getByText(/Enter an amount such as 10/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Set/ })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Remove cap' }));
    await waitFor(() => expect(sent[0].body).toEqual({ users: ['sub-bbbb'], monthlyUsd: null }));
  });
  it('lists failures per person', async () => {
    mockFetch([{ sub: 'sub-aaaa', ok: true, capUsd: 10, message: 'Cap set.' }, { sub: 'sub-bbbb', ok: false, capUsd: null, message: 'Gateway unreachable' }]);
    renderWithProviders(<CapSheet open onClose={() => {}} people={people} defaultUsd={10} />);
    await userEvent.click(screen.getByRole('button', { name: /^Set/ }));
    expect(await screen.findByText(/1 of 2 updated; 1 failed/)).toBeInTheDocument();
    expect(screen.getByText(/Gateway unreachable/)).toBeInTheDocument();
  });
});
