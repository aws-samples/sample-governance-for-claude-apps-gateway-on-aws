// My spend's pace figures, from the gateway's meter alone: the month so far, the daily average,
// where that average ends the month, and the day it would reach the cap. A straight line from the spend so far; the
// page says "at your average so far", never a forecast. Too early in the month (under MIN_DAYS) there's no projection.
export const MIN_DAYS = 2;
const DAY = 86_400_000;

export interface Pace {
  daysTotal: number;
  daysElapsed: number;          // fractional, 0..daysTotal
  monthShare: number;           // 0..1, how far through the period
  dailyUsd: number;             // spend so far over the days elapsed (at least one day)
  projectedUsd: number | null;  // spend at the period end at that average; null when too early
  reachesCapAt: string | null;  // ISO, when the average reaches the cap before the period ends; else null
}

export function paceOf(spendUsd: number, capUsd: number | null, startIso: string, endIso: string, now: number = Date.now()): Pace | null {
  const start = Date.parse(startIso), end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const t = Math.min(Math.max(now, start), end);
  const daysTotal = (end - start) / DAY;
  const daysElapsed = (t - start) / DAY;
  const dailyUsd = spendUsd / Math.max(1, daysElapsed);
  const early = daysElapsed < MIN_DAYS;
  const projectedUsd = early ? null : spendUsd + dailyUsd * ((end - t) / DAY);
  let reachesCapAt: string | null = null;
  if (!early && capUsd != null && capUsd > 0 && spendUsd < capUsd && dailyUsd > 0) {
    const at = t + ((capUsd - spendUsd) / dailyUsd) * DAY;
    if (at < end) reachesCapAt = new Date(at).toISOString();
  }
  return { daysTotal, daysElapsed, monthShare: daysElapsed / daysTotal, dailyUsd, projectedUsd, reachesCapAt };
}
