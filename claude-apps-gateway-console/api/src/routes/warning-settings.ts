// The warning thresholds people see on My spend (design F13): shares of their own cap, in
// percent, set by the admin on Spend › Requests. Reads for admins and viewers; the change is admin only (the router
// refuses other writes). Versioned: a save names the version it read, and a save in between makes it a 409.
//
//   GET /settings/warnings     { thresholds, version, updatedBy, updatedAt, defaults, max }
//   PUT /settings/warnings     { thresholds: number[], version: number }
import { bad, ok, route, type Req, type Route } from '../core/http.js';
import { quotaEnabled, quotaRepo } from '../core/quota/store.js';
import { DEFAULT_USER_THRESHOLDS, MAX_USER_THRESHOLDS, QuotaError, parseThresholds, type WarningSettings } from '../core/quota/types.js';
const off = () => ({ status: 404, body: { error: 'not_found', message: 'Spend cap requests are not enabled on this Admin Center.' } });
const actor = (req: Req) => req.access?.email ?? String(req.claims.email ?? 'unknown');
const view = (w: WarningSettings) => ({ thresholds: w.userThresholds, version: w.version, updatedBy: w.updatedBy, updatedAt: w.updatedAt, defaults: [...DEFAULT_USER_THRESHOLDS], max: MAX_USER_THRESHOLDS });
export const warningSettingsReadRoutes: Route[] = [
  route('GET', '/settings/warnings', async () => {
    if (!quotaEnabled()) return off();
    return ok(view(await quotaRepo().warnings.current()));
  }),
];
export const warningSettingsWriteRoutes: Route[] = [
  route('PUT', '/settings/warnings', async (req) => {
    if (!quotaEnabled()) return off();
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { thresholds?: unknown; version?: unknown };
    const t = parseThresholds(b.thresholds);
    if (!t.ok) return bad(t.message);
    if (typeof b.version !== 'number' || !Number.isInteger(b.version) || b.version < 0) return bad('Send the version you read (GET /settings/warnings).');
    const repo = quotaRepo();
    const before = await repo.warnings.current();
    try {
      const saved = await repo.warnings.save(t.value, b.version, actor(req));
      console.log(JSON.stringify({ evt: 'console.quota.warnings.saved', at: saved.updatedAt, actor: actor(req), version: saved.version, from: before.userThresholds, to: saved.userThresholds }));
      return ok(view(saved));
    } catch (e) {
      if (e instanceof QuotaError && e.code === 'changed') return { status: 409, body: { error: 'changed', message: e.message, current: view(await repo.warnings.current()) } };
      throw e;
    }
  }),
];
