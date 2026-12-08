// The quota steps the refresher runs every 4 minutes. It must not touch
// the database on every run, or Aurora never pauses: in phase 1 the only due work is calendar-driven, so the database
// is opened only (a) in the day after a period boundary, when "this period" approvals revert and unanswered requests
// expire, and (b) in one 4-minute slot a day for the notification purge. Two runs can overlap (the schedule and an
// on-demand ask), so each revert is claimed per 4-minute slot before it's acted on (service.processReverts).
import { quotaEnabled, quotaRepo } from './store.js';
import { processReverts, type RevertRun } from './service.js';
import { periodKey, periodStart } from '../../shared/periods.js';
import { REQUEST_PERIOD } from './service.js';

/** After a boundary, reverts that fail are retried for this long (service.ts gives up after a day). */
export const BOUNDARY_WINDOW_MS = 26 * 3_600_000;
/** The daily purge runs in the first run at or after this UTC minute of the day. */
export const PURGE_AT_UTC_MIN = 3 * 60;
const SLOT_MS = 4 * 60_000;

export interface EngineRun { ran: boolean; why: string; reverts?: RevertRun; expired?: number; purged?: number }

/** Whether this run has work for the database, from the clock alone. */
export function due(at: Date): { boundary: boolean; purge: boolean } {
  const start = periodStart(periodKey(REQUEST_PERIOD, at)).getTime();
  const boundary = at.getTime() - start < BOUNDARY_WINDOW_MS;
  const minuteOfDay = at.getUTCHours() * 60 + at.getUTCMinutes();
  const purge = minuteOfDay >= PURGE_AT_UTC_MIN && (minuteOfDay - PURGE_AT_UTC_MIN) * 60_000 < SLOT_MS;
  return { boundary, purge };
}

export async function runQuotaEngine(at = new Date(), opts: { force?: boolean } = {}): Promise<EngineRun> {
  if (!quotaEnabled()) return { ran: false, why: 'off' };
  const d = due(at);
  if (!opts.force && !d.boundary && !d.purge) return { ran: false, why: 'nothing due' };
  const repo = quotaRepo();
  const out: EngineRun = { ran: true, why: [d.boundary && 'period boundary', d.purge && 'daily purge', opts.force && 'forced'].filter(Boolean).join(', ') };
  if (d.boundary || opts.force) {
    out.reverts = await processReverts(at);
    out.expired = await repo.requests.expireBefore(at.toISOString());
  }
  if (d.purge || opts.force) out.purged = await repo.notifications.purge(at.toISOString());
  return out;
}
