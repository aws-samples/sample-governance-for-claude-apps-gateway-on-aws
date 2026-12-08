// A person's activity is for the admin only: a viewer's search by person isn't sent (the API
// refuses it) and the page says so; the admin's is sent as before.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { Logs } from '@/pages/activity/Logs';
import { renderWithProviders, q } from '../utils';
const role = vi.hoisted(() => ({ admin: false }));
const calls = vi.hoisted(() => ({ api: [] as [string, Record<string, unknown> | undefined][], facets: [] as Record<string, unknown>[] }));
vi.mock('@/lib/access', async (orig) => ({ ...(await orig<typeof import('@/lib/access')>()), useIsAdmin: () => role.admin }));
vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: ({ count }: { count: number }) => ({
  getTotalSize: () => count * 26, scrollToIndex: () => {},
  getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ index: i, key: i, start: i * 26, size: 26 })),
}) }));
const line = { ts: '2026-12-01T10:00:00.000Z', evt: 'inference', status: 200, model: 'claude-haiku', path: '/v1/messages', request_id: 'req_1' };
vi.mock('@/lib/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/api')>()),
  useApi: (path: string, params?: Record<string, unknown>) => {
    calls.api.push([path, params]);
    return path === '/logs/query' ? q({ total: 1, truncated: false, events: [line] }) : q(undefined);
  },
  useLogFacets: (params: Record<string, unknown>) => { calls.facets.push(params); return q(undefined); },
  useLogHistogram: () => q(undefined),
}));
const queried = () => calls.api.filter(([p]) => p === '/logs/query').map(([, params]) => params ?? {});
afterEach(() => { calls.api.length = 0; calls.facets.length = 0; });
describe('Logs → search by person', () => {
  it('for a viewer, is not sent and the page says why', () => {
    role.admin = false;
    renderWithProviders(<Logs />, { route: '/activity/logs?user=ruby.ueda.306' });
    expect(screen.getByRole('status')).toHaveTextContent('Searching by person is for the admin only.');
    expect(queried().length).toBeGreaterThan(0);
    for (const params of queried()) expect(params.user).toBeUndefined();
    for (const params of calls.facets) expect(params.user).toBeUndefined();
  });
  it('for the admin, is sent with no notice', () => {
    role.admin = true;
    renderWithProviders(<Logs />, { route: '/activity/logs?user=ruby.ueda.306' });
    expect(screen.queryByText(/Searching by person is for the admin only/)).not.toBeInTheDocument();
    expect(queried().at(-1)?.user).toBe('ruby.ueda.306');
    expect(calls.facets.at(-1)?.user).toBe('ruby.ueda.306');
  });
  it('for a viewer with no person in the search, shows no notice', () => {
    role.admin = false;
    renderWithProviders(<Logs />, { route: '/activity/logs?status=error' });
    expect(screen.queryByText(/Searching by person is for the admin only/)).not.toBeInTheDocument();
    expect(queried().at(-1)?.status).toBe('error');
  });
});
