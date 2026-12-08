// The refresher: its own Lambda (5-minute limit), invoked by the stack's 4-minute schedule and, without waiting, by the
// API when its directory copy is old or missing.
//  - Directory: rebuilds the shared directory copy (core/directory.ts). A build at 5,000 people took ~18 s, most of the
//    API's 29 s (scale test 2026-11-04); here a build has 300 s, about 80,000 people at the same pace.
//  - Telemetry days: keeps the last KEEP_DAYS finished UTC days of the per-person telemetry lists (core/telemetry.ts)
//    ready, so after midnight no page waits to read yesterday. Usually one list call per list and nothing to read.
import { refreshDirectory } from './core/directory.js';
import { warmDays } from './core/telemetry.js';
import { TELEMETRY_FAMILIES } from './routes/usage.js';
import { runQuotaEngine } from './core/quota/engine.js';

interface RefreshEvent { source?: string; 'detail-type'?: string; reason?: 'old' | 'missing'; force?: boolean }
interface LambdaContext { getRemainingTimeInMillis?: () => number }
/** Left for logging and returning when the telemetry budget runs out. */
const MARGIN_MS = 20_000;

export async function handler(event: RefreshEvent = {}, context?: LambdaContext): Promise<{ directory: Awaited<ReturnType<typeof refreshDirectory>> | null; telemetry: Awaited<ReturnType<typeof warmDays>> | null; quota: Awaited<ReturnType<typeof runQuotaEngine>> | null }> {
  const from = event.source === 'aws.events' ? 'schedule' : `api:${event.reason ?? 'ask'}`;
  const t0 = Date.now();
  let directory: Awaited<ReturnType<typeof refreshDirectory>> | null = null, failed: Error | null = null;
  try {
    directory = await refreshDirectory({ force: !!event.force });
    console.log(JSON.stringify({ evt: 'console.directory.refresh', from, ...directory, ms: Date.now() - t0 }));
  } catch (e) {
    failed = e as Error;
    console.error(JSON.stringify({ evt: 'console.directory.refresh_failed', from, error: failed.name, message: failed.message, ms: Date.now() - t0 }));
  }
  let telemetry: Awaited<ReturnType<typeof warmDays>> | null = null;
  const t1 = Date.now();
  try {
    const left = (context?.getRemainingTimeInMillis?.() ?? 240_000) - MARGIN_MS;
    telemetry = await warmDays(TELEMETRY_FAMILIES, Math.max(0, left));
    if (telemetry.read || !telemetry.done) console.log(JSON.stringify({ evt: 'console.telemetry.warm', from, ...telemetry, ms: Date.now() - t1 }));
  } catch (e) {
    console.error(JSON.stringify({ evt: 'console.telemetry.warm_failed', from, error: (e as Error).name, message: (e as Error).message, ms: Date.now() - t1 }));
  }
  // Quota management: reverts at period boundaries, expiry, the daily purge (core/quota/engine.ts).
  // Opens the database only when the calendar says there's work, so Aurora can pause between.
  let quota: Awaited<ReturnType<typeof runQuotaEngine>> | null = null;
  try {
    quota = await runQuotaEngine(new Date());
    if (quota.ran) console.log(JSON.stringify({ evt: 'console.quota.engine', from, ...quota }));
  } catch (e) {
    console.error(JSON.stringify({ evt: 'console.quota.engine_failed', from, error: (e as Error).name, message: (e as Error).message }));
  }
  if (failed) throw failed;
  return { directory, telemetry, quota };
}
