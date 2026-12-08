import { describe, expect, test } from 'vitest';
import { fillGaps, tsLabel, xTicks, zeroFill } from '@/components/charts';

/** Insights-format label 'YYYY-MM-DD HH:MM:SS.mmm' (UTC). */
const ins = (ms: number) => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
const H = 3_600_000;
const T0 = Date.UTC(2026, 9, 1, 0, 0, 0);

describe('zeroFill', () => {
  test('sorts by t and fills missing keys with 0', () => {
    const out = zeroFill([{ t: '2026-10-02T00:00:00.000Z', a: 1 }, { t: '2026-10-01T00:00:00.000Z', b: 2 }], ['a', 'b']);
    expect(out.map((r) => r.t)).toEqual(['2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z']);
    for (const row of out) { expect(typeof row.a).toBe('number'); expect(typeof row.b).toBe('number'); }
    expect(out[0]).toMatchObject({ a: 0, b: 2 });
    expect(out[1]).toMatchObject({ a: 1, b: 0 });
  });
});

describe('fillGaps', () => {
  test('inserts the missing 1h buckets with 0 for listed keys (Insights label format preserved)', () => {
    const data = [{ t: ins(T0), n: 1, p50: 5 }, { t: ins(T0 + H), n: 2, p50: 6 }, { t: ins(T0 + 4 * H), n: 3, p50: 7 }];
    const out = fillGaps(data, ['n']);
    expect(out).toHaveLength(5);
    expect(out.map((r) => r.t)).toEqual([0, 1, 2, 3, 4].map((i) => ins(T0 + i * H)));
    expect(out[2]).toMatchObject({ n: 0 });
    expect(out[3]).toMatchObject({ n: 0 });
    expect(out[2].t).not.toContain('T');
    expect((out[2] as { p50?: number }).p50).toBeUndefined();
    expect(out[4]).toBe(data[2]);
  });
  test('ISO input → inserted labels are ISO', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const out = fillGaps([{ t: iso(T0), n: 1 }, { t: iso(T0 + H), n: 1 }, { t: iso(T0 + 3 * H), n: 1 }], ['n']);
    expect(out).toHaveLength(4);
    expect(out[2].t).toBe(iso(T0 + 2 * H));
  });
  test('fewer than 3 points → same reference', () => {
    const data = [{ t: ins(T0), n: 1 }, { t: ins(T0 + 5 * H), n: 1 }];
    expect(fillGaps(data, ['n'])).toBe(data);
  });
  test('points closer than 60 s → unchanged', () => {
    const data = [{ t: ins(T0), n: 1 }, { t: ins(T0 + 30_000), n: 1 }, { t: ins(T0 + 5 * H), n: 1 }];
    expect(fillGaps(data, ['n'])).toBe(data);
  });
});

describe('xTicks', () => {
  const grid = (from: number, step: number, count: number) => Array.from({ length: count }, (_, i) => ({ t: ins(from + i * step) }));
  test('24h at 15-min steps → ticks only at round hours divisible by 3, HH:MM labels', () => {
    const { ticks, fmt } = xTicks(grid(T0, 15 * 60_000, 96), 24);
    expect(ticks).toHaveLength(8);
    for (const t of ticks) { const d = new Date(t.replace(' ', 'T') + 'Z'); expect(d.getUTCMinutes()).toBe(0); expect(d.getUTCHours() % 3).toBe(0); }
    expect(fmt(ticks[1])).toBe('03:00');
    expect(fmt(ticks[0])).toMatch(/^\d{2}:\d{2}$/);
  });
  test('7d at 1h steps spanning 3 midnights → exactly the midnights, MM-DD labels', () => {
    const start = T0 + 12 * H; // noon 10-01 → runs past 10-02, 10-03, 10-04 midnights
    const { ticks, fmt } = xTicks(grid(start, H, 3 * 24), 168);
    expect(ticks).toEqual([ins(T0 + 24 * H), ins(T0 + 48 * H), ins(T0 + 72 * H)]);
    expect(fmt(ticks[0])).toBe('10-02');
    expect(fmt(ticks[0])).toMatch(/^\d{2}-\d{2}$/);
  });
  test('7d but data spans fewer than 2 midnights → 6-hour grid with MM-DD HH:MM labels', () => {
    const { ticks, fmt } = xTicks(grid(T0 + 2 * H, H, 9), 168);
    expect(ticks).toEqual([ins(T0 + 6 * H)]);
    expect(fmt(ticks[0])).toBe('10-01 06:00');
    expect(fmt(ticks[0])).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
  });
  test('6h data → every round hour', () => {
    const { ticks, fmt } = xTicks(grid(T0, 15 * 60_000, 24), 6);
    expect(ticks).toEqual([0, 1, 2, 3, 4, 5].map((i) => ins(T0 + i * H)));
    expect(fmt(ticks[5])).toBe('05:00');
  });
});

test('tsLabel renders HH:MM from an Insights timestamp', () => {
  expect(tsLabel('2026-10-01 02:00:00.000')).toBe('02:00');
  expect(tsLabel('2026-10-01T02:30:00.000Z')).toBe('02:30');
});
