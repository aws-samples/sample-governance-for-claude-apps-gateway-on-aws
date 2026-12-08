import { describe, expect, test } from 'vitest';
import { MODEL_FALLBACK, modelColor } from '@/lib/colors';

describe('modelColor', () => {
  test('known families get their fixed Ink hue', () => {
    expect(modelColor('claude-opus-5-5')).toBe('#4C6EF5');
    expect(modelColor('claude-opus-5')).toBe('#1098AD');
    expect(modelColor('claude-fable-5')).toBe('#845EF7');
    expect(modelColor('claude-haiku-4-5')).toBe('#74819A');
  });
  test('matches by regex, not equality (Bedrock profile ids)', () => {
    expect(modelColor('us.anthropic.claude-opus-5-5-20260301')).toBe('#4C6EF5');
  });
  test('unknown ids hash into MODEL_FALLBACK and are stable', () => {
    const a = modelColor('mystery-model');
    expect(MODEL_FALLBACK).toContain(a);
    expect(modelColor('mystery-model')).toBe(a);
    const b = modelColor('another-unknown');
    expect(MODEL_FALLBACK).toContain(b);
    expect(modelColor('another-unknown')).toBe(b);
  });
});
