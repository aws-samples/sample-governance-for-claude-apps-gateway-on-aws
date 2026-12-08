import { beforeEach, describe, expect, test, vi } from 'vitest';
import { screen } from '@testing-library/react';
import type { HealthSummary, OverviewResp, RpmResp } from '@/lib/api';
import { Overview } from '@/pages/Overview';
import { ERROR_BOX, q, qError, renderWithProviders, setReducedMotion } from '../utils';
import overviewFixture from '../../../api/test/fixtures/responses/overview.json';
import rpmFixture from '../../../api/test/fixtures/responses/monitoring_rpm.json';
import { fmtInt } from '@/lib/format';

const m = vi.hoisted(() => ({ useOverview: vi.fn(), useRpm: vi.fn(), useHealthSummary: vi.fn(), useApi: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));

const overview = overviewFixture as unknown as OverviewResp;
const rpm = rpmFixture as unknown as RpmResp;
const healthy: HealthSummary = { healthy: true, label: 'Healthy', reasons: [] };

describe('Overview', () => {
  beforeEach(() => {
    setReducedMotion(true); // CountUp renders the final value immediately
    m.useOverview.mockReturnValue(q(overview));
    m.useRpm.mockReturnValue(q(rpm));
    m.useHealthSummary.mockReturnValue(q(healthy));
    m.useApi.mockReturnValue(q(undefined));
  });

  test('renders the status strip from the recorded 7d overview', async () => {
    renderWithProviders(<Overview />, { route: '/?range=7d' });
    expect(await screen.findByText(fmtInt(overviewFixture.requests.total))).toBeInTheDocument();
    expect(screen.getByText(`${fmtInt(overviewFixture.requests.errors)} errors`)).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText('Matches saved')).toBeInTheDocument();
    expect(screen.getByText('Model requests')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Overview');
    expect(m.useOverview).toHaveBeenCalled();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('Recent activity uses the API\'s filtered list, and a failed query says unavailable, not "nothing"', async () => {
    const busy = overview.recent.map((e) => ({ ...e, evt: 'inference' }));
    const denied = { ...overview.recent[0], evt: 'auth.denied', reason: 'missing_token' };
    m.useOverview.mockReturnValue(q({ ...overview, deployments: [], recent: busy, activity: [denied] } as OverviewResp));
    const { unmount } = renderWithProviders(<Overview />, { route: '/?range=7d' });
    expect(screen.queryByText('Nothing in the last 3 hours')).toBeNull();
    unmount();
    m.useOverview.mockReturnValue(q({ ...overview, deployments: [], recent: busy, activity: null } as OverviewResp));
    renderWithProviders(<Overview />, { route: '/?range=7d' });
    expect(await screen.findByText('Recent activity unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Nothing in the last 3 hours')).toBeNull();
  });
  test('error → "Overview unavailable", no red ErrorBox', () => {
    m.useOverview.mockReturnValue(qError<OverviewResp>('x'));
    renderWithProviders(<Overview />, { route: '/?range=7d' });
    expect(screen.getByText('Overview unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Matches saved')).toBeNull();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
    // Section cards still render so every section stays reachable, with no findings line.
    expect(screen.getAllByRole('region').length).toBeGreaterThanOrEqual(5);
    expect(screen.queryByText(/Findings unavailable|No issues|Needs attention/)).toBeNull();
  });
});
