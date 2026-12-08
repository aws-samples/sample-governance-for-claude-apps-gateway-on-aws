// Which cap applies (gateway precedence per period): own cap > lowest group cap (or highest with
// group_limit_mode: max) > organization > none.
import { describe, expect, it } from 'vitest';
import { capResolver, capWords, inScope, resolveCap, withCap, type Cap, type Resolved } from '../../src/shared/caps.js';

const caps: Cap[] = [
  { scope: { type: 'organization' }, period: 'monthly', amountUsd: 100 },
  { scope: { type: 'rbac_group', rbac_group_id: 'gw-test' }, period: 'monthly', amountUsd: 500 },
  { scope: { type: 'rbac_group', rbac_group_id: 'nurses' }, period: 'monthly', amountUsd: 50 },
  { scope: { type: 'user', user_id: 'sub-own' }, period: 'monthly', amountUsd: 5 },
  { scope: { type: 'rbac_group', rbac_group_id: 'gw-test' }, period: 'weekly', amountUsd: 20 },
];
describe('resolveCap', () => {
  it('own > lowest group > organization > none, per period', () => {
    expect(resolveCap({ sub: 'sub-own', groups: ['gw-test'] }, 'monthly', caps)).toEqual({ amountUsd: 5, source: { type: 'user' } });
    expect(resolveCap({ sub: 'x', groups: ['gw-test', 'nurses'] }, 'monthly', caps)).toEqual({ amountUsd: 50, source: { type: 'rbac_group', group: 'nurses' } });
    expect(resolveCap({ sub: 'x', groups: ['gw-test', 'nurses'] }, 'monthly', caps, 'max')).toEqual({ amountUsd: 500, source: { type: 'rbac_group', group: 'gw-test' } });
    expect(resolveCap({ sub: 'x', groups: [] }, 'monthly', caps)).toEqual({ amountUsd: 100, source: { type: 'organization' } });
    expect(resolveCap({ sub: 'x', groups: [] }, 'daily', caps)).toEqual({ amountUsd: null, source: null });
    expect(resolveCap({ sub: 'x', groups: ['gw-test'] }, 'weekly', caps).amountUsd).toBe(20);
  });
  it('withCap upserts or removes one (scope, period); inScope says who a scope reaches', () => {
    const next = withCap(caps, { type: 'rbac_group', rbac_group_id: 'gw-test' }, 'monthly', 40, false);
    expect(next.filter((c) => c.scope.rbac_group_id === 'gw-test' && c.period === 'monthly')).toEqual([{ scope: { type: 'rbac_group', rbac_group_id: 'gw-test' }, period: 'monthly', amountUsd: 40 }]);
    expect(resolveCap({ sub: 'x', groups: ['gw-test', 'nurses'] }, 'monthly', next).amountUsd).toBe(40);
    const gone = withCap(caps, { type: 'organization' }, 'monthly', null, true);
    expect(resolveCap({ sub: 'x', groups: [] }, 'monthly', gone).source).toBeNull();
    expect(inScope({ sub: 'a', groups: ['g'] }, { type: 'rbac_group', rbac_group_id: 'g' })).toBe(true);
    expect(inScope({ sub: 'a', groups: [] }, { type: 'user', user_id: 'b' })).toBe(false);
    expect(capWords({ amountUsd: 500, source: { type: 'rbac_group', group: 'gw-test' } }, 'monthly')).toBe('$500.00 monthly (group gw-test)');
  });
});

// capResolver indexes the caps once (a preview for everyone at 5,000 people × 3,629 caps was ~1 s of CPU with a pass
// over every cap per person). It must answer exactly what the one-person rule did, ties and unlimited included.
describe('capResolver = resolveCap, for many people', () => {
  /** The rule as it was written before the index (kept here as the reference). */
  const reference = (person: { sub: string; groups: string[] }, period: string, all: Cap[], mode: 'min' | 'max'): Resolved => {
    const of = all.filter((c) => c.period === period);
    const own = of.find((c) => c.scope.type === 'user' && c.scope.user_id === person.sub);
    if (own) return { amountUsd: own.amountUsd, source: { type: 'user' } };
    const groups = of.filter((c) => c.scope.type === 'rbac_group' && person.groups.includes(c.scope.rbac_group_id ?? ''));
    if (groups.length) {
      const v = (c: Cap) => (c.amountUsd === null ? Infinity : c.amountUsd);
      const pick = [...groups].sort((a, b) => (mode === 'max' ? v(b) - v(a) : v(a) - v(b)))[0];
      return { amountUsd: pick.amountUsd, source: { type: 'rbac_group', group: pick.scope.rbac_group_id } };
    }
    const org = of.find((c) => c.scope.type === 'organization');
    if (org) return { amountUsd: org.amountUsd, source: { type: 'organization' } };
    return { amountUsd: null, source: null };
  };
  let seed = 20261105;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  const groupNames = Array.from({ length: 12 }, (_, i) => `g${i}`);
  const amount = () => (rnd() < 0.1 ? null : pick([0, 5, 10, 10, 25, 50, 100]));
  for (let round = 0; round < 25; round++) {
    it(`random caps and people, round ${round + 1}: same answer for every person, period and mode`, () => {
      const subs = Array.from({ length: 60 }, (_, i) => `sub-${i}`);
      const all: Cap[] = [];
      for (let i = 0; i < 120; i++) {
        const period = pick(['daily', 'weekly', 'monthly']);
        const t = rnd();
        all.push({ id: `c${i}`, period, amountUsd: amount(), scope: t < 0.5 ? { type: 'user', user_id: pick(subs) } : t < 0.92 ? { type: 'rbac_group', rbac_group_id: pick(groupNames) } : { type: 'organization' } });
      }
      for (const period of ['daily', 'weekly', 'monthly']) for (const mode of ['min', 'max'] as const) {
        const r = capResolver(all, period, mode);
        for (const sub of subs) {
          const person = { sub, groups: groupNames.filter(() => rnd() < 0.25) };
          expect(r(person)).toEqual(reference(person, period, all, mode));
          expect(r(person, { ignoreOwn: true })).toEqual(reference(person, period, all.filter((c) => !(c.scope.type === 'user' && c.scope.user_id === sub)), mode));
        }
      }
    });
  }
});
