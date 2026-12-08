// Spend periods as the gateway counts them: UTC days, ISO weeks (Monday start) and calendar
// months (docs/user-guide/spend-limits.md, "Three periods"). One module for the API, the refresher and the web app, so
// a request filed, a revert scheduled and a "resets in 3 days" label all agree on where a period starts and ends.
// Dependency-free.
import type { Period } from './caps.js';

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` of a UTC instant. */
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** ISO week number and ISO year of a UTC instant (weeks start Monday; week 1 holds the year's first Thursday). */
function isoWeek(d: Date): { year: number; week: number } {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7;                      // Monday 1 … Sunday 7
  t.setUTCDate(t.getUTCDate() + 4 - dow);              // the Thursday of this week decides the ISO year
  const year = t.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1);
  return { year, week: Math.ceil(((t.getTime() - jan1) / DAY_MS + 1) / 7) };
}

/** The key of the period an instant falls in: `2026-12-03`, `2026-W49` or `2026-12`. */
export function periodKey(period: Period, at: Date = new Date()): string {
  if (period === 'daily') return dayKey(at);
  if (period === 'weekly') { const { year, week } = isoWeek(at); return `${year}-W${String(week).padStart(2, '0')}`; }
  return at.toISOString().slice(0, 7);
}

const KEY = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?|-W(\d{2}))$/;

/** When a period starts (inclusive), from its key. Throws on a malformed key. */
export function periodStart(key: string): Date {
  const m = KEY.exec(key);
  if (!m) throw new Error(`Not a period key: ${key}`);
  const year = Number(m[1]);
  if (m[4]) {                                          // ISO week: Monday of week N
    const jan4 = new Date(Date.UTC(year, 0, 4));       // always in week 1
    const monday1 = jan4.getTime() - ((jan4.getUTCDay() || 7) - 1) * DAY_MS;
    return new Date(monday1 + (Number(m[4]) - 1) * 7 * DAY_MS);
  }
  if (m[3]) return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3])));
  return new Date(Date.UTC(year, Number(m[2]) - 1, 1));
}

/** When a period ends (exclusive): the start of the next one. */
export function periodEnd(key: string): Date {
  const m = KEY.exec(key);
  if (!m) throw new Error(`Not a period key: ${key}`);
  const start = periodStart(key);
  if (m[4]) return new Date(start.getTime() + 7 * DAY_MS);
  if (m[3]) return new Date(start.getTime() + DAY_MS);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
}

/** The period a key belongs to, from its shape. */
export function periodOf(key: string): Period {
  const m = KEY.exec(key);
  if (!m) throw new Error(`Not a period key: ${key}`);
  return m[4] ? 'weekly' : m[3] ? 'daily' : 'monthly';
}

/** Whole days left in the period at `at` (0 on its last day). */
export function daysLeft(key: string, at: Date = new Date()): number {
  return Math.max(0, Math.floor((periodEnd(key).getTime() - at.getTime()) / DAY_MS));
}

/** "Resets in 3 days", "Resets tomorrow", "Resets at midnight UTC", for the UI. */
export function resetsIn(key: string, at: Date = new Date()): string {
  const n = daysLeft(key, at);
  return n === 0 ? 'Resets at midnight UTC' : n === 1 ? 'Resets tomorrow' : `Resets in ${n} days`;
}
