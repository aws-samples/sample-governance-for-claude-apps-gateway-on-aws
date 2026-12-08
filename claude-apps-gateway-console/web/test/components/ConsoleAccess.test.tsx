import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AuthCtx } from '@/lib/auth-context';
import { ConsoleAccess } from '@/components/people/ConsoleAccess';
import type { Me } from '@/lib/access';
import type { UserRow } from '@/lib/api';
import { makeQueryClient } from '../utils';

const me = (role: Me['role']): Me => ({ email: 'admin@example.com', role, strayAdmin: false, adminEmail: 'admin@example.com', adminGroup: 'console-admins', viewerGroup: 'console-viewers' });
const user = (over: Partial<UserRow> = {}): UserRow => ({
  username: 'u-1', sub: 's-1', email: 'p@example.com', emailVerified: true, status: 'CONFIRMED', enabled: true, created: null, groups: [], console: null,
  policyIndex: 0, activity: null, usage: null, spend: null, neverSignedIn: false, ...over,
});
const calls: Array<{ url: string; method: string; body: unknown }> = [];
function mockFetch(writable: boolean) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const body = String(url).includes('/onboarding') ? { writable, consoleGroups: ['console-admins', 'console-viewers'] } : { username: 'u-1', access: 'viewer' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
}
const wrap = (role: Me['role']) => ({ children }: { children: ReactNode }) => (
  <AuthCtx.Provider value={{ mode: 'local', me: me(role) }}><QueryClientProvider client={makeQueryClient()}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider></AuthCtx.Provider>
);
afterEach(() => { vi.unstubAllGlobals(); calls.length = 0; });

describe('ConsoleAccess', () => {
  it('lets the admin grant view access', async () => {
    mockFetch(true);
    render(<ConsoleAccess user={user()} />, { wrapper: wrap('admin') });
    const view = await screen.findByRole('radio', { name: 'View only' });
    expect(screen.getByRole('radio', { name: 'No access' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(view);
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toMatchObject({ url: '/api/people/u-1/console-access', body: { access: 'viewer' } }));
  });
  it('shows viewers the access without controls', async () => {
    mockFetch(false);
    render(<ConsoleAccess user={user({ console: 'viewer', groups: ['console-viewers'] })} />, { wrapper: wrap('viewer') });
    expect(await screen.findByText('View only')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
  });
  it('never offers to change the admin', async () => {
    mockFetch(true);
    render(<ConsoleAccess user={user({ console: 'admin', groups: ['console-admins'] })} />, { wrapper: wrap('admin') });
    expect(screen.getByText('Set when the Admin Center is deployed')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
