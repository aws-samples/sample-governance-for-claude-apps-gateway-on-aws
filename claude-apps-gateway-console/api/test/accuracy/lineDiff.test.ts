// Properties of core/history.ts lineDiff: identical → no +/−, single insert/delete → exactly one marker with the right
// line number, secrets are redacted on BOTH sides before diffing (so a rotated secret is not a visible change) while
// ${ENV} references stay verbatim; and the counts agree with the recorded /config/diff fixture.
import { describe, it, expect } from 'vitest';
import { lineDiff } from '../../src/core/history.js';
import { loadResponse } from '../harness/fixtures.js';

const BASE = ['listen:', '  port: 8080', 'oidc:', '  issuer: https://idp.test', '  client_id: abc', '  client_secret: ${OIDC_SECRET}', 'policies:', '  - name: base'].join('\n');
const count = (d: ReturnType<typeof lineDiff>, t: ' ' | '+' | '-') => d.filter((l) => l.t === t).length;

describe('lineDiff', () => {
  it('identical texts → every line unchanged with matching line numbers', () => {
    const d = lineDiff(BASE, BASE);
    expect(d).toHaveLength(BASE.split('\n').length);
    expect(count(d, '+')).toBe(0); expect(count(d, '-')).toBe(0);
    d.forEach((l, i) => { expect(l.t).toBe(' '); expect(l.an).toBe(i + 1); expect(l.bn).toBe(i + 1); });
  });
  it('one inserted line → exactly one "+" carrying its b-side number, zero "−"', () => {
    const lines = BASE.split('\n'); lines.splice(4, 0, '  scopes: [openid, email]');
    const d = lineDiff(BASE, lines.join('\n'));
    expect(count(d, '+')).toBe(1); expect(count(d, '-')).toBe(0);
    const plus = d.find((l) => l.t === '+')!;
    expect(plus).toEqual({ t: '+', l: '  scopes: [openid, email]', bn: 5 });
    expect(d.filter((l) => l.t === ' ')).toHaveLength(lines.length - 1);
  });
  it('one deleted line → exactly one "−" carrying its a-side number, zero "+"', () => {
    const lines = BASE.split('\n'); const [removed] = lines.splice(1, 1);
    const d = lineDiff(BASE, lines.join('\n'));
    expect(count(d, '-')).toBe(1); expect(count(d, '+')).toBe(0);
    expect(d.find((l) => l.t === '-')).toEqual({ t: '-', l: removed, an: 2 });
  });
  it('a changed literal secret is redacted on both sides and does not show as a change', () => {
    const a = BASE.replace('client_secret: ${OIDC_SECRET}', 'client_secret: abc'), b = BASE.replace('client_secret: ${OIDC_SECRET}', 'client_secret: xyz');
    const d = lineDiff(a, b);
    expect(count(d, '+')).toBe(0); expect(count(d, '-')).toBe(0);
    const secret = d.find((l) => l.l.includes('client_secret'))!;
    expect(secret).toMatchObject({ t: ' ', l: '  client_secret: <redacted>' });
    expect(d.some((l) => l.l.includes('abc') && l.l.includes('client_secret'))).toBe(false);
    expect(d.some((l) => l.l.includes('xyz'))).toBe(false);
  });
  it('${ENV} references are kept verbatim', () => {
    const d = lineDiff(BASE, BASE);
    expect(d.find((l) => l.l.includes('client_secret'))!.l).toBe('  client_secret: ${OIDC_SECRET}');
    const changed = lineDiff(BASE, BASE.replace('${OIDC_SECRET}', '${OIDC_SECRET_V2}'));
    expect(count(changed, '+')).toBe(1); expect(count(changed, '-')).toBe(1);
    expect(changed.find((l) => l.t === '+')!.l).toBe('  client_secret: ${OIDC_SECRET_V2}');
  });
  it('a real change is reported once with both sides', () => {
    const d = lineDiff(BASE, BASE.replace('port: 8080', 'port: 9090'));
    expect(count(d, '+')).toBe(1); expect(count(d, '-')).toBe(1);
    expect(d.find((l) => l.t === '-')!.l).toBe('  port: 8080'); expect(d.find((l) => l.t === '+')!.l).toBe('  port: 9090');
  });
  it('reproduces the added/removed counts of the recorded /config/diff fixture from its own sides', () => {
    const fx = loadResponse('config_diff') as { added: number; removed: number; lines: Array<{ t: ' ' | '+' | '-'; l: string }> };
    const a = fx.lines.filter((l) => l.t !== '+').map((l) => l.l).join('\n');
    const b = fx.lines.filter((l) => l.t !== '-').map((l) => l.l).join('\n');
    const d = lineDiff(a, b);
    expect(count(d, '+')).toBe(fx.added); expect(count(d, '-')).toBe(fx.removed);
    expect(fx.added + fx.removed).toBeGreaterThan(0);
  });
});
