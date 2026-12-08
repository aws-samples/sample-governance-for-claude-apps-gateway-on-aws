import { describe, expect, test } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { RANGES, rangeHours, useRange } from '@/lib/range';

const wrapperAt = (route: string) => ({ children }: { children: ReactNode }) => createElement(MemoryRouter, { initialEntries: [route] }, children);

describe('RANGES / rangeHours', () => {
  test('five ranges in order', () => expect([...RANGES]).toEqual(['1h', '6h', '24h', '7d', '30d']));
  test('hours per range', () => {
    expect(rangeHours('7d')).toBe(168);
    expect(rangeHours('30d')).toBe(720);
    expect(rangeHours('1h')).toBe(1);
  });
});

describe('useRange', () => {
  test('reads ?range=7d', () => {
    const { result } = renderHook(() => useRange(), { wrapper: wrapperAt('/x?range=7d') });
    expect(result.current.range).toBe('7d');
  });
  test('unknown value falls back to 24h', () => {
    const { result } = renderHook(() => useRange(), { wrapper: wrapperAt('/x?range=nope') });
    expect(result.current.range).toBe('24h');
  });
  test('no param → 24h', () => {
    const { result } = renderHook(() => useRange(), { wrapper: wrapperAt('/x') });
    expect(result.current.range).toBe('24h');
  });
  test('setRange updates the URL and the hook', () => {
    const { result } = renderHook(() => useRange(), { wrapper: wrapperAt('/x?range=7d') });
    act(() => result.current.setRange('1h'));
    expect(result.current.range).toBe('1h');
  });
});
