// Which spend cap applies to a person, the way the gateway resolves it per period (workshop 05 "Scope precedence"):
// their own cap, else the lowest of their group caps (group_limit_mode: max → the highest), else the organization
// default, else unlimited. The gateway keeps one cap per (scope, period): POST upserts on that key (verified in the
// 2.1.274 binary: INSERT … ON CONFLICT (scope_type, scope_id, period) DO UPDATE). Dependency-free; shared with web.
export type Period = 'daily' | 'weekly' | 'monthly';
export const PERIODS: Period[] = ['daily', 'weekly', 'monthly'];
export type CapScope = { type: 'user'; user_id: string } | { type: 'rbac_group'; rbac_group_id: string } | { type: 'organization' };
/** A cap as the console reads it: amount in USD (null = explicitly unlimited at that level). */
export interface Cap { id?: string; scope: { type: 'user' | 'rbac_group' | 'organization'; user_id?: string; rbac_group_id?: string }; period: string; amountUsd: number | null }
export interface CapSource { type: 'user' | 'rbac_group' | 'organization'; group?: string }
export interface Resolved { amountUsd: number | null; source: CapSource | null }

const sameScope = (a: Cap['scope'], b: CapScope) =>
  a.type === b.type && (b.type === 'user' ? a.user_id === b.user_id : b.type === 'rbac_group' ? a.rbac_group_id === b.rbac_group_id : true);

/** The cap that applies to someone for a period. `source: null` means no cap at any level. */
export function resolveCap(person: { sub: string; groups: string[] }, period: string, caps: Cap[], mode: 'min' | 'max' = 'min'): Resolved {
  return capResolver(caps, period, mode)(person);
}

/**
 * resolveCap for many people against the same caps: the caps are indexed once (own by person, by group, the
 * organization's), so each person costs their own groups rather than a pass over every cap. A cap preview for
 * everyone at 5,000 people and 3,629 caps was ~1 s of CPU the old way (scale test 2026-11-05).
 * `ignoreOwn`: the cap they'd fall back to without one of their own.
 */
export function capResolver(caps: Cap[], period: string, mode: 'min' | 'max' = 'min'): (person: { sub: string; groups: string[] }, opts?: { ignoreOwn?: boolean }) => Resolved {
  const own = new Map<string, Cap>();
  const byGroup = new Map<string, Array<{ c: Cap; at: number }>>();
  let org: Cap | undefined;
  caps.forEach((c, at) => {
    if (c.period !== period) return;
    if (c.scope.type === 'user') { if (c.scope.user_id !== undefined && !own.has(c.scope.user_id)) own.set(c.scope.user_id, c); }
    else if (c.scope.type === 'rbac_group') { const g = c.scope.rbac_group_id ?? ''; (byGroup.get(g) ?? byGroup.set(g, []).get(g)!).push({ c, at }); }
    else if (c.scope.type === 'organization' && !org) org = c;
  });
  // An explicitly unlimited group cap (null) is the highest possible. Ties go to the cap listed first, as before.
  const v = (c: Cap) => (c.amountUsd === null ? Infinity : c.amountUsd);
  return (person, opts) => {
    const mine = opts?.ignoreOwn ? undefined : own.get(person.sub);
    if (mine) return { amountUsd: mine.amountUsd, source: { type: 'user' } };
    const groups = [...new Set(person.groups)].flatMap((g) => byGroup.get(g) ?? []);
    if (groups.length) {
      const pick = groups.sort((a, b) => (mode === 'max' ? v(b.c) - v(a.c) : v(a.c) - v(b.c)) || a.at - b.at)[0].c;
      return { amountUsd: pick.amountUsd, source: { type: 'rbac_group', group: pick.scope.rbac_group_id } };
    }
    if (org) return { amountUsd: org.amountUsd, source: { type: 'organization' } };
    return { amountUsd: null, source: null };
  };
}

/** Caps after setting (amountUsd) or removing (null + remove) the cap for one scope and period. */
export function withCap(caps: Cap[], scope: CapScope, period: string, amountUsd: number | null, remove: boolean): Cap[] {
  const rest = caps.filter((c) => !(c.period === period && sameScope(c.scope, scope)));
  if (remove) return rest;
  const s: Cap['scope'] = scope.type === 'user' ? { type: 'user', user_id: scope.user_id } : scope.type === 'rbac_group' ? { type: 'rbac_group', rbac_group_id: scope.rbac_group_id } : { type: 'organization' };
  return [...rest, { scope: s, period, amountUsd }];
}

/** Who a scope's cap can reach: the listed people, a group's members, or everyone. */
export function inScope(person: { sub: string; groups: string[] }, scope: CapScope): boolean {
  return scope.type === 'organization' || (scope.type === 'user' ? person.sub === scope.user_id : person.groups.includes(scope.rbac_group_id));
}

export const fmtUsd = (n: number | null | undefined) => (n === null || n === undefined ? 'no cap' : `$${n.toFixed(2)}`);
export function capWords(r: Resolved, period: string): string {
  if (!r.source) return 'no cap';
  const who = r.source.type === 'user' ? 'their own' : r.source.type === 'rbac_group' ? `group ${r.source.group}` : 'organization';
  return `${r.amountUsd === null ? 'unlimited' : `$${r.amountUsd.toFixed(2)}`} ${period} (${who})`;
}
