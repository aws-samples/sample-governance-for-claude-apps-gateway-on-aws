import { afterEach, describe, expect, test, vi } from 'vitest';
import { ago, fmtCompact, fmtInt, fmtMs, fmtPct, fmtUsd, short } from '@/lib/format';

describe('fmtCompact', () => {
  test('compacts millions to one decimal', () => expect(fmtCompact(66266543)).toBe('66.3M'));
  test('leaves small numbers alone', () => expect(fmtCompact(530)).toBe('530'));
  test('null → dash', () => expect(fmtCompact(null)).toBe('—'));
});

describe('fmtUsd', () => {
  test('two decimals by default', () => expect(fmtUsd(77.9647128)).toBe('$77.96'));
  test('null → dash', () => expect(fmtUsd(null)).toBe('—'));
  test('custom digits', () => expect(fmtUsd(5, 3)).toBe('$5.000'));
  test('thousands separators (six-figure fleet totals)', () => { expect(fmtUsd(131927.4812)).toBe('$131,927.48'); expect(fmtUsd(1500, 0)).toBe('$1,500'); expect(fmtUsd(-1234.5)).toBe('$-1,234.50'); });
});

describe('fmtPct', () => {
  test('4 of 530 → 0.8%', () => expect(fmtPct(4, 530)).toBe('0.8%'));
  test('zero denominator → dash', () => expect(fmtPct(1, 0)).toBe('—'));
});

describe('fmtInt / fmtMs', () => {
  test('groups thousands', () => expect(fmtInt(1234567)).toBe('1,234,567'));
  test('≥ 1000 ms → seconds with two decimals', () => expect(fmtMs(1813.9)).toBe('1.81 s'));
  test('< 1000 ms → rounded ms', () => expect(fmtMs(559)).toBe('559 ms'));
});

describe('ago', () => {
  afterEach(() => vi.useRealTimers());
  test('relative buckets with a faked clock', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 9, 3, 20, 30), toFake: ['Date'] });
    expect(ago('2026-10-03T20:29:30Z')).toBe('30s ago');
    expect(ago('2026-10-03T18:30:00Z')).toBe('2h ago');
    expect(ago('2026-09-30T20:30:00Z')).toBe('3d ago');
  });
  test('null → dash', () => expect(ago(null)).toBe('—'));
});

describe('short', () => {
  test('truncates with an ellipsis', () => expect(short('abcdefghijklmnop', 12)).toBe('abcdefghijkl…'));
  test('short strings pass through', () => expect(short('abc', 12)).toBe('abc'));
});
