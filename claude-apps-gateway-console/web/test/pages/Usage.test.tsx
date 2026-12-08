import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { UsageByUserResp, UsageTimelineResp, UsersResp } from '@/lib/api';
import { Usage } from '@/pages/spend/Usage';
import { ERROR_BOX, q, qError, renderWithProviders, useApiByPath } from '../utils';
import byUser from '../../../api/test/fixtures/responses/usage_by-user.json';
import timeline from '../../../api/test/fixtures/responses/usage_timeline.json';
import traffic from '../../../api/test/fixtures/responses/monitoring_traffic.json';
import users from '../../../api/test/fixtures/responses/users.json';
import { fmtCompact, fmtInt, fmtUsd } from '@/lib/format';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useUsageByUser: vi.fn(), useUsageTimeline: vi.fn(), useUsers: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));

describe('Usage', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/monitoring/traffic': q(traffic) }));
    m.useUsageByUser.mockReturnValue(q(byUser as unknown as UsageByUserResp));
    m.useUsageTimeline.mockReturnValue(q(timeline as unknown as UsageTimelineResp));
    m.useUsers.mockReturnValue(q(users as unknown as UsersResp));
  });

  test('KPI strip from the recorded 7d telemetry', () => {
    renderWithProviders(<Usage />, { route: '/spend/usage?range=7d' });
    // From the recorded fixtures: KPI strip + model-mix donut centre both show the compact token total.
    expect(screen.getAllByText(fmtCompact(byUser.totals.tokens)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(fmtUsd(byUser.totals.cost)).length).toBeGreaterThanOrEqual(1);
    // sessions and tokens by type come from the API's totals over everyone, not from summing the list
    expect(screen.getAllByText(fmtInt(byUser.totals.sessions)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(fmtCompact(byUser.totals.byType.cacheRead)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(fmtInt(traffic.byModel.reduce((a, x) => a + x.n, 0))).length).toBeGreaterThanOrEqual(1); // Σ traffic byModel[].n
    expect(screen.getByText('Top people')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /in People, ranked by estimated spend/ })).toHaveAttribute('href', '/access/people?sort=-USD&range=7d');
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('Rank by and Show live in the URL; the list re-ranks and the People link sorts the same way', () => {
    const people = Array.from({ length: 12 }, (_, i) => ({ email: `p${i}@example.test`, sub: `sub-${i}`, cost: 12 - i, tokens: { total: (i + 1) * 1000 }, byModel: {}, sessions: i % 3 }));
    m.useUsageByUser.mockReturnValue(q<UsageByUserResp>({ users: people, totals: { cost: 78, tokens: 78000, sessions: 11, people: 12, byType: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } }, source: '', note: '' }));
    m.useUsers.mockReturnValue(q({ ...(users as unknown as UsersResp), users: [], orphans: [] }));
    renderWithProviders(<Usage />, { route: '/spend/usage?range=7d&rank=tokens&top=10' });
    const list = screen.getByRole('list', { name: 'Top 10 by tokens' });
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('p11@example.test');
    expect(screen.getByText(/Top 10 of 12 people with tokens/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /in People, ranked by tokens/ })).toHaveAttribute('href', '/access/people?sort=-Tokens&range=7d');
    // everyone in the telemetry list is outside the (empty) directory here
    expect(within(list).getAllByText('Not in directory')).toHaveLength(10);
    fireEvent.click(within(screen.getAllByRole('radiogroup', { name: 'Rank by' })[0]).getByRole('radio', { name: 'Est. spend' }));
    expect(within(screen.getByRole('list', { name: 'Top 10 by estimated spend' })).getAllByRole('listitem')[0]).toHaveTextContent('p0@example.test');
  });

  test('requests per person need the directory list: unreadable → the option is off and says why', () => {
    m.useUsers.mockReturnValue(qError('Cognito down'));
    renderWithProviders(<Usage />, { route: '/spend/usage?range=7d' });
    const r = within(screen.getAllByRole('radiogroup', { name: 'Rank by' })[0]).getByRole('radio', { name: 'Requests' });
    expect(r).toBeDisabled();
    expect(r).toHaveAttribute('title', expect.stringMatching(/couldn't be read/));
  });

  test('telemetry that answered with an error → "—" and "unavailable", never 0 tokens or $0', () => {
    m.useUsageByUser.mockReturnValue(q({ ...(byUser as unknown as UsageByUserResp), users: [], totals: { cost: 0, tokens: 0, sessions: 0, people: 0, byType: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } }, error: 'PromQL timed out' } as unknown as UsageByUserResp));
    m.useUsageTimeline.mockReturnValue(q({ step: '1h', cost: [], tokens: [], series: [], error: 'PromQL timed out' } as unknown as UsageTimelineResp));
    renderWithProviders(<Usage />, { route: '/spend/usage?range=7d' });
    expect(screen.queryByText('$0')).toBeNull();
    expect(screen.queryByText('No tokens in this range')).toBeNull();
    expect(screen.getByText('Model mix unavailable')).toBeInTheDocument();
    expect(screen.getByText('Token telemetry unavailable')).toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3);
  });
  test('empty telemetry → Empty states, no ErrorBox', () => {
    m.useUsageByUser.mockReturnValue(q<UsageByUserResp>({ users: [], totals: { cost: 0, tokens: 0, sessions: 0, people: 0, byType: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } }, source: '', note: '' }));
    m.useUsageTimeline.mockReturnValue(q<UsageTimelineResp>({ step: 86400, cost: [], tokens: [], series: [] }));
    renderWithProviders(<Usage />, { route: '/spend/usage?range=7d' });
    expect(screen.getByText('No telemetry in this range')).toBeInTheDocument();
    expect(screen.getByText('No tokens in this range')).toBeInTheDocument();
    expect(screen.getByText('$0.00')).toBeInTheDocument();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });
});
