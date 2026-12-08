import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { InviteSheet } from '@/components/people/Onboarding';
import { renderWithProviders } from '../utils';

const sent: Array<Record<string, unknown>> = [];
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
function mock(groups: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/onboarding')) {
      return json({ writable: true, maxInvites: 25, allowedEmailDomains: ['example.com'], groups, consoleGroups: ['console-admins', 'console-viewers'], groupMatch: 'none', pool: null, gateway: { publicUrl: 'https://gw.example.com', bootstrapUrl: 'https://gw.example.com/user/bootstrap' }, basePolicyServesDesktop: true });
    }
    const body = JSON.parse(String(init?.body)); sent.push(body);
    return json({ dryRun: body.dryRun, groups: [], consoleAccess: body.consoleAccess, groupMatch: 'none', rows: [{ email: 'n@example.com', outcome: 'ready', message: 'Will be invited, with view-only Admin Center access.', policy: null }] });
  }));
}
afterEach(() => { vi.unstubAllGlobals(); sent.length = 0; });

describe('InviteSheet', () => {
  it('says there are no policy groups when the pool only has the Admin Center groups', async () => {
    mock(['console-admins', 'console-viewers']);
    renderWithProviders(<InviteSheet open onClose={() => {}} />);
    expect(await screen.findByText(/no policy groups yet/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /console-/ })).toBeNull();
  });
  it('sends the chosen Admin Center access with the check', async () => {
    mock(['console-admins', 'console-viewers', 'eng']);
    renderWithProviders(<InviteSheet open onClose={() => {}} />);
    expect(await screen.findByRole('radio', { name: /No access/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'eng' })).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), 'n@example.com');
    await userEvent.click(screen.getByRole('radio', { name: /View only/ }));
    // Check is the filled button (the next step) until it has run; then Send is.
    await userEvent.click(screen.getByRole('button', { name: 'Check 1 address' }));
    await waitFor(() => expect(sent[0]).toMatchObject({ emails: ['n@example.com'], consoleAccess: 'viewer', dryRun: true }));
    expect(await screen.findByText(/with view-only Admin Center access/)).toBeInTheDocument();
  });
});
