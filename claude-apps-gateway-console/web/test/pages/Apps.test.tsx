// Apps & versions: one card per app, versions in use (newest per person; earlier versions as "was …"), and a People
// table with one row of filters. Nobody is "outdated" for having upgraded during the range.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { ConfigResp, UsageClientsResp, UsersResp } from '@/lib/api';
import { Apps } from '@/pages/clients/Apps';
import { ERROR_BOX, q, renderWithProviders, useApiByPath } from '../utils';
import clients from '../../../api/test/fixtures/responses/usage_clients.json';
import users from '../../../api/test/fixtures/responses/users.json';
import signin from '../../../api/test/fixtures/responses/monitoring_signin.json';
import config from '../../../api/test/fixtures/responses/config.json';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useUsageClients: vi.fn(), useUsers: vi.fn(), useSigninFunnel: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));

const me = users.users[0];
const invited = { ...me, sub: 'sub-invited', username: 'invited', email: 'new@example.com', neverSignedIn: true, activity: null, status: 'FORCE_CHANGE_PASSWORD' };
const suspended = { ...me, sub: 'sub-susp', username: 'susp', email: 'gone@example.com', enabled: false, activity: { ...me.activity, bootstraps: 43, lastSeen: '2026-10-05T22:37:10Z' } };
const olderOnly = { ...me, sub: 'sub-old', username: 'old', email: 'old@example.com' };
const directory = { ...users, users: [me, invited, suspended, olderOnly] } as unknown as UsersResp;
const telemetry = { ...clients, users: [
  ...clients.users, // me: 2.16120.0 now, 2.9939.4 earlier
  { sub: 'sub-susp', email: 'gone@example.com', clients: [{ ...clients.users[0].clients[0], sessions: 5, lastSeen: '2026-10-06T14:27:12Z' }], newestVersions: clients.newestVersions },
  { sub: 'sub-old', email: 'old@example.com', clients: [{ ...clients.users[0].clients[1] }], newestVersions: clients.newestVersions },
] } as unknown as UsageClientsResp;

describe('Apps & versions', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config as unknown as ConfigResp) }));
    m.useUsageClients.mockReturnValue(q(telemetry));
    m.useUsers.mockReturnValue(q(directory));
    m.useSigninFunnel.mockReturnValue(q(signin));
  });

  test('cards: Desktop people on versions now, settings fetches; Who is connected adds up to the directory', () => {
    renderWithProviders(<Apps />, { route: '/clients/apps?range=7d' });
    const desktop = screen.getByText('Claude Desktop').closest('section')!;
    expect(desktop).toHaveTextContent('3people · on 2 versions now');
    expect(desktop).toHaveTextContent('2.16120.0 · 2 people (newest seen)');
    expect(desktop).toHaveTextContent(`${signin.steps.find((s) => s.step === 'desktop_bootstrap.serve')!.n}settings fetches`);
    expect(desktop).toHaveTextContent('0fetches denied');
    const who = screen.getByText("Who's connected").closest('section')!;
    expect(who).toHaveTextContent('Report app versions (telemetry)3');
    expect(who).toHaveTextContent('Invited, never signed in1');
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('versions in use: newest per person, earlier versions counted separately, embedded Claude Code as its own row', () => {
    renderWithProviders(<Apps />, { route: '/clients/apps?range=7d' });
    const table = screen.getByText('Versions in use').closest('section')!;
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Cowork2.16120.02'); // me + suspended
    expect(rows[0]).toHaveTextContent('newest seen');
    expect(rows[1]).toHaveTextContent('Cowork2.9939.41'); // old@: still on it
    expect(rows[1]).toHaveTextContent('1'); // me ran it earlier
    expect(rows[2]).toHaveTextContent('Claude Code (in Cowork)2.1.284');
    expect(screen.queryByText(/amber/)).toBeNull();
  });

  test('people filters: Needs upgrade is only who is still behind; Suspended and Never signed in from the directory', () => {
    renderWithProviders(<Apps />, { route: '/clients/apps?range=7d' });
    const pills = screen.getByRole('radiogroup', { name: 'Show people' });
    expect(within(pills).getByRole('radio', { name: /^All/ })).toHaveTextContent('All4');
    expect(within(pills).getByRole('radio', { name: /Needs upgrade/ })).toHaveTextContent('Needs upgrade1');
    expect(within(pills).getByRole('radio', { name: /Never signed in/ })).toHaveTextContent('Never signed in1');
    expect(within(pills).getByRole('radio', { name: /Suspended/ })).toHaveTextContent('Suspended1');
    // The person who upgraded shows "was …", not "older".
    const people = screen.getByText('People').closest('section')!;
    expect(within(people).getByText('was 2.9939.4')).toBeInTheDocument();
    expect(within(people).getAllByText('older')).toHaveLength(1);
    fireEvent.click(within(pills).getByRole('radio', { name: /Needs upgrade/ }));
    expect(within(people).getAllByRole('row')).toHaveLength(2); // header + old@
    expect(within(people).getByText('old@example.com')).toBeInTheDocument();
  });

  test('clicking a version narrows the people table; the chip clears it', () => {
    renderWithProviders(<Apps />, { route: '/clients/apps?range=7d' });
    const table = screen.getByText('Versions in use').closest('section')!;
    fireEvent.click(within(table).getAllByRole('row')[2]); // Cowork 2.9939.4
    const people = screen.getByText('People').closest('section')!;
    expect(within(people).getAllByRole('row')).toHaveLength(2); // header + old@
    expect(within(people).getByText('old@example.com')).toBeInTheDocument();
    fireEvent.click(within(people).getByRole('button', { name: /Clear version filter/ }));
    expect(within(people).getAllByRole('row').length).toBeGreaterThan(2);
  });

  test('no telemetry: cards and tables say so, people still listed from the directory', () => {
    m.useUsageClients.mockReturnValue(q<UsageClientsResp>({ users: [], newestVersions: {} }));
    renderWithProviders(<Apps />, { route: '/clients/apps?range=7d' });
    expect(screen.getByText('No app telemetry in this range')).toBeInTheDocument();
    const people = screen.getByText('People').closest('section')!;
    expect(within(people).getAllByRole('row')).toHaveLength(5);
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });
});
