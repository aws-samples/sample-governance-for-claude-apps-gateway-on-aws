// Floating layers never get cut: a menu at the right edge opens leftward, near the bottom it
// opens upward, a short window limits its height, and it always stays 8 px inside the window.
import { describe, expect, test } from 'vitest';
import { place } from '@/lib/floating';

const view = { width: 1280, height: 800 };
const at = (left: number, top: number, w = 28, h = 28) => ({ left, top, right: left + w, bottom: top + h });

describe('place', () => {
  test('room on both sides: lines up with the trigger\'s left edge, below it', () => {
    expect(place(at(100, 100), { width: 240, height: 120 }, view)).toEqual({ top: 132, left: 100, maxHeight: 800 - 128 - 4 - 8, side: 'below' });
  });
  test('trigger in a table\'s last column: a start-aligned menu flips to end-aligned instead of running off the screen', () => {
    const p = place(at(1230, 300), { width: 240, height: 120 }, view);
    expect(p.left).toBe(1230 + 28 - 240);
    expect(p.left + 240).toBeLessThanOrEqual(view.width - 8);
  });
  test('end-aligned when asked, start-aligned when that would cross the left edge', () => {
    expect(place(at(600, 100), { width: 240, height: 120 }, view, 'end').left).toBe(628 - 240);
    expect(place(at(20, 100), { width: 240, height: 120 }, view, 'end').left).toBe(20);
  });
  test('near the bottom: opens upward when there is more room above', () => {
    const p = place(at(100, 740), { width: 240, height: 200 }, view);
    expect(p.side).toBe('above');
    expect(p.top).toBe(740 - 4 - 200);
  });
  test('taller than the room: limited to the room (it scrolls inside), still inside the window', () => {
    const p = place(at(100, 60), { width: 240, height: 2000 }, view);
    expect(p.side).toBe('below');
    expect(p.maxHeight).toBe(800 - 88 - 4 - 8);
    expect(p.top + Math.min(2000, p.maxHeight)).toBeLessThanOrEqual(view.height - 8);
  });
  test('wider than the window: pinned 8 px from the left', () => {
    expect(place(at(300, 100), { width: 2000, height: 100 }, { width: 600, height: 800 }).left).toBe(8);
  });
});
