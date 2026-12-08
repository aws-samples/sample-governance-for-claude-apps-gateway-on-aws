// Spend limits' Recent changes at scale: one bulk cap change (49 people in the 500-person
// scale test) is 49 entries in the gateway's audit and one line on the page (groupAudit). And people's names, which
// the directory now reads (toPerson), so People, the queue and the jump search can show and find them.
import { describe, expect, it } from 'vitest';
import { groupAudit, BATCH_GAP_MS } from '../../src/routes/quotas.js';
import { toPerson } from '../../src/core/directory.js';
import type { AuditRow } from '../../src/core/admin.js';
import type { UserType } from '@aws-sdk/client-cognito-identity-provider';

let id = 1000;
const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 3, 47, 0) + s * 1000).toISOString();
/** An audit entry for a user cap: set (no before), changed (before) or removed (delete action). */
const entry = (o: { sub?: string; group?: string; actor?: string; secs: number; amount?: string | null; before?: string | null; period?: string; removed?: boolean }): AuditRow => {
  const scope = o.group ? { type: 'rbac_group', rbac_group_id: o.group } : { type: 'user', user_id: o.sub };
  const lim = (amount: string | null | undefined) => ({ scope, amount, period: o.period ?? 'monthly' });
  return {
    id: String(id--), created_at: at(o.secs), actor: o.actor ?? 'console:admin@example.com', action: o.removed ? 'spend_limit.delete' : 'spend_limit.upsert',
    before: o.removed || o.before !== undefined ? lim(o.before ?? '1000') : null, after: o.removed ? null : lim(o.amount ?? '15000'),
  };
};

describe('Recent changes: one line per bulk change', () => {
  it('gathers consecutive own-cap entries with the same actor, kind, period and amount', () => {
    const rows = [
      ...Array.from({ length: 49 }, (_, i) => entry({ sub: `u${i}`, secs: -i })),                // newest first, one bulk change
      entry({ group: 'eng', secs: -60 }),                                                         // a group cap is never part of a batch
      entry({ sub: 'solo', secs: -120, amount: '9900' }),
    ];
    const g = groupAudit(rows);
    expect(g).toHaveLength(3);
    expect(g[0].batch).toMatchObject({ count: 49, oldestAt: at(-48) });
    expect(g[0].batch!.subs).toHaveLength(49); expect(g[0].batch!.subs[0]).toBe('u0');
    expect(g[0].id).toBe(rows[0].id);                                                            // the newest entry stands for the batch
    expect(g[1].batch).toBeUndefined(); expect(g[2].batch).toBeUndefined();
  });
  it('splits on a different actor, amount or period, a removal, and a pause longer than the gap', () => {
    const g = groupAudit([
      entry({ sub: 'a', secs: 0 }), entry({ sub: 'b', secs: -1 }),
      entry({ sub: 'c', secs: -2, actor: 'console:other@example.com' }),
      entry({ sub: 'd', secs: -3, amount: '20000' }),
      entry({ sub: 'e', secs: -4, period: 'daily' }),
      entry({ sub: 'g', secs: -6, removed: true }), entry({ sub: 'h', secs: -7, removed: true }),
      entry({ sub: 'i', secs: -8 - BATCH_GAP_MS / 1000 - 1 }), entry({ sub: 'j', secs: -9 - BATCH_GAP_MS / 1000 - 1 }),
    ]);
    expect(g.map((r) => r.batch?.count ?? 1)).toEqual([2, 1, 1, 1, 2, 2]);
  });
  it('a bulk cap where some people had a cap before and others not is still one change', () => {
    const g = groupAudit([entry({ sub: 'a', secs: 0 }), entry({ sub: 'b', secs: -1, before: '5000' }), entry({ sub: 'c', secs: -2 }), entry({ sub: 'd', secs: -3, before: '900' })]);
    expect(g).toHaveLength(1); expect(g[0].batch).toMatchObject({ count: 4, changed: 2 });
  });
});

describe('the directory reads names', () => {
  const user = (attrs: Record<string, string>): UserType => ({ Username: 'u1', Attributes: [{ Name: 'sub', Value: 's1' }, ...Object.entries(attrs).map(([Name, Value]) => ({ Name, Value }))], UserStatus: 'CONFIRMED', Enabled: true });
  it('uses name, else given and family name, else none', () => {
    expect(toPerson(user({ name: '  Isla Diaz ' }), []).name).toBe('Isla Diaz');
    expect(toPerson(user({ given_name: 'Isla', family_name: 'Diaz' }), []).name).toBe('Isla Diaz');
    expect(toPerson(user({ given_name: 'Isla' }), []).name).toBe('Isla');
    expect(toPerson(user({ email: 'isla@example.com' }), []).name).toBeNull();
  });
});
