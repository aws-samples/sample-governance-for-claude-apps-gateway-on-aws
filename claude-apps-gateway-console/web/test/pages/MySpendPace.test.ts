// My spend's pace figures (pages/me/pace.ts) and the cap suggestions (pages/me/RequestCard.tsx).
import { describe, expect, test } from 'vitest';
import { paceOf } from '@/pages/me/pace';
import { chars, clipChars, suggestions } from '@/pages/me/RequestCard';

const NOV = ['2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'] as const;
const at = (iso: string) => Date.parse(iso);

describe('paceOf', () => {
  test('halfway through the month: the daily average, where it ends the month, and when it reaches the cap', () => {
    const p = paceOf(30, 50, ...NOV, at('2026-11-16T00:00:00Z'))!;
    expect(p.daysTotal).toBe(30);
    expect(p.daysElapsed).toBe(15);
    expect(p.monthShare).toBe(0.5);
    expect(p.dailyUsd).toBe(2);
    expect(p.projectedUsd).toBe(60);
    expect(p.reachesCapAt).toBe('2026-11-26T00:00:00.000Z');
  });
  test('no reach date when the average stays under the cap, or the cap is already reached, or there is no cap', () => {
    expect(paceOf(10, 50, ...NOV, at('2026-11-16T00:00:00Z'))!.reachesCapAt).toBeNull();
    expect(paceOf(50, 50, ...NOV, at('2026-11-16T00:00:00Z'))!.reachesCapAt).toBeNull();
    expect(paceOf(30, null, ...NOV, at('2026-11-16T00:00:00Z'))!.reachesCapAt).toBeNull();
  });
  test('too early in the month for a projection; the average is over at least one day', () => {
    const p = paceOf(4, 50, ...NOV, at('2026-11-01T12:00:00Z'))!;
    expect(p.dailyUsd).toBe(4);
    expect(p.projectedUsd).toBeNull();
    expect(p.reachesCapAt).toBeNull();
  });
  test('after the period it holds at the end; a bad period gives nothing', () => {
    const p = paceOf(45, 50, ...NOV, at('2026-12-03T00:00:00Z'))!;
    expect(p.monthShare).toBe(1);
    expect(p.projectedUsd).toBe(45);
    expect(paceOf(1, 50, NOV[1], NOV[0])).toBeNull();
  });
});

describe('suggestions', () => {
  test('1.5×, 2× and 3× the cap, rounded to amounts that read well', () => {
    expect(suggestions(50, 100_000)).toEqual([{ usd: 75, label: '1.5×' }, { usd: 100, label: '2×' }, { usd: 150, label: '3×' }]);
    expect(suggestions(333, 100_000).map((s) => s.usd)).toEqual([500, 700, 1000])   // 666 rounds up to the $50 step;
  });
  test('from no cap at all, fixed amounts; never above the maximum', () => {
    expect(suggestions(0, 100_000).map((s) => s.usd)).toEqual([25, 50, 100]);
    expect(suggestions(50, 120).map((s) => s.usd)).toEqual([75, 100]);
  });
});
// The justification counter counts as the API does: an emoji is one character.
describe('chars and clipChars', () => {
  test('an emoji counts once, and clipping never cuts one in half', () => {
    expect(chars('😀'.repeat(10))).toBe(10);
    expect(chars('abc')).toBe(3);
    expect(clipChars('😀'.repeat(501), 500)).toBe('😀'.repeat(500));
    expect(clipChars('short', 500)).toBe('short');
  });
});
