// Cost page lenses: the meter figure is the same month-to-date as Overview and Spend limits (API full walk); the
// invoice lens says which whole UTC days it covers, and a Cost Explorer failure reads "unavailable", never "pending".
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { screen } from '@testing-library/react';
import type { CostByUserResp } from '@/lib/api';
import { Cost } from '@/pages/spend/Cost';
import { q, renderWithProviders, useApiByPath } from '../utils';
import byUser from '../../../api/test/fixtures/responses/cost_by-user.json';
import bedrock from '../../../api/test/fixtures/responses/cost_bedrock.json';
import infra from '../../../api/test/fixtures/responses/cost_infra.json';
import budgets from '../../../api/test/fixtures/responses/cost_budgets.json';
import { fmtUsd } from '@/lib/format';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useCostByUser: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));
const base = byUser as unknown as CostByUserResp;

describe('Cost · lenses', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/cost/bedrock': q(bedrock), '/cost/infra': q(infra), '/cost/budgets': q(budgets) }));
  });
  test('the invoice lens names the whole UTC days it covers; the meter lens shows the API total', () => {
    m.useCostByUser.mockReturnValue(q<CostByUserResp>({ ...base, totals: { ...base.totals, invoiceUsd: 133.38 }, invoiceWindow: { from: '2026-10-04', to: '2026-10-10' }, invoiceError: null }));
    renderWithProviders(<Cost />, { route: '/spend/cost?range=7d' });
    expect(screen.getByText('Bedrock invoice · 10-04 – 10-10 UTC')).toBeInTheDocument();
    expect(screen.getByText('$133.38')).toBeInTheDocument();
    expect(screen.getAllByText(fmtUsd(base.totals.meterMonthToDateUsd)).length).toBeGreaterThan(0);
  });
  test('Cost Explorer failed: "unavailable" with the error, and no invoice share is shown as "pending"', () => {
    m.useCostByUser.mockReturnValue(q<CostByUserResp>({ ...base, totals: { ...base.totals, invoiceUsd: null }, invoiceWindow: null, invoiceError: 'AccessDeniedException: ce:GetCostAndUsage' }));
    renderWithProviders(<Cost />, { route: '/spend/cost?range=7d' });
    expect(screen.getByText('unavailable')).toBeInTheDocument();
    expect(screen.getByText('AccessDeniedException: ce:GetCostAndUsage')).toBeInTheDocument();
    expect(screen.queryByText('pending')).not.toBeInTheDocument();
  });
  test('nothing billed yet for the window: "pending" (not an error)', () => {
    m.useCostByUser.mockReturnValue(q<CostByUserResp>({ ...base, totals: { ...base.totals, invoiceUsd: 0 }, invoiceWindow: { from: '2026-10-10', to: '2026-10-10' }, invoiceError: null }));
    renderWithProviders(<Cost />, { route: '/spend/cost?range=24h' });
    expect(screen.getByText('Bedrock invoice · 10-10 UTC')).toBeInTheDocument();
    expect(screen.getAllByText('pending').length).toBeGreaterThan(0);
  });
});
