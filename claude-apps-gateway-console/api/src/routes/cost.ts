import { GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { DescribeBudgetsCommand } from '@aws-sdk/client-budgets';
import { getCtx } from '../core/ctx.js';
import { ok, route, q1, parseRange, type Route } from '../core/http.js';
import { cached, TTL } from '../core/cache.js';
import { accountId } from './config.js';
import { emptyUsage, usageByUser } from './usage.js';
import { monthlySpend } from './quotas.js';

// Cost Explorer's SERVICE dimension names Bedrock "Amazon Bedrock Service" (model inference), with
// "Amazon Bedrock AgentCore" as a separate service. The bare name "Amazon Bedrock" matches nothing.
const BEDROCK_SERVICES = ['Amazon Bedrock Service', 'Amazon Bedrock'];

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The account's Bedrock invoice over whole UTC days: `days` days ending with yesterday (Cost Explorer's End is
 *  exclusive and today isn't billed yet). Returns the window it actually covers, so the page can say so. */
async function bedrockInvoice(days: number) {
  const { aws } = getCtx();
  const end = new Date(); const start = new Date(end.getTime() - days * 86400e3);
  const r = await cached(`ce:bedrock-total:${days}`, TTL.long, () => aws.ce.send(new GetCostAndUsageCommand({
    TimePeriod: { Start: day(start), End: day(end) }, Granularity: 'DAILY', Metrics: ['UnblendedCost'],
    Filter: { Dimensions: { Key: 'SERVICE', Values: BEDROCK_SERVICES } },
  })));
  const usd = (r.ResultsByTime ?? []).reduce((a, t) => a + Number(t.Total?.UnblendedCost?.Amount ?? 0), 0);
  return { usd, from: day(start), to: day(new Date(end.getTime() - 86400e3)) };
}

export const costRoutes: Route[] = [
  /**
   * Per-user cost, three lenses side by side:
   *  - telemetry: Claude Code's own list-price estimate per user (CloudWatch OTLP metrics) — exact attribution, estimate pricing
   *  - meter: the gateway's spend meter for the current period (what caps are enforced against)
   *  - invoiceShare: the account's Bedrock invoice for the range, apportioned by each user's telemetry share — an estimate
   */
  route('GET', '/cost/by-user', async (req) => {
    const { from, to } = parseRange(req.query);
    const days = Math.max(1, Math.ceil((to.getTime() - from.getTime()) / 86400e3));
    const prevFrom = new Date(from.getTime() - (to.getTime() - from.getTime())), prevTo = from;
    const [usage, spend, invoice, prev] = await Promise.all([
      usageByUser(from, to).catch((e: Error) => ({ ...emptyUsage(), error: e.message })),
      // everyone's month to date (the full walk), the same figure as Overview and Spend limits
      monthlySpend().catch(() => null),
      bedrockInvoice(Math.min(days, 90)).catch((e: Error) => ({ error: e.message }) as const),
      // prior window is immutable history: cache long so the per-day PromQL fan-out runs once per range
      cached(`cost:prior:${prevFrom.getTime()}:${prevTo.getTime()}`, TTL.long, () => usageByUser(prevFrom, prevTo)).catch(() => emptyUsage()),
    ]);
    const spendBy = new Map((spend?.rows ?? []).map((x) => [x.userId, x]));
    const inv = 'error' in invoice ? null : invoice;
    const invoiceUsd = inv?.usd ?? null;
    const total = usage.totals.cost || 1;
    const rows = usage.users.map((u) => {
      const sp = u.sub ? spendBy.get(u.sub) : undefined;
      const share = u.cost / total;
      return { sub: u.sub, email: u.email, telemetryUsd: u.cost, tokens: u.tokens, byModel: u.byModel, sessions: u.sessions, share, invoiceShareUsd: invoiceUsd == null ? null : invoiceUsd * share, meterMonthToDateUsd: sp?.spendUsd ?? null, capUsd: sp?.capUsd ?? null, utilization: sp?.utilization ?? null };
    });
    // users with spend on the meter this month who reported no telemetry in range (the roster also lists everyone in
    // the directory at $0; they cost nothing, so they aren't cost rows)
    const listed = new Set(rows.map((r) => r.sub));
    for (const sp of spend?.rows ?? []) if (sp.spendUsd > 0 && !listed.has(sp.userId)) rows.push({ sub: sp.userId, email: sp.email, telemetryUsd: 0, tokens: { total: 0 }, byModel: {}, sessions: 0, share: 0, invoiceShareUsd: invoiceUsd == null ? null : 0, meterMonthToDateUsd: sp.spendUsd, capUsd: sp.capUsd, utilization: sp.utilization });
    return ok({
      rows, totals: { telemetryUsd: usage.totals.cost, tokens: usage.totals.tokens, invoiceUsd, meterMonthToDateUsd: Math.round((spend?.rows ?? []).reduce((a, r) => a + r.spendUsd, 0) * 1e5) / 1e5 },
      // What "Bedrock invoice" covers: whole UTC days ending yesterday (null when Cost Explorer couldn't be read).
      invoiceWindow: inv ? { from: inv.from, to: inv.to } : null, invoiceError: 'error' in invoice ? invoice.error : null,
      meter: spend?.available ? spend.meter : null, meterAvailable: !!spend?.available, meterUnavailable: spend && !spend.available ? { reason: spend.reason, message: spend.message } : null,
      error: 'error' in usage ? usage.error : undefined,
      prior: { from: prevFrom.toISOString(), to: prevTo.toISOString(), telemetryUsd: prev.totals.cost, tokens: prev.totals.tokens },
      notes: {
        telemetry: 'Claude Code\'s list-price estimate per user from Desktop/Cowork telemetry. Exact attribution; pricing is an estimate and only covers clients that export telemetry.',
        meter: 'Gateway spend meter, month-to-date, the figure caps are enforced against. Started when the admin block was enabled; models without exact rates are metered at the default tier.',
        invoiceShare: 'Account-wide Bedrock invoice over whole UTC days ending yesterday (Cost Explorer, 8–24 h behind; the shortest window is one day), split by each user\'s telemetry share in the selected range. Estimate; includes non-gateway Bedrock usage in the account.',
      },
    });
  }),
  route('GET', '/cost/bedrock', async (req) => {
    const { aws } = getCtx();
    const days = Math.min(Number(q1(req.query, 'days') ?? 30), 90);
    const end = new Date(); const start = new Date(end.getTime() - days * 86400e3);
    const r = await cached(`ce:bedrock:${days}`, TTL.long, () => aws.ce.send(new GetCostAndUsageCommand({
      TimePeriod: { Start: day(start), End: day(end) }, Granularity: 'DAILY', Metrics: ['UnblendedCost', 'UsageQuantity'],
      Filter: { Dimensions: { Key: 'SERVICE', Values: BEDROCK_SERVICES } }, GroupBy: [{ Type: 'DIMENSION', Key: 'USAGE_TYPE' }],
    })));
    const byDay = (r.ResultsByTime ?? []).map((t) => ({ date: t.TimePeriod?.Start, total: (t.Groups ?? []).reduce((a, g) => a + Number(g.Metrics?.UnblendedCost?.Amount ?? 0), 0), groups: (t.Groups ?? []).map((g) => ({ usageType: g.Keys?.[0], cost: Number(g.Metrics?.UnblendedCost?.Amount ?? 0), quantity: Number(g.Metrics?.UsageQuantity?.Amount ?? 0) })) }));
    const byUsageType: Record<string, number> = {};
    for (const d of byDay) for (const g of d.groups) byUsageType[g.usageType!] = (byUsageType[g.usageType!] ?? 0) + g.cost;
    return ok({ currency: 'USD', note: 'Invoice-accurate but account-wide (all Bedrock callers) and 8–24 h behind. Per-user attribution requires assume_role session naming (gateway ≥ 2.1.281) + CUR 2.0.', byDay, byUsageType, total: byDay.reduce((a, d) => a + d.total, 0) });
  }),
  route('GET', '/cost/infra', async (req) => {
    const { aws, s } = getCtx();
    const days = Math.min(Number(q1(req.query, 'days') ?? 30), 90);
    const end = new Date(); const start = new Date(end.getTime() - days * 86400e3);
    const r = await cached(`ce:infra:${days}`, TTL.long, () => aws.ce.send(new GetCostAndUsageCommand({
      TimePeriod: { Start: day(start), End: day(end) }, Granularity: 'MONTHLY', Metrics: ['UnblendedCost'],
      Filter: { Tags: { Key: 'aws:cloudformation:stack-name', Values: [s.gatewayStackName] } }, GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
    })).catch((e: Error) => ({ error: e.message, ResultsByTime: [] as never[] }) ));
    if ('error' in r) return ok({ note: 'Cost allocation tag aws:cloudformation:stack-name is not activated in Billing → Cost allocation tags, so stack-scoped cost is unavailable.', error: r.error, byService: [] });
    const byService: Record<string, number> = {};
    for (const t of r.ResultsByTime ?? []) for (const g of t.Groups ?? []) byService[g.Keys![0]] = (byService[g.Keys![0]] ?? 0) + Number(g.Metrics?.UnblendedCost?.Amount ?? 0);
    // Cost Explorer answers an inactive tag with no rows, not an error. A running stack (ECS, ALB, RDS) always costs
    // something over days, so no tagged cost at all means the tag isn't active (or was activated < ~24 h ago): say so
    // instead of showing $0.00 as if it were a measured figure.
    if (!Object.keys(byService).length) return ok({ byService: [], total: null, untagged: true, note: `No cost carries the aws:cloudformation:stack-name tag (${s.gatewayStackName}) in the last ${days} days. Activate it in Billing → Cost allocation tags; figures appear about 24 h later.` });
    return ok({ byService: Object.entries(byService).map(([service, cost]) => ({ service, cost })).sort((a, b) => b.cost - a.cost), total: Object.values(byService).reduce((a, b) => a + b, 0), note: 'Requires the aws:cloudformation:stack-name cost allocation tag to be activated; values appear ~24 h after activation.' });
  }),
  route('GET', '/cost/budgets', async () => {
    const { aws } = getCtx(); const acct = await accountId();
    try {
      const r = await cached('budgets', TTL.long, () => aws.budgets.send(new DescribeBudgetsCommand({ AccountId: acct, MaxResults: 50 })));
      return ok((r.Budgets ?? []).map((b) => ({ name: b.BudgetName, type: b.BudgetType, unit: b.TimeUnit, limit: b.BudgetLimit?.Amount, actual: b.CalculatedSpend?.ActualSpend?.Amount, forecast: b.CalculatedSpend?.ForecastedSpend?.Amount, filters: b.CostFilters })));
    } catch (e) { return ok({ error: (e as Error).message, budgets: [] }); }
  }),
];
