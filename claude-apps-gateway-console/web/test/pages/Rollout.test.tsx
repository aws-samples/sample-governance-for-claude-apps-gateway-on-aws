// Rollout: the MDM files for one platform at a time (derived from the gateway URL), and whether devices fetch
// their settings over the range. Signed-in counts include suspended people; "not fetching" only counts enabled
// people on a policy that has a desktop block. The two policy settings link to the editor rather than editing here.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { ConfigResp, UsersResp } from '@/lib/api';
import { Rollout } from '@/pages/clients/Rollout';
import { ERROR_BOX, q, qError, renderWithProviders, useApiByPath } from '../utils';
import users from '../../../api/test/fixtures/responses/users.json';
import signin from '../../../api/test/fixtures/responses/monitoring_signin.json';
import config from '../../../api/test/fixtures/responses/config.json';
import meta from '../../../api/test/fixtures/responses/meta.json';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useUsers: vi.fn(), useSigninFunnel: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));

const me = users.users[0]; // fetching: activity.bootstraps > 0, enabled, on the base policy (index 0, has desktop)
const invited = { ...me, sub: 'sub-invited', email: 'new@example.com', neverSignedIn: true, activity: null };
const quiet = { ...me, sub: 'sub-quiet', email: 'quiet@example.com', activity: { ...me.activity, bootstraps: 0, managed: 0 } };
const suspendedQuiet = { ...quiet, sub: 'sub-susp', email: 'gone@example.com', enabled: false };
const directory = { ...users, users: [me, invited, quiet, suspendedQuiet] } as unknown as UsersResp;
const url = config.listen.public_url;

describe('Rollout', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config as unknown as ConfigResp), '/meta': q(meta) }));
    m.useUsers.mockReturnValue(q(directory));
    m.useSigninFunnel.mockReturnValue(q(signin));
  });

  test('files to push carry the gateway URL; the platform switch changes paths and the download label', () => {
    renderWithProviders(<Rollout />, { route: '/clients/rollout?range=7d' });
    const files = screen.getByText('Files to push').closest('section')!;
    const blocks = [...files.querySelectorAll('pre')];
    expect(blocks[0]).toHaveTextContent(`"forceLoginGatewayUrl": "${url}"`);
    expect(blocks[0]).toHaveTextContent('"parentSettingsBehavior": "merge"');
    expect(blocks[1]).toHaveTextContent(`"bootstrapUrl": "${url}/user/bootstrap"`);
    const platform = screen.getByRole('radiogroup', { name: 'Platform' });
    fireEvent.click(within(platform).getByRole('radio', { name: 'Windows' }));
    expect(files).toHaveTextContent('C:\\Program Files\\ClaudeCode\\managed-settings.json');
    expect(within(files).getByRole('button', { name: /Download \.reg/ })).toBeEnabled();
    fireEvent.click(within(platform).getByRole('radio', { name: 'Linux / WSL' }));
    expect(files).toHaveTextContent('/etc/claude-code/managed-settings.json');
    expect(within(files).getByRole('button', { name: /Download \.json/ })).toBeInTheDocument();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('is it working: fetching vs signed in (suspended included), not fetching only counts enabled people, denials from the funnel', () => {
    renderWithProviders(<Rollout />, { route: '/clients/rollout?range=7d' });
    const status = screen.getByText('Is it working?').closest('section')!;
    expect(status).toHaveTextContent('People fetching settings1of 3 signed in'); // me, quiet, suspended; not the invitee
    expect(status).toHaveTextContent('Signed in, not fetching1'); // quiet only; the suspended person is not counted
    expect(status).toHaveTextContent('Not fetching: quiet@example.com');
    const served = signin.steps.find((s) => s.step === 'desktop_bootstrap.serve')!.n;
    expect(status).toHaveTextContent(`Fetches denied${signin.bootstrapDenied ?? 0}of ${served}`);
    expect(within(status).getByRole('link', { name: /Apps & versions/ })).toHaveAttribute('href', '/clients/apps?show=settings&range=7d');
  });

  test('before you push: gateway URL, desktop policy count and base merge with links into the policy editor', () => {
    renderWithProviders(<Rollout />, { route: '/clients/rollout?range=7d' });
    const status = screen.getByText('Is it working?').closest('section')!;
    expect(status).toHaveTextContent(url);
    const optedIn = config.policies.filter((p) => p.effective.desktop != null).length;
    expect(status).toHaveTextContent(`${optedIn} of ${config.policies.length} ${config.policies.length === 1 ? 'policy has' : 'policies have'} a desktop: block`);
    expect(within(status).getByRole('link', { name: /Policies/ })).toHaveAttribute('href', '/access/policies?range=7d');
    const base = config.policies.find((p) => p.isCatchAll) ?? config.policies[0];
    expect(within(status).getByRole('link', { name: /Edit/ })).toHaveAttribute('href', `/access/policies/${base.index}?range=7d#runtime`);
    expect(status).toHaveTextContent('/connect');
  });

  test('without /meta the saved config supplies the URL; without any config the files show a placeholder and downloads are disabled', () => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config as unknown as ConfigResp), '/meta': qError() }));
    renderWithProviders(<Rollout />, { route: '/clients/rollout' });
    expect(document.querySelector('pre')).toHaveTextContent(url);
    cleanupAndRenderWithoutConfig();
    expect(document.querySelector('pre')).toHaveTextContent('https://<gateway public URL>');
    expect(screen.getByRole('button', { name: /Download/ })).toBeDisabled();
    expect(screen.getByText('Is it working?').closest('section')).toHaveTextContent('Configuration unavailable');
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });
});

function cleanupAndRenderWithoutConfig() {
  document.body.innerHTML = '';
  m.useApi.mockImplementation(useApiByPath({ '/config': qError(), '/meta': qError() }));
  renderWithProviders(<Rollout />, { route: '/clients/rollout' });
}
