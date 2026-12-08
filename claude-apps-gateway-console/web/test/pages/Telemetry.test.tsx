// Telemetry: three facts (collector probe, people reporting vs signed in, sessions in range), the destinations
// table with resource attributes, and what the metrics contain. Edit only appears in local edit mode.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import type { ConfigResp, UsageClientsResp, UsersResp } from '@/lib/api';
import { Telemetry } from '@/pages/clients/Telemetry';
import { ERROR_BOX, q, qError, renderWithProviders, useApiByPath } from '../utils';
import clients from '../../../api/test/fixtures/responses/usage_clients.json';
import users from '../../../api/test/fixtures/responses/users.json';
import probes from '../../../api/test/fixtures/responses/monitoring_probes.json';
import config from '../../../api/test/fixtures/responses/config.json';
import meta from '../../../api/test/fixtures/responses/meta.json';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useProbes: vi.fn(), useUsageClients: vi.fn(), useUsers: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));
const d = vi.hoisted(() => ({ useDrafts: vi.fn() }));
vi.mock('@/lib/drafts', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/drafts')>()), ...d }));

const me = users.users[0];
const invited = { ...me, sub: 'sub-invited', email: 'new@example.com', neverSignedIn: true, activity: null };
const suspended = { ...me, sub: 'sub-susp', email: 'gone@example.com', enabled: false };
const directory = { ...users, users: [me, invited, suspended] } as unknown as UsersResp;
const sessions = clients.users.reduce((a, u) => a + u.clients.reduce((b, c) => b + c.sessions, 0), 0);
const withAttrs = { ...config, telemetry: { ...config.telemetry, resource_attributes: { 'deployment.environment': 'prod', team: 'platform' } } } as unknown as ConfigResp;

describe('Telemetry', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config as unknown as ConfigResp), '/meta': q(meta) }));
    m.useProbes.mockReturnValue(q(probes));
    m.useUsageClients.mockReturnValue(q(clients as unknown as UsageClientsResp));
    m.useUsers.mockReturnValue(q(directory));
    d.useDrafts.mockReturnValue(q({ drafts: [] }));
  });

  test('facts: collector from the adot probe, reporting vs signed in (suspended counted, invitee not), sessions summed', () => {
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry?range=7d' });
    const adot = probes.find((p) => p.id === 'adot')!;
    const collector = screen.getByText('Collector').closest('section')!;
    expect(collector).toHaveTextContent('running');
    expect(collector).toHaveTextContent(adot.detail);
    const reporting = screen.getByText(/People reporting/).closest('section')!;
    expect(reporting).toHaveTextContent(`${clients.users.length}of 2 signed in`);
    expect(reporting).toHaveTextContent(`${2 - clients.users.length} signed in without metrics`);
    expect(screen.getByText(/Metrics in range/).closest('section')).toHaveTextContent(`${sessions}sessions`);
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('destinations: one row per forward_to target with signal chips and plain words; no attributes → one sentence', () => {
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry' });
    const dest = screen.getByText('Destinations').closest('section')!;
    const rows = within(dest).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(config.telemetry.forward_to.length);
    expect(rows[0]).toHaveTextContent(config.telemetry.forward_to[0].url);
    expect(rows[0]).toHaveTextContent('Collector in the gateway task → CloudWatch metrics');
    expect(dest).toHaveTextContent('No extra resource attributes are added');
    expect(within(dest).queryByText('Resource attributes on every metric')).toBeNull();
    const what = screen.getByText("What's in it").closest('section')!;
    expect(what).toHaveTextContent('claude_code.token.usage');
    expect(what).toHaveTextContent('not relayed (they would carry commands, file paths and tool inputs)');
    expect(what).toHaveTextContent('never in telemetry');
  });

  test('resource attributes render as chips when configured', () => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(withAttrs), '/meta': q(meta) }));
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry' });
    const dest = screen.getByText('Destinations').closest('section')!;
    expect(within(dest).getByText('Resource attributes on every metric')).toBeInTheDocument();
    expect(dest).toHaveTextContent('deployment.environment = prod');
    expect(dest).toHaveTextContent('team = platform');
    expect(dest).toHaveTextContent('Each metric also keeps');
  });

  test('no destinations: empty state and the "nothing collected" note', () => {
    const none = { ...config, telemetry: { forward_to: [] } } as unknown as ConfigResp;
    m.useApi.mockImplementation(useApiByPath({ '/config': q(none), '/meta': q(meta) }));
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry' });
    expect(screen.getByText('No destinations')).toBeInTheDocument();
    expect(screen.getByText("What's in it").closest('section')).toHaveTextContent('No destination receives metrics, so none of the above is collected.');
  });

  test('telemetry unavailable: facts show a dash, no ErrorBox', () => {
    m.useUsageClients.mockReturnValue(qError<UsageClientsResp>());
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry' });
    expect(screen.getByText(/People reporting/).closest('section')).toHaveTextContent('—telemetry unavailable');
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('edit: hidden when the console is read-only; Edit / Continue draft in local edit mode', () => {
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry' });
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
    document.body.innerHTML = '';
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config as unknown as ConfigResp), '/meta': q({ ...meta, editMode: 'local' }) }));
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry' });
    expect(screen.getByRole('button', { name: /Edit/ })).toBeEnabled();
    document.body.innerHTML = '';
    d.useDrafts.mockReturnValue(q({ drafts: [{ id: 'd1', kind: 'telemetry', title: 'Telemetry changes' }] }));
    renderWithProviders(<Telemetry />, { route: '/clients/telemetry?range=7d' });
    expect(screen.getByRole('link', { name: /Continue draft/ })).toHaveAttribute('href', '/clients/telemetry/drafts/d1?range=7d');
  });
});
