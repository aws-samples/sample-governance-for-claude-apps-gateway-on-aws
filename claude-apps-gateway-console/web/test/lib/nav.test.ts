import { describe, expect, test } from 'vitest';
import { keepRange, OVERVIEW, resolveNav, SECTIONS } from '@/shell/nav';

describe('resolveNav', () => {
  test('detail route resolves to its sub-page with isDetail', () => {
    const m = resolveNav('/access/people/abc');
    expect(m.page.to).toBe('/access/people');
    expect(m.isDetail).toBe(true);
    expect(m.section?.id).toBe('access');
  });
  test('exact sub-page is not a detail', () => {
    const m = resolveNav('/spend/usage');
    expect(m.page.to).toBe('/spend/usage');
    expect(m.isDetail).toBe(false);
  });
  test('/ → OVERVIEW', () => expect(resolveNav('/').page).toBe(OVERVIEW));
  test('unknown → OVERVIEW', () => expect(resolveNav('/nope').page).toBe(OVERVIEW));
});

describe('keepRange', () => {
  test('carries only ?range=', () => expect(keepRange('/spend/usage', '?range=7d&foo=1')).toBe('/spend/usage?range=7d'));
  test('keeps the hash last', () => expect(keepRange('/a#x', '?range=7d')).toBe('/a?range=7d#x'));
  test('does not override an explicit range', () => expect(keepRange('/a?range=1h', '?range=7d')).toBe('/a?range=1h'));
  test('no range in search → unchanged', () => expect(keepRange('/a', '?foo=1')).toBe('/a'));
});

describe('SECTIONS', () => {
  test('five sections, 20 sub-pages (2 + 5 + 3 + 5 + 5), one of them behind a feature', () => {
    expect(SECTIONS.length).toBe(5);
    expect(SECTIONS.map((s) => s.pages.length)).toEqual([2, 5, 3, 5, 5]);
    expect(SECTIONS.reduce((n, s) => n + s.pages.length, 0)).toBe(20);
    // Spend › Requests shows only when the API serves spend cap requests (GET /me quotaRequests).
    expect(SECTIONS.flatMap((s) => s.pages).filter((p) => p.requires).map((p) => [p.to, p.requires])).toEqual([['/spend/requests', 'quotaRequests']]);
    // 2026-12-01: "Cap requests", since "Requests" is model calls everywhere else.
    expect(SECTIONS.flatMap((s) => s.pages).find((p) => p.to === '/spend/requests')?.label).toBe('Cap requests');
  });
});
