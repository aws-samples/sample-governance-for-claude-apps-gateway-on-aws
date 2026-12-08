// Settings › Database: how long the quota database waits idle before it pauses.
// Reads for admins and viewers; the change is admin only (router) and goes through the settings function, which alone
// may call rds:ModifyDBCluster (db-settings.ts). Without a database (dev server, tests) the page says so.
//
//   GET /settings/database      state (preset, capacity, status), the presets with a monthly estimate
//   PUT /settings/database      { preset }
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { getCtx } from '../core/ctx.js';
import { bad, ok, route, type Req, type Route } from '../core/http.js';
import { quotaEnabled } from '../core/quota/store.js';
import { estimateMonthlyUsd, PAUSE_PRESETS, type PausePreset } from '../core/quota/db-presets.js';
import type { DbState } from '../db-settings.js';

/** us-east-1 Aurora Serverless v2 ACU-hour, approximate (CONSOLE_DB_ACU_HOUR_USD overrides it for another Region). */
const acuHourUsd = () => Number(process.env.CONSOLE_DB_ACU_HOUR_USD) || 0.12;
const off = () => ({ status: 404, body: { error: 'not_found', message: 'Spend cap requests are not enabled on this Admin Center.' } });
const presets = () => PAUSE_PRESETS.map((p) => ({ preset: p, estimateUsdPerMonth: estimateMonthlyUsd(p, acuHourUsd()) }));

async function invoke(payload: Record<string, unknown>): Promise<{ ok: true; state: DbState; changed?: boolean } | { ok: false; message: string }> {
  const { aws } = getCtx();
  const out = await aws.lambda.send(new InvokeCommand({ FunctionName: process.env.CONSOLE_DB_SETTINGS_FN!, Payload: Buffer.from(JSON.stringify(payload)) }));
  const text = out.Payload ? Buffer.from(out.Payload).toString('utf8') : '';
  if (out.FunctionError) return { ok: false, message: `The database settings function failed: ${text.slice(0, 300)}` };
  return JSON.parse(text);
}

export const dbSettingsReadRoutes: Route[] = [
  route('GET', '/settings/database', async () => {
    if (!quotaEnabled()) return off();
    if (!process.env.CONSOLE_DB_SETTINGS_FN) return ok({ available: false, reason: 'No database on this Admin Center (local or test): requests are kept in memory.', presets: presets() });
    const r = await invoke({ action: 'describe' });
    if (!r.ok) return { status: 502, body: { error: 'unavailable', message: r.message } };
    return ok({ available: true, state: r.state, presets: presets(), note: 'Estimates assume 10 hours of use each weekday at 0.5 ACU; storage, I/O and Data API requests add a few dollars. Changing the setting wakes the database once.' });
  }),
];

export const dbSettingsWriteRoutes: Route[] = [
  route('PUT', '/settings/database', async (req: Req) => {
    if (!quotaEnabled()) return off();
    if (!process.env.CONSOLE_DB_SETTINGS_FN) return { status: 409, body: { error: 'no_database', message: 'No database on this Admin Center.' } };
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { preset?: unknown };
    if (!PAUSE_PRESETS.includes(b.preset as PausePreset)) return bad(`preset must be one of ${PAUSE_PRESETS.join(', ')}.`);
    const r = await invoke({ action: 'set', preset: b.preset, actor: req.access?.email ?? 'unknown' });
    if (!r.ok) return { status: 409, body: { error: 'not_changed', message: r.message } };
    return ok({ state: r.state, changed: !!r.changed });
  }),
];
