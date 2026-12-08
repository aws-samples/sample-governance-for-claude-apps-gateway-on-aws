import { describe, expect, test, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { Sidebar } from '@/shell/Sidebar';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { AuthCtx } from '@/lib/auth-context';
import { makeQueryClient, renderWithProviders } from '../utils';

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  useApi: vi.fn(() => ({ data: undefined, error: null, isLoading: true })),
  useUsers: vi.fn(() => ({ data: undefined, error: null, isLoading: true })),
}));
vi.mock('@/lib/models', () => ({ useModelCatalog: () => ({ models: null }) }));
vi.mock('@/lib/auth', () => ({ signOut: vi.fn() }));

describe('Sidebar', () => {
  test('five sections, Overview + 19 sub-page links, range carried, one current page', () => {
    renderWithProviders(<Sidebar collapsed={false} onToggle={() => {}} />, { route: '/spend/usage?range=7d' });
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    const sections = Array.from(nav.querySelectorAll('[data-nav-section]'));
    expect(sections.map((s) => s.textContent)).toEqual(['Activity', 'Access', 'Clients', 'Models & spend', 'Platform']);
    const links = within(nav).getAllByRole('link');
    expect(links).toHaveLength(20);
    expect(links[0]).toHaveTextContent('Overview');
    for (const l of links) expect(l.getAttribute('href')).toMatch(/\?range=7d$/);
    const current = links.filter((l) => l.getAttribute('aria-current') === 'page');
    expect(current).toHaveLength(1);
    expect(current[0].textContent ?? '').toMatch(/^Usage/);
    expect(current[0]).toHaveAttribute('href', '/spend/usage?range=7d');
  });

  test('badges only for setup steps: no finding counts', async () => {
    const api = await import('@/lib/api');
    const cfg = (await import('../../../api/test/fixtures/responses/config.json')).default;
    // The Setup badge reads groupMatch from /meta (the sidebar no longer loads /users: MBs at 5,000 people).
    vi.mocked(api.useApi).mockImplementation(((path: string) => ({ data: path === '/config' ? cfg : path === '/meta' ? { groupMatch: 'none' } : undefined, error: null, isLoading: false })) as never);
    vi.mocked(api.useUsers).mockReturnValue({ data: { users: [], groups: [], groupMatch: 'directory' }, error: null, isLoading: false } as never);
    renderWithProviders(<Sidebar collapsed={false} onToggle={() => {}} />, { route: '/' });
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByRole('link', { name: /Policies/ })).toHaveTextContent(/^Policies$/); // no finding counts
    expect(within(nav).getByRole('link', { name: /Sign-in/ })).toHaveTextContent('Sign-inSetup');
    expect(within(nav).getByRole('link', { name: /People/ })).toHaveTextContent(/^People$/); // no plain counts
  });

  test('collapsed: labels are sr-only and section labels render empty', () => {
    renderWithProviders(<Sidebar collapsed={true} onToggle={() => {}} />, { route: '/' });
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    for (const s of Array.from(nav.querySelectorAll('[data-nav-section]'))) expect(s.textContent).toBe('');
    const links = within(nav).getAllByRole('link');
    expect(links).toHaveLength(20);
    for (const l of links) expect(l.querySelector('span.sr-only')).not.toBeNull();
  });
  test('shows the caller\'s Admin Center role at the bottom', () => {
    const me = (role: 'admin' | 'viewer') => ({ email: 'x@example.com', role, strayAdmin: false, adminEmail: null, adminGroup: 'console-admins', viewerGroup: 'console-viewers' });
    for (const [role, label] of [['viewer', 'View only'], ['admin', 'Admin']] as const) {
      const { unmount } = render(
        <AuthCtx.Provider value={{ mode: 'local', me: me(role) }}><QueryClientProvider client={makeQueryClient()}><MemoryRouter><Sidebar collapsed={false} onToggle={() => {}} /></MemoryRouter></QueryClientProvider></AuthCtx.Provider>,
      );
      expect(screen.getByTitle(role === 'admin' ? 'Admin' : 'View-only Admin Center access')).toHaveTextContent(label);
      unmount();
    }
  });
});

// "Cap requests", and its badge from a count alone: the badge read a whole page of 50 requests
// (37 KB, about 1 s) on every page at 500 people.
describe('Sidebar · Cap requests', () => {
  test('is named Cap requests and its badge comes from GET /requests?count=1', async () => {
    const api = await import('@/lib/api');
    vi.mocked(api.useApi).mockImplementation(((path: string, params?: Record<string, unknown>) => ({ data: path === '/requests' && params?.count === 1 ? { pending: 7 } : undefined, error: null, isLoading: false })) as never);
    render(
      <AuthCtx.Provider value={{ mode: 'local', me: { email: 'a@example.com', role: 'admin', adminEmail: 'a@example.com', quotaRequests: true } as never }}>
        <QueryClientProvider client={makeQueryClient()}><MemoryRouter initialEntries={['/']}><Sidebar collapsed={false} onToggle={() => {}} /></MemoryRouter></QueryClientProvider>
      </AuthCtx.Provider>,
    );
    const link = screen.getByRole('link', { name: /Cap requests/ });
    expect(link).toHaveTextContent('7');
    expect(vi.mocked(api.useApi).mock.calls.some(([p, q]) => p === '/requests' && (q as Record<string, unknown> | undefined)?.count === 1)).toBe(true);
    expect(vi.mocked(api.useApi).mock.calls.some(([p, q]) => p === '/requests' && (q as Record<string, unknown> | undefined)?.status)).toBe(false);
  });
});
