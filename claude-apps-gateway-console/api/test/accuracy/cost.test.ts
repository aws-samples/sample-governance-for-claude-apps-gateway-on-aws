// L2 accuracy for /cost/by-user (three lenses reconcile: telemetry shares sum to 1, invoice shares sum to the Cost
// Explorer total, meter-only users appear with zero telemetry) and /cost/bedrock (total = Σ usage-type groups).
import { describe, it, expect } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { FIXED_NOW } from '../harness/settings.js';
import { makePromResponder, genTelemetry } from '../harness/promFake.js';
import type { AdminResponder } from '../harness/fakeFetch.js';

const SUB_C = 'cccccccc-0000-4000-8000-000000000003';
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// Cost Explorer: 7 daily totals summing to exactly 100.00, each split across two usage types.
const DAILY = ['10.00', '20.00', '15.00', '5.00', '25.00', '15.00', '10.00'];
const ceResults = () => ({
  ResultsByTime: DAILY.map((amt, i) => {
    const input = (Number(amt) * 0.6).toFixed(2), output = (Number(amt) - Number(input)).toFixed(2);
    return {
      TimePeriod: { Start: new Date(FIXED_NOW - (7 - i) * 86400e3).toISOString().slice(0, 10), End: new Date(FIXED_NOW - (6 - i) * 86400e3).toISOString().slice(0, 10) },
      Total: { UnblendedCost: { Amount: amt, Unit: 'USD' } },
      Groups: [
        { Keys: ['USE1-Claude-InputTokens'], Metrics: { UnblendedCost: { Amount: input, Unit: 'USD' }, UsageQuantity: { Amount: '1000', Unit: 'N/A' } } },
        { Keys: ['USE1-Claude-OutputTokens'], Metrics: { UnblendedCost: { Amount: output, Unit: 'USD' }, UsageQuantity: { Amount: '200', Unit: 'N/A' } } },
      ],
    };
  }),
});

function setup(opts: { ceThrows?: boolean } = {}) {
  const { samples, truth } = genTelemetry({ now: FIXED_NOW, costs: [30, 10] });
  const [A] = truth.users;
  const effective = [
    { scope: { type: 'user', user_id: A.sub }, groups: [], actor: { type: 'user_actor', user_id: A.sub, name: null, email_address: A.email, deleted: false }, amount: '5000', currency: 'USD', period: 'monthly', source: { type: 'organization' }, spend_limit_id: 'sl_1', period_to_date_spend: '2228.850' },
    { scope: { type: 'user', user_id: SUB_C }, groups: [], actor: { type: 'user_actor', user_id: SUB_C, name: 'C', email_address: 'c@x.test', deleted: false }, amount: '5000', currency: 'USD', period: 'monthly', source: { type: 'organization' }, spend_limit_id: 'sl_1', period_to_date_spend: '1000.000' },
  ];
  const admin: AdminResponder = (url) => {
    if (url.pathname === '/v1/organizations/spend_limits/effective') return json({ data: effective, has_more: false });
    if (url.pathname === '/v1/organizations/spend_limits/audit') return json({ data: [], has_more: false }); // capsVersion's newest-change check
    throw new Error('unexpected admin path ' + url.pathname);
  };
  installHarness({
    insights: () => [],
    fetch: { prom: makePromResponder(samples), admin },
    awsOverrides: {
      'secrets.GetSecretValueCommand': () => ({ SecretString: 'k' }),
      'ce.GetCostAndUsageCommand': () => { if (opts.ceThrows) throw new Error('AccessDeniedException: ce:GetCostAndUsage'); return ceResults(); },
    },
  });
  return { truth, A };
}

interface Row { sub: string | null; email: string | null; telemetryUsd: number; share: number; invoiceShareUsd: number | null; meterMonthToDateUsd: number | null; capUsd: number | null; utilization: number | null; tokens: { total: number } }
interface ByUser { rows: Row[]; totals: { telemetryUsd: number; tokens: number; invoiceUsd: number | null; meterMonthToDateUsd: number }; meterAvailable: boolean; error?: string }

describe('/cost/by-user', () => {
  it('invoice shares sum to the Cost Explorer total, telemetry shares sum to 1, meter-only user carries zero telemetry', async () => {
    const { truth, A } = setup();
    const res = await get('/cost/by-user', { range: '7d' });
    expect(res.status).toBe(200);
    const b = res.body as ByUser;
    expect(b.error).toBeUndefined();
    expect(b.meterAvailable).toBe(true);
    const telemetryTotal = sum(Object.values(truth.costByUser));
    expect(b.totals.telemetryUsd).toBeCloseTo(telemetryTotal, 6);
    expect(b.totals.invoiceUsd).toBeCloseTo(100, 9);
    expect(sum(b.rows.map((r) => r.invoiceShareUsd!))).toBeCloseTo(100, 9);
    expect(sum(b.rows.map((r) => r.invoiceShareUsd!))).toBeCloseTo(b.totals.invoiceUsd!, 9);
    expect(sum(b.rows.map((r) => r.share))).toBeCloseTo(1, 9);
    expect(b.rows).toHaveLength(3);
    for (const u of truth.users) {
      const r = b.rows.find((x) => x.sub === u.sub)!;
      expect(r.telemetryUsd).toBeCloseTo(truth.costByUser[u.sub], 6);
      expect(r.share).toBeCloseTo(truth.costByUser[u.sub] / telemetryTotal, 9);
      expect(r.invoiceShareUsd).toBeCloseTo(100 * truth.costByUser[u.sub] / telemetryTotal, 9);
      expect(r.tokens.total).toBe(truth.tokensByUser[u.sub].total);
    }
    expect(b.rows.find((r) => r.sub === A.sub)).toMatchObject({ meterMonthToDateUsd: 22.2885, capUsd: 50 });
    const c = b.rows.find((r) => r.sub === SUB_C)!;
    expect(c).toMatchObject({ email: 'c@x.test', telemetryUsd: 0, share: 0, invoiceShareUsd: 0, meterMonthToDateUsd: 10, capUsd: 50 });
    expect(c.tokens.total).toBe(0);
    expect(b.totals.meterMonthToDateUsd).toBeCloseTo(22.2885 + 10, 9);
    // telemetry users without a meter row have null meter fields
    expect(b.rows.find((r) => r.sub === truth.users[1].sub)).toMatchObject({ meterMonthToDateUsd: null, capUsd: null, utilization: null });
  });
  it('Cost Explorer failure → invoiceUsd null and every invoiceShareUsd null, other lenses unaffected', async () => {
    const { truth } = setup({ ceThrows: true });
    const b = (await get('/cost/by-user', { range: '7d' })).body as ByUser;
    expect(b.totals.invoiceUsd).toBeNull();
    expect(b.rows).toHaveLength(3);
    for (const r of b.rows) expect(r.invoiceShareUsd).toBeNull();
    expect(b.totals.telemetryUsd).toBeCloseTo(sum(Object.values(truth.costByUser)), 6);
    expect(sum(b.rows.map((r) => r.share))).toBeCloseTo(1, 9);
  });
});

describe('/cost/bedrock', () => {
  it('total equals the sum of all usage-type groups and byUsageType reconciles to the same total', async () => {
    setup();
    const b = (await get('/cost/bedrock', { days: '7' })).body as { total: number; byDay: Array<{ date: string; total: number; groups: Array<{ usageType: string; cost: number; quantity: number }> }>; byUsageType: Record<string, number> };
    expect(b.byDay).toHaveLength(7);
    const groupSum = sum(b.byDay.flatMap((d) => d.groups.map((g) => g.cost)));
    expect(b.total).toBeCloseTo(groupSum, 9);
    expect(b.total).toBeCloseTo(100, 9);
    expect(sum(Object.values(b.byUsageType))).toBeCloseTo(b.total, 9);
    expect(Object.keys(b.byUsageType).sort()).toEqual(['USE1-Claude-InputTokens', 'USE1-Claude-OutputTokens']);
    expect(b.byUsageType['USE1-Claude-InputTokens']).toBeCloseTo(60, 9);
    for (const d of b.byDay) expect(d.total).toBeCloseTo(sum(d.groups.map((g) => g.cost)), 9);
  });
});
