import { HttpError, editMode, failure, onboardingWrites, type Req, type Res, type Route } from './core/http.js';
import { runWithQueries, takeCapped, takePending, takeQueries, type PendingQuery } from './core/ctx.js';
import { SERIES_CAP } from './core/promql.js';
import { configRoutes, configWriteRoutes } from './routes/config.js';
import { modelRoutes } from './routes/models.js';
import { userRoutes } from './routes/users.js';
import { insightRoutes } from './routes/insights.js';
import { securityRoutes } from './routes/security.js';
import { monitoringRoutes } from './routes/monitoring.js';
import { logRoutes } from './routes/logs.js';
import { costRoutes } from './routes/cost.js';
import { overviewRoutes } from './routes/overview.js';
import { usageRoutes } from './routes/usage.js';
import { quotaRoutes } from './routes/quotas.js';
import { policyRoutes } from './routes/policies.js';
import { draftRoutes } from './routes/drafts.js';
import { onboardingReadRoutes, onboardingRoutes } from './routes/onboarding.js';
import { resolveAccess } from './core/access.js';
import { accessReadRoutes, accessWriteRoutes } from './routes/access.js';
import { edgeRoutes } from './routes/edge.js';
import { capReadRoutes, capScopeWriteRoutes, capWriteRoutes } from './routes/caps.js';
import { groupReadRoutes, groupWriteRoutes } from './routes/groups.js';
import { offboardingReadRoutes, offboardingWriteRoutes } from './routes/offboarding.js';
import { networkRoutes } from './routes/network.js';
import { networkInsightRoutes } from './routes/network-insights.js';
import { buildReadRoutes, buildWriteRoutes } from './routes/builds.js';
import { deployReadRoutes, deployWriteRoutes } from './routes/deploys.js';
import { meReadRoutes, meWriteRoutes } from './routes/me.js';
import { requestReadRoutes, requestWriteRoutes } from './routes/requests.js';
import { quotaEnabled } from './core/quota/store.js';
import { dbSettingsReadRoutes, dbSettingsWriteRoutes } from './routes/db-settings.js';
import { warningSettingsReadRoutes, warningSettingsWriteRoutes } from './routes/warning-settings.js';
import { approvalRulesReadRoutes, approvalRulesWriteRoutes } from './routes/approval-rules.js';

export const routes: Route[] = [
  ...configRoutes, ...modelRoutes, ...userRoutes, ...securityRoutes, ...monitoringRoutes, ...logRoutes, ...costRoutes, ...overviewRoutes,
  ...usageRoutes, ...quotaRoutes, ...policyRoutes, ...onboardingReadRoutes, ...accessReadRoutes, ...edgeRoutes, ...capReadRoutes, ...groupReadRoutes, ...offboardingReadRoutes, ...networkRoutes, ...networkInsightRoutes, ...buildReadRoutes, ...deployReadRoutes,
  ...requestReadRoutes, ...meReadRoutes, ...dbSettingsReadRoutes, ...warningSettingsReadRoutes, ...approvalRulesReadRoutes,
  // Platform › Insights
  ...insightRoutes,
];
/**
 * The only routes a `member` (anyone in the pool, with quota requests on) may reach, GET or
 * POST: their own spend, requests and notifications (routes/me.ts), plus /me. Everything else is 403 for them, and
 * these routes never take a sub from the client. Admins and viewers use them for themselves through `routes`.
 */
export const memberRoutes: Route[] = [...accessReadRoutes.filter((r) => r.pattern.test('/me')), ...meReadRoutes, ...meWriteRoutes];
/** Edit modes only (drafts, publish). Kept out of `routes` so fixture recording and the read-only contract don't see them. */
export const editRoutes: Route[] = draftRoutes;
/** The writes the console can serve, and when. Anything not listed here is GET-only. */
function writeRoutes(): Route[] {
  const m = editMode();
  return [...(m !== 'off' ? editRoutes : []), ...(m === 'managed' ? [...configWriteRoutes, ...buildWriteRoutes, ...deployWriteRoutes] : []),
    ...(onboardingWrites() ? [...onboardingRoutes, ...accessWriteRoutes, ...capWriteRoutes, ...capScopeWriteRoutes, ...groupWriteRoutes, ...offboardingWriteRoutes] : []),
    // Decisions write caps, so they need people management on like every cap write; so do the automatic-approval
    // rules (an automatic approval is a cap write). An admin's own requests don't.
    ...(quotaEnabled() ? [...(onboardingWrites() ? [...requestWriteRoutes, ...approvalRulesWriteRoutes] : []), ...meWriteRoutes, ...dbSettingsWriteRoutes, ...warningSettingsWriteRoutes] : [])];
}

const forbidden = (message: string): Res => ({ status: 403, body: { error: 'forbidden', message } });
/** How soon the page should ask again while a long query runs. */
export const RETRY_AFTER_MS = 3000;
function stillRunning(p: PendingQuery[]): Res {
  const first = p.reduce((a, b) => (a.startedAt < b.startedAt ? a : b));
  const s = Math.max(0, Math.round((Date.now() - Date.parse(first.startedAt)) / 1000));
  return { status: 202, headers: { 'retry-after': String(Math.ceil(RETRY_AFTER_MS / 1000)) }, body: {
    error: 'InsightsPending', pending: true, startedAt: first.startedAt, what: first.what, range: first.range ?? null, queries: p.length, retryAfterMs: RETRY_AFTER_MS,
    message: `Still reading ${first.what} (started ${s} s ago). This fills in when it's done.`,
  } };
}

export async function dispatch(input: Req): Promise<Res> {
  // Who may do what, checked before any route runs. The Lambda passes live access; otherwise use the claims.
  const access = input.access ?? (await resolveAccess(input.claims, { live: false }));
  if (!access.role) return forbidden('This account has no Admin Center access. Ask the admin for view access.');
  const req: Req = { ...input, access };
  if (access.role === 'member') return run(req, memberRoutes, forbidden('This account has no Admin Center access. Ask the admin for view access.'));
  if (input.method !== 'GET' && access.role !== 'admin') {
    // A viewer is a person in the pool too: asking for a higher cap and reading their own
    // notices are theirs, as for any member (granting view access used to take that away). Only the /me writes,
    // which act on the token's sub and never take one from the client; every other write stays admin-only.
    if (quotaEnabled() && meWriteRoutes.some((r) => r.method === input.method && r.pattern.test(input.path))) return run(req, meWriteRoutes);
    return { status: 403, body: { error: 'view_only', message: 'You have view-only access to the Admin Center.' } };
  }
  const writes = writeRoutes();
  if (req.method !== 'GET' && !writes.length) return { status: 405, body: { error: 'read_only', message: 'The Admin Center is read-only; only GET is served.' } };
  return run(req, [...routes, ...writes]);
}
/** Matches `req` against `table` and runs the handler; `noMatch` replaces the 404 (a member's view of the rest). */
async function run(req: Req, table: Route[], noMatch?: Res): Promise<Res> {
  let pathMatched = false;
  for (const r of table) {
    const m = r.pattern.exec(req.path);
    if (m) pathMatched = true;
    if (m && r.method !== req.method) continue;
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    try {
      return await runWithQueries(async () => {
        let res: Res;
        // A long audit-log query still running (core/logs.ts InsightsPending), whether or not the route caught it:
        // 202, and the page asks again in a few seconds; the next request picks up the same CloudWatch query.
        try { res = await r.handler(req, params); }
        catch (e) { if (req.method === 'GET' && takePending().length) return stillRunning(takePending()); throw e; }
        if (req.method === 'GET' && takePending().length) return stillRunning(takePending());
        // A telemetry query CloudWatch cut at its 500-series maximum: the page says some people may be missing.
        const capped = takeCapped();
        if (capped.length && res.body && typeof res.body === 'object' && !Array.isArray(res.body)) res.body = { ...(res.body as object), telemetryCapped: { queries: capped.length, seriesLimit: SERIES_CAP } };
        // Attach the queries this request issued; spread so cached bodies (posture, history…) are never mutated.
        const qs = takeQueries();
        if (qs && qs.length && res.body && typeof res.body === 'object' && !Array.isArray(res.body)) res.body = { ...(res.body as object), queries: qs };
        return res;
      });
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, detail: e.detail } };
      const err = e as Error & { name?: string };
      const status = /AccessDenied|UnauthorizedOperation|not authorized/i.test(String(err.message)) ? 403 : 502;
      // Logged under a reference; a member gets the reference, not the message (core/http.ts).
      return failure(req, status, err.name ?? 'error', String(err.message ?? err), { path: req.path });
    }
  }
  if (noMatch) return noMatch;
  if (pathMatched) return { status: 405, body: { error: 'method_not_allowed', path: req.path, method: req.method } };
  return { status: 404, body: { error: 'not_found', path: req.path } };
}
