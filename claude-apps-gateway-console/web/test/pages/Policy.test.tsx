import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import type { ConfigResp, PolicyHistoryResp, PolicyStatusResp, UsersResp } from '@/lib/api';
import { Policy } from '@/pages/access/Policy';
import { ERROR_BOX, q, qError, renderWithProviders, useApiByPath, type MockQuery } from '../utils';
import config from '../../../api/test/fixtures/responses/config.json';
import codePreview from '../../../api/test/fixtures/responses/policies_i_claude-code-preview.json';
import desktopPreview from '../../../api/test/fixtures/responses/policies_i_desktop-preview.json';
import users from '../../../api/test/fixtures/responses/users.json';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useUsers: vi.fn(), usePolicyStatus: vi.fn(), usePolicyHistory: vi.fn(), usePreviewDiff: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));

const status: PolicyStatusResp = {
  policyIndex: 0, groupMatch: 'none', membershipKnown: true,
  people: [{ sub: 's-1', email: 'person@example.com', enabled: true, status: 'CONFIRMED', desktop: { fetches: 430, lastFetch: '2026-10-04T23:03:12.075Z' }, code: { fetches: 0, lastFetch: null }, denied: 0, versions: [{ service: 'cowork', version: '2.9939.4', behindNewestSeen: false }] }],
  totals: { people: 1, desktopFetched: 1, desktopFetches: 430, codeFetched: 0, codeFetches: 0, behind: 0, denied: 0 },
  deliveryAvailable: true, versionsAvailable: true, newestVersions: { cowork: '2.9939.4' }, note: 'A fetch means the client downloaded this policy.',
};
const history: PolicyHistoryResp = {
  policyIndex: 0, source: 's3://bucket/gateway.yaml', note: 'Matched across versions by match rule.',
  entries: [
    { versionId: 'v2', uploadedAt: '2026-10-01T16:06:34Z', hash12: 'ddde4f4d44c4', imageTag: '2.1.274-ddde4f4d44c4', running: true, deployedAt: null, present: true, changed: true, added: 1, removed: 0, lines: [{ t: ' ', l: 'cli:' }, { t: '+', l: '  - claude-fable-5' }], yaml: 'cli: {}' },
    { versionId: 'v1', uploadedAt: '2026-10-01T15:56:26Z', hash12: '1df25245efa3', imageTag: null, running: false, deployedAt: null, present: true, changed: true, added: 1, removed: 0, lines: [{ t: '+', l: 'cli:' }], yaml: 'cli: {}' },
  ],
};

const byPath = (configQuery: MockQuery<unknown>) => useApiByPath({
  '/config': configQuery,
  '/meta': q({ gatewayVersion: '2.1.274' }),
  '/policies/0/claude-code-preview': q(codePreview),
  '/policies/0/desktop-preview': q(desktopPreview),
});
const renderAt = (route: string) => renderWithProviders(<Routes><Route path="/access/policies/:i" element={<Policy />} /></Routes>, { route });

describe('Policy detail', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(byPath(q(config as unknown as ConfigResp)));
    m.useUsers.mockReturnValue(q(users as unknown as UsersResp));
    m.usePolicyStatus.mockReturnValue(q(status));
    m.usePolicyHistory.mockReturnValue(q(history));
    m.usePreviewDiff.mockReturnValue(q({ available: false, reason: 'is_base', lines: [] }));
  });

  test('opens on Overview: what it sets by section and delivery, no findings; four tabs', () => {
    renderAt('/access/policies/0');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Everyone (base)');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Settings', 'Status1', 'What clients receive', 'History']);
    expect(screen.getByText('What this policy sets')).toBeInTheDocument();
    expect(screen.queryByText('Findings')).toBeNull(); // recommendations are publish-time validation warnings now
    expect(screen.queryByText(/dangerously-skip-permissions/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'People' })).toBeNull(); // one tab bar: no Access section tabs
    expect(screen.getByText('430')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Policy sections' })).toBeInTheDocument();
    expect(screen.getByText('Same for every policy')).toBeInTheDocument();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('a section opens on Configured; All adds "Not configured" rows and locks settings that need a newer gateway', () => {
    renderAt('/access/policies/0#connectors');
    expect(screen.getByRole('heading', { level: 2, name: 'Connectors' })).toBeInTheDocument();
    expect(screen.getByText('User-added local MCP servers')).toBeInTheDocument();
    expect(screen.queryByText('Not configured')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'All' }));
    expect(screen.getAllByText('Not configured').length).toBeGreaterThan(0);

    // Tools has nothing configured, so it opens on All; no finding marks on the rows.
    renderAt('/access/policies/0#tools');
    expect(screen.getAllByText(/Needs gateway 2\.1\.281\+ · running 2\.1\.274/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/finding/)).toBeNull();
  });

  test('ⓘ explains a setting and links to the reference; search spans sections', () => {
    renderAt('/access/policies/0#connectors');
    fireEvent.click(screen.getByRole('button', { name: 'About User-added local MCP servers' }));
    const pop = screen.getByRole('dialog', { name: 'About User-added local MCP servers' });
    expect(within(pop).getByText('desktop.isLocalDevMcpEnabled')).toBeInTheDocument();
    expect(within(pop).getByRole('link', { name: /Learn more · Desktop configuration reference/ })).toHaveAttribute('href', 'https://claude.com/docs/third-party/claude-desktop/configuration');

    fireEvent.change(screen.getByRole('textbox', { name: 'Search settings' }), { target: { value: 'bypass' } });
    expect(screen.getByText(/settings? match “bypass”/)).toBeInTheDocument();
    expect(screen.getByText('Bypass mode (Claude Code)')).toBeInTheDocument();
  });

  test('Status, What clients receive and History tabs', () => {
    renderAt('/access/policies/0#status');
    expect(screen.getByText('person@example.com')).toBeInTheDocument();
    expect(screen.getByText('1 of 1')).toBeInTheDocument();

    renderAt('/access/policies/0#clients');
    expect(screen.getByText("Diff vs base isn't available on the base itself.")).toBeInTheDocument();
    expect(screen.getByText(/Desktop bootstrap/)).toBeInTheDocument();

    renderAt('/access/policies/0#history');
    expect(screen.getByRole('listbox', { name: 'Versions' })).toBeInTheDocument();
    expect(screen.getAllByText('ddde4f4d44c4').length).toBeGreaterThan(0);
  });

  test('config error → "Configuration unavailable", no ErrorBox', () => {
    m.useApi.mockImplementation(byPath(qError('s3')));
    renderAt('/access/policies/0');
    expect(screen.getByText('Configuration unavailable')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Policy #0');
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('missing policy → Empty with the configured count', () => {
    renderAt('/access/policies/7');
    expect(screen.getByText('Policy #7 does not exist')).toBeInTheDocument();
    expect(screen.getByText('1 policy is configured.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All policies →' })).toBeInTheDocument();
  });
});
