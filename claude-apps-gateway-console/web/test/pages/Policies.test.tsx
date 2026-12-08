import { beforeEach, describe, expect, test, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import type { ConfigResp, UsersResp } from '@/lib/api';
import { Policies } from '@/pages/access/Policies';
import { ERROR_BOX, q, qError, renderWithProviders, useApiByPath, type MockQuery } from '../utils';
import config from '../../../api/test/fixtures/responses/config.json';
import users from '../../../api/test/fixtures/responses/users.json';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useUsers: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));

const cfg = config as unknown as ConfigResp;
const base = cfg.policies.find((p) => p.isCatchAll)!;
/** EXAMPLE group policy placed above the base, as the gateway expects. */
const withGroup = (): ConfigResp => ({
  ...cfg,
  policies: [
    { index: 0, match: { groups: ['eng-contractors'] }, isCatchAll: false, cli: { availableModels: ['claude-haiku-4-5'] }, desktop: { banner: { enabled: true, text: 'x' } }, effective: base.effective },
    { ...base, index: 1 },
  ],
});
const byPath = (configQuery: MockQuery<unknown>) => useApiByPath({ '/config': configQuery });
const render = () => renderWithProviders(<Policies />, { route: '/access/policies' });

describe('Policies list', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(byPath(q(cfg)));
    m.useUsers.mockReturnValue(q(users as unknown as UsersResp));
  });

  test('setup callout, one table, base pinned last, no finding counts', () => {
    render();
    expect(screen.getByText(/Group policies can.t match anyone yet/)).toBeInTheDocument();
    expect(screen.queryByText('Base · everyone gets')).toBeNull();
    expect(screen.getByText('No group policies yet.')).toBeInTheDocument();
    const rows = screen.getAllByRole('row');
    expect(within(rows[rows.length - 1]).getByText('Everyone (base)')).toBeInTheDocument();
    expect(within(rows[rows.length - 1]).getByText('last')).toBeInTheDocument();
    expect(screen.queryByText(/finding/)).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Status' })).toBeNull();
    expect(screen.queryByText(/users with no matching policy are denied/)).toBeNull();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('group policy: listed before the base, changes summarised, count explains the missing claim', () => {
    m.useApi.mockImplementation(byPath(q(withGroup())));
    render();
    const rows = screen.getAllByRole('row');
    expect(within(rows[1]).getByText('groups: eng-contractors')).toBeInTheDocument();
    expect(within(rows[1]).getByText('models · Desktop banner')).toBeInTheDocument();
    expect(within(rows[1]).getByText(/no one carries the groups claim/)).toBeInTheDocument();
    expect(within(rows[rows.length - 1]).getByText('Everyone (base)')).toBeInTheDocument();
    expect(screen.queryByText(/The base isn.t last/)).toBeNull();
  });

  test('base listed before a group policy → blocking warning', () => {
    const c = withGroup();
    c.policies = [{ ...c.policies[1], index: 0 }, { ...c.policies[0], index: 1 }];
    m.useApi.mockImplementation(byPath(q(c)));
    render();
    expect(screen.getByRole('alert')).toHaveTextContent(/can never be selected/);
  });

  test('config error → "Configuration unavailable", no ErrorBox', () => {
    m.useApi.mockImplementation(byPath(qError('s3')));
    render();
    expect(screen.getByText('Configuration unavailable')).toBeInTheDocument();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });
});
