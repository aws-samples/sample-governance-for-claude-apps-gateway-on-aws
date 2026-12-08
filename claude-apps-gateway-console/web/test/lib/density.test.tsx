// Compact tables: a remembered display preference on <html>, like the theme.
import { afterEach, describe, expect, test } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { initialDensity, useDensity } from '@/lib/density';

afterEach(() => { localStorage.clear(); document.documentElement.classList.remove('compact'); window.history.replaceState(null, '', '/'); });
describe('density', () => {
  test('comfortable by default; Compact puts the class on <html> and is remembered', () => {
    const { result } = renderHook(() => useDensity());
    expect(result.current[0]).toBe('comfortable');
    expect(document.documentElement.classList.contains('compact')).toBe(false);
    act(() => result.current[1]('compact'));
    expect(document.documentElement.classList.contains('compact')).toBe(true);
    expect(localStorage.getItem('console.density')).toBe('compact');
    expect(initialDensity()).toBe('compact');
    act(() => result.current[1]('comfortable'));
    expect(document.documentElement.classList.contains('compact')).toBe(false);
  });
  test('?density= wins once', () => {
    localStorage.setItem('console.density', 'compact');
    window.history.replaceState(null, '', '/?density=comfortable');
    expect(initialDensity()).toBe('comfortable');
  });
});
