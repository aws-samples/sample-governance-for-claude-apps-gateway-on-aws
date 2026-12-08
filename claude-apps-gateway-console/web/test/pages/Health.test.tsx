import { beforeEach, describe, expect, test, vi } from 'vitest';
import { screen } from '@testing-library/react';
import type { ErrorsByStatusResp, InfraResp, Probe, RpmResp, UpstreamsResp, UsageTimelineResp } from '@/lib/api';
import { Health } from '@/pages/activity/Health';
import { ERROR_BOX, q, qError, renderWithProviders, useApiByPath, type MockQuery } from '../utils';
import traffic from '../../../api/test/fixtures/responses/monitoring_traffic.json';
import latency from '../../../api/test/fixtures/responses/monitoring_latency.json';
import errorsByStatus from '../../../api/test/fixtures/responses/monitoring_errors-by-status.json';
import upstreams from '../../../api/test/fixtures/responses/monitoring_upstreams.json';
import probes from '../../../api/test/fixtures/responses/monitoring_probes.json';
import rpm from '../../../api/test/fixtures/responses/monitoring_rpm.json';
import timeline from '../../../api/test/fixtures/responses/usage_timeline.json';
import { fmtInt, fmtMs } from '@/lib/format';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useErrorsByStatus: vi.fn(), useUpstreams: vi.fn(), useProbes: vi.fn(), useRpm: vi.fn(), useInfra: vi.fn(), useUsageTimeline: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));

// Capacity KPIs: a trimmed InfraResp keeps the test fast (the recorded one is ~500 KB of metric points).
const infra: InfraResp = {
  ecs: { running: 2, desired: 2, pending: 0, rollout: 'COMPLETED', taskDefinition: 'td:1', events: [], cpu: [{ t: '2026-10-03T20:00:00Z', v: 3.1 }], memory: [{ t: '2026-10-03T20:00:00Z', v: 41.2 }] },
  alb: { scheme: 'internal', state: 'active', requests: [{ t: '2026-10-03T20:00:00Z', v: 530 }], target5xx: [{ t: '2026-10-03T20:00:00Z', v: 0 }], p95: [{ t: '2026-10-03T20:00:00Z', v: 0.559 }], unhealthy: [] },
  rds: { id: 'db', class: 'db.t4g.micro', engine: 'postgres', status: 'available', multiAz: false, storageGb: 20, backupRetentionDays: 7, deletionProtection: true, cpu: [{ t: '2026-10-03T20:00:00Z', v: 4.5 }], connections: [{ t: '2026-10-03T20:00:00Z', v: 3 }], freeStorage: [{ t: '2026-10-03T20:00:00Z', v: 17 * 1024 ** 3 }] },
};

const byPath = (trafficQuery: MockQuery<unknown>) => useApiByPath({
  '/monitoring/traffic': trafficQuery,
  '/monitoring/latency': q(latency),
  '/monitoring/heatmap': q([]),
  '/monitoring/ops-log': q([]),
});

describe('Health', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(byPath(q(traffic)));
    m.useErrorsByStatus.mockReturnValue(q(errorsByStatus as unknown as ErrorsByStatusResp));
    m.useUpstreams.mockReturnValue(q(upstreams as unknown as UpstreamsResp));
    m.useProbes.mockReturnValue(q(probes as unknown as Probe[]));
    m.useRpm.mockReturnValue(q(rpm as unknown as RpmResp));
    m.useInfra.mockReturnValue(q(infra));
    m.useUsageTimeline.mockReturnValue(q(timeline as unknown as UsageTimelineResp));
  });

  test('renders range figures from the recorded 7d fixtures without alarm wording', () => {
    const { container } = renderWithProviders(<Health />, { route: '/activity/health?range=7d' });
    // Expected figures come from the recorded fixtures, so re-recording never breaks this test.
    const total = traffic.byModel.reduce((a, x) => a + x.n, 0), errs = traffic.byModel.reduce((a, x) => a + x.errors, 0);
    const errPct = `${((100 * errs) / total).toFixed(1)}%`;
    // Latency band header: whole-range median from /monitoring/latency overall.p50.
    expect(screen.getByText(new RegExp(`p50 ${fmtMs(latency.overall.p50).replace('.', '\\.')}`))).toBeInTheDocument();
    // errors of total responses → error rate (hero stat and the error-rate gauge readout).
    expect(screen.getAllByText(errPct).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(fmtInt(total)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(`${fmtInt(errs)} responses 4xx or 5xx`)).toBeInTheDocument();
    // Service-level gauges: aria-label carries value + target.
    const gauges = screen.getAllByRole('img').filter((el) => /target/.test(el.getAttribute('aria-label') ?? ''));
    expect(gauges).toHaveLength(2);
    expect(gauges[0].getAttribute('aria-label')).toContain(`p95 latency ${fmtMs(latency.overall.p95)}`);
    expect(gauges[1].getAttribute('aria-label')).toContain(`Error rate ${errPct}`);
    expect(container.textContent).not.toMatch(/alarm/i);
    // Error budget: no 5xx → 0% used.
    expect(screen.getByRole('progressbar', { name: 'Error budget used' })).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByText('0% used')).toBeInTheDocument();
    // Probe strip from the recorded probes.
    expect(screen.getByText('ALB health check')).toBeInTheDocument();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  // Error budget = min(1, 5xx / (0.5% × total)) over the traffic series; 4xx and 429 consume none of it.
  // Each case keeps total = 1000 so a wrong ERROR_BUDGET or a missing cap changes the readout.
  const budgetSeries = (c5xx: number) => ({
    ...traffic,
    series: [
      { t: '2026-10-01 02:00:00.000', ok: 480, c4xx: 6, c429: 4, c5xx: 0 },
      { t: '2026-10-01 03:00:00.000', ok: 500 - c5xx, c4xx: 6, c429: 4, c5xx },
    ],
  });
  const budgetBar = () => screen.getByRole('progressbar', { name: 'Error budget used' });

  test('error budget: 2 × 5xx of 1000 → 40% used (4xx/429 excluded), fill not bg-bad', () => {
    m.useApi.mockImplementation(byPath(q(budgetSeries(2))));
    renderWithProviders(<Health />, { route: '/activity/health?range=7d' });
    // 22 errors of 1000 responses overall (2.2%), but only the 2 upstream failures count against the budget.
    expect(screen.getByText('22 responses 4xx or 5xx')).toBeInTheDocument();
    expect(budgetBar()).toHaveAttribute('aria-valuenow', '40');
    expect(screen.getByText('40% used')).toBeInTheDocument();
    expect(budgetBar().firstElementChild?.className).toContain('bg-ok');
    expect(budgetBar().firstElementChild?.className).not.toContain('bg-bad');
  });

  test('error budget: 10 × 5xx of 1000 → 2.0 capped at 100% used, fill bg-bad', () => {
    m.useApi.mockImplementation(byPath(q(budgetSeries(10))));
    renderWithProviders(<Health />, { route: '/activity/health?range=7d' });
    expect(budgetBar()).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByText('100% used')).toBeInTheDocument();
    expect(budgetBar().firstElementChild?.className).toContain('bg-bad');
    expect(screen.queryByText('200% used')).toBeNull();
  });

  test('error budget: 4xx/429 only → 0% used', () => {
    m.useApi.mockImplementation(byPath(q(budgetSeries(0))));
    renderWithProviders(<Health />, { route: '/activity/health?range=7d' });
    expect(screen.getByText('20 responses 4xx or 5xx')).toBeInTheDocument();
    expect(budgetBar()).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByText('0% used')).toBeInTheDocument();
  });

  test('token telemetry that answered with an error → "Token telemetry unavailable", not 0 tokens', () => {
    m.useUsageTimeline.mockReturnValue(q({ step: '1h', cost: [], tokens: [], series: [], error: 'PromQL timed out' } as unknown as UsageTimelineResp));
    renderWithProviders(<Health />, { route: '/activity/health?range=7d' });
    expect(screen.getByText('Token telemetry unavailable')).toBeInTheDocument();
    expect(screen.getByText('Tokens').parentElement?.textContent).toContain('—');
  });
  test('traffic error → "Traffic unavailable", dashes in the strip, no ErrorBox', () => {
    m.useApi.mockImplementation(byPath(qError('timeout')));
    const { container } = renderWithProviders(<Health />, { route: '/activity/health?range=7d' });
    expect(screen.getByText('Traffic unavailable')).toBeInTheDocument();
    expect(screen.queryByText('530')).toBeNull();
    expect(container.textContent).not.toMatch(/alarm/i);
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });
});
