// Period keys and boundaries agree with the gateway's UTC days, ISO weeks and calendar months.
import { describe, expect, it } from 'vitest';
import { daysLeft, periodEnd, periodKey, periodOf, periodStart, resetsIn } from '../../src/shared/periods.js';

const at = (s: string) => new Date(s);

describe('periodKey', () => {
  it('names the month, the ISO week and the day in UTC', () => {
    const d = at('2026-12-03T23:30:00Z');
    expect(periodKey('monthly', d)).toBe('2026-12');
    expect(periodKey('weekly', d)).toBe('2026-W49');
    expect(periodKey('daily', d)).toBe('2026-12-03');
  });
  it('uses UTC, not local time, at the day boundary', () => {
    expect(periodKey('daily', at('2026-12-03T00:00:00Z'))).toBe('2026-12-03');
    expect(periodKey('daily', at('2026-12-02T23:59:59Z'))).toBe('2026-12-02');
  });
  it('puts the first days of January in the previous ISO year when they fall before the first Thursday', () => {
    expect(periodKey('weekly', at('2027-01-01T12:00:00Z'))).toBe('2026-W53');  // Friday 1 Jan 2027
    expect(periodKey('weekly', at('2027-01-04T12:00:00Z'))).toBe('2027-W01');  // Monday
    expect(periodKey('weekly', at('2024-12-30T12:00:00Z'))).toBe('2025-W01');  // Monday 30 Dec 2024 starts 2025-W01
  });
  it('starts weeks on Monday', () => {
    expect(periodKey('weekly', at('2026-11-29T12:00:00Z'))).toBe('2026-W48');  // Sunday
    expect(periodKey('weekly', at('2026-11-30T00:00:00Z'))).toBe('2026-W49');  // Monday
  });
});

describe('periodStart / periodEnd', () => {
  it('month: first of the month to the first of the next, across a year end', () => {
    expect(periodStart('2026-12').toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(periodEnd('2026-12').toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
  it('month: February in a leap year', () => {
    expect(periodEnd('2028-02').toISOString()).toBe('2028-03-01T00:00:00.000Z');
    expect(daysLeft('2028-02', at('2028-02-01T00:00:00Z'))).toBe(29);
  });
  it('week: Monday 00:00 to the next Monday', () => {
    expect(periodStart('2026-W49').toISOString()).toBe('2026-11-30T00:00:00.000Z');
    expect(periodEnd('2026-W49').toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(periodStart('2025-W01').toISOString()).toBe('2024-12-30T00:00:00.000Z');
  });
  it('day: midnight to midnight', () => {
    expect(periodStart('2026-12-03').toISOString()).toBe('2026-12-03T00:00:00.000Z');
    expect(periodEnd('2026-12-03').toISOString()).toBe('2026-12-04T00:00:00.000Z');
  });
  it('round-trips: the start of a key is in that key, the end is in the next', () => {
    for (const [p, k] of [['monthly', '2026-12'], ['weekly', '2026-W53'], ['daily', '2026-02-28']] as const) {
      expect(periodKey(p, periodStart(k))).toBe(k);
      expect(periodKey(p, periodEnd(k))).not.toBe(k);
      expect(periodKey(p, new Date(periodEnd(k).getTime() - 1))).toBe(k);
    }
  });
  it('refuses a malformed key', () => {
    expect(() => periodStart('2026')).toThrow();
    expect(() => periodEnd('2026-1')).toThrow();
    expect(() => periodOf('W49')).toThrow();
  });
});

describe('periodOf, daysLeft, resetsIn', () => {
  it('reads the period from the key shape', () => {
    expect(periodOf('2026-12')).toBe('monthly');
    expect(periodOf('2026-W49')).toBe('weekly');
    expect(periodOf('2026-12-03')).toBe('daily');
  });
  it('counts whole days left and words it', () => {
    expect(daysLeft('2026-12', at('2026-12-28T10:00:00Z'))).toBe(3);
    expect(resetsIn('2026-12', at('2026-12-28T10:00:00Z'))).toBe('Resets in 3 days');
    expect(resetsIn('2026-12', at('2026-12-30T10:00:00Z'))).toBe('Resets tomorrow');
    expect(resetsIn('2026-12', at('2026-12-31T10:00:00Z'))).toBe('Resets at midnight UTC');
    expect(daysLeft('2026-12', at('2027-01-01T00:00:00Z'))).toBe(0);
  });
});
