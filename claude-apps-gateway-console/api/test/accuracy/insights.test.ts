// Platform › Insights: reading the native switches out of a config, applying them, and the
// state each one is in (saved vs running vs data arriving).
import { describe, expect, it } from 'vitest';
import { applyInsights, readInsights, CONTENT_ENV } from '../../src/shared/insights.js';
import { settingState } from '../../src/routes/insights.js';
import type { RawPolicy, RawTelemetry } from '../../src/shared/policyEdit.js';

const T: RawTelemetry = { forward_to: [{ url: 'http://localhost:4318', metrics: true }] };
const base = (over: Partial<RawPolicy> = {}): RawPolicy => ({ match: {}, cli: { availableModels: ['claude-haiku-4-5'] }, desktop: { chatTabEnabled: true }, ...over });
const eng: RawPolicy = { name: 'Engineering', match: { groups: ['eng'] }, cli: { env: { OTEL_METRICS_INCLUDE_VERSION: 'false' } }, desktop: { otlpDesktopLogLevel: 'off' } };
const arriving = (o: Partial<{ total: number; withClient: number; withRepo: number; desktop: number }> = {}) => ({ total: 0, byEvent: {}, people: 0, last: null, withClient: 0, withRepo: 0, desktop: 0, ...o });

describe('reading the switches', () => {
  it('reads defaults as off, Desktop at error, and names the group policies that set a key another way', () => {
    const r = readInsights(T, [eng, base()]);
    expect(r.values).toEqual({ events: false, clientNames: false, repositories: false, desktopEvents: 'error', contentLocked: false });
    expect(r.blocked).toEqual({});
    expect(r.overrides).toEqual([
      { setting: 'clientNames', policy: 'Engineering', key: 'env.OTEL_METRICS_INCLUDE_VERSION', value: 'false' },
      { setting: 'desktopEvents', policy: 'Engineering', key: 'desktop.otlpDesktopLogLevel', value: 'off' },
    ]);
  });
  it('says why a switch can\'t be set: no collector destination, no Everyone policy, no desktop block', () => {
    expect(readInsights({ forward_to: [{ url: 'https://otel.example.com' }] }, [base()]).blocked.events).toMatch(/no telemetry destination for the collector/);
    expect(readInsights(T, [eng]).blocked).toMatchObject({ clientNames: expect.stringMatching(/no Everyone \(base\) policy/), desktopEvents: expect.any(String) });
    expect(readInsights(T, [base({ desktop: undefined })]).blocked.desktopEvents).toMatch(/no desktop block/);
  });
  it('finds content capture turned on anywhere', () => {
    const r = readInsights(T, [{ ...eng, cli: { env: { OTEL_LOG_USER_PROMPTS: '1' } }, desktop: { otlpContentCapture: ['userPrompts'] } }, base()]);
    expect(r.contentOn).toEqual([{ policy: 'Engineering', key: 'env.OTEL_LOG_USER_PROMPTS' }, { policy: 'Engineering', key: 'desktop.otlpContentCapture' }]);
  });
});
describe('applying the switches', () => {
  it('events on: logs on the collector destination only, and the content switches at "0"', () => {
    const t2: RawTelemetry = { forward_to: [...T.forward_to, { url: 'https://otel.example.com', metrics: true }] };
    const x = applyInsights(t2, [eng, base()], { events: true });
    expect(x.telemetry.forward_to).toEqual([{ url: 'http://localhost:4318', metrics: true, logs: true }, { url: 'https://otel.example.com', metrics: true }]);
    expect(x.policies[1].cli!.env).toEqual(Object.fromEntries(CONTENT_ENV.map((k) => [k, '0'])));
    expect(x.policies[0]).toBe(eng); // group policies untouched
    expect(readInsights(x.telemetry, x.policies).values).toMatchObject({ events: true, contentLocked: true });
  });
  it('client names, repositories and Desktop level, on and off, keep every other key', () => {
    let x = applyInsights(T, [base()], { clientNames: true, repositories: true, desktopEvents: 'info' });
    expect(x.policies[0]).toEqual({ match: {}, cli: { availableModels: ['claude-haiku-4-5'], env: { OTEL_METRICS_INCLUDE_ENTRYPOINT: 'true', OTEL_METRICS_INCLUDE_VERSION: 'true', OTEL_METRICS_INCLUDE_REPOSITORY: 'true' } }, desktop: { chatTabEnabled: true, otlpDesktopLogLevel: 'info' } });
    x = applyInsights(x.telemetry, x.policies, { clientNames: false, repositories: false, desktopEvents: 'error' });
    expect(x.policies[0]).toEqual(base());
  });
  it('never adds a desktop block (that would opt every policy into Claude Desktop)', () => {
    expect(applyInsights(T, [base({ desktop: undefined })], { desktopEvents: 'info' }).policies[0].desktop).toBeUndefined();
  });
});
describe('state of each switch', () => {
  const off = readInsights(T, [base()]);
  const on = readInsights(applyInsights(T, [base()], { events: true, clientNames: true }).telemetry, applyInsights(T, [base()], { events: true, clientNames: true }).policies);
  it('off, saved (not deployed), waiting (deployed, nothing yet), on (data arriving), turning off', () => {
    expect(settingState('events', off, off, null)).toBe('off');
    expect(settingState('events', on, off, null)).toBe('saved');
    expect(settingState('events', on, on, arriving())).toBe('waiting');
    expect(settingState('events', on, on, arriving({ total: 3 }))).toBe('on');
    expect(settingState('events', off, on, arriving({ total: 3 }))).toBe('turningOff');
  });
  it('client names are on only when events carry an entry point; no running config reads as the saved one', () => {
    expect(settingState('clientNames', on, on, arriving({ total: 3 }))).toBe('waiting');
    expect(settingState('clientNames', on, on, arriving({ total: 3, withClient: 2 }))).toBe('on');
    expect(settingState('clientNames', on, null, arriving({ total: 3, withClient: 2 }))).toBe('on');
  });
  it('a changed Desktop level is saved until it runs', () => {
    const x = applyInsights(T, [base()], { events: true, desktopEvents: 'info' });
    const info = readInsights(x.telemetry, x.policies);
    expect(settingState('desktopEvents', info, on, arriving({ total: 3, desktop: 1 }))).toBe('saved');
    expect(settingState('desktopEvents', info, info, arriving({ total: 3, desktop: 1 }))).toBe('on');
  });
});
