// The gateway adapter: everything the quota workflow needs from a gateway, as
// one interface, with the Claude apps gateway as the implementation over the admin API client (core/admin.ts) and the
// Spend › Limits read code (routes/quotas.ts). Routes and the engine import this, never admin.ts, so a second gateway
// is another class here. Reads reuse the console's cached walks; writes go to the gateway and drop those caches.
import { getCtx } from '../ctx.js';
import { invalidate } from '../cache.js';
import { adminGet, adminSend, type AuditRow, type SpendLimit } from '../admin.js';
import { effectiveAll, effectiveFor, type EffectiveSpendRow } from '../../routes/quotas.js';
import { userCaps } from '../../routes/caps.js';
import type { Period } from '../../shared/caps.js';

/** One person's standing with the gateway for a period: the cap that binds them, where it comes from, spend so far. */
export interface GatewayStanding {
  sub: string;
  email: string | null;
  name: string | null;
  groups: string[];
  period: Period;
  spendCents: number;
  capCents: number | null;                                   // null = no cap applies
  source: 'user' | 'rbac_group' | 'organization' | 'none';
  sourceGroup?: string;
}

/** A person's own cap at user scope, as stored: the id to delete it by and the amount (null = explicitly no cap). */
export interface OwnCap { id: string; amountCents: number | null }

export interface GatewayAdapter {
  /** Everyone the gateway's meter knows for a period (cached about a minute by the console). */
  standings(period: Period): Promise<{ rows: GatewayStanding[]; truncated: boolean; walkedAt: string }>;
  /** These people only, read now (not from the walk). Missing = the gateway has no row for them. */
  standingFor(subs: string[], period: Period): Promise<Map<string, GatewayStanding>>;
  /** The person's own cap for a period, read fresh. null = none of their own (group or organization caps may apply). */
  ownCap(sub: string, period: Period): Promise<OwnCap | null>;
  /** Set the person's own cap: an amount, or null for "no cap for this person" (exempt). Upserts on (user, period). */
  setOwnCap(sub: string, period: Period, amountCents: number | null): Promise<{ auditId: string | null }>;
  /** Remove the person's own cap so group and organization caps apply again. No-op without one. */
  removeOwnCap(sub: string, period: Period): Promise<{ removed: boolean; auditId: string | null }>;
}

const toStanding = (r: EffectiveSpendRow): GatewayStanding => ({
  sub: r.userId, email: r.email, name: r.name, groups: r.groups, period: r.period as Period, spendCents: Math.round(r.spendUsd * 100),
  capCents: r.capUsd === null ? null : Math.round(r.capUsd * 100), source: r.capSource?.type ?? 'none',
  ...(r.capSource?.type === 'rbac_group' && r.capSource.rbac_group_id ? { sourceGroup: r.capSource.rbac_group_id } : {}),
});

/** The newest audit entry for this person's own cap, read once after a write. Best effort: null means "no link". */
async function latestAuditId(sub: string, period: Period): Promise<string | null> {
  try {
    const { aws, s } = getCtx();
    const r = await adminGet<{ data: AuditRow[] }>(aws, s, '/v1/organizations/spend_limits/audit', { limit: '20' });
    const hit = r.data.find((a) => { const l = (a.after ?? a.before) as { scope?: { type?: string; user_id?: string }; period?: string } | null; return l?.scope?.type === 'user' && l.scope.user_id === sub && l.period === period; });
    return hit ? String(hit.id) : null;
  } catch { return null; }
}

export class ClaudeAppsGatewayAdapter implements GatewayAdapter {
  async standings(period: Period) {
    const w = await effectiveAll(period);
    return { rows: w.rows.map(toStanding), truncated: w.truncated, walkedAt: w.walkedAt };
  }
  async standingFor(subs: string[], period: Period) {
    const m = await effectiveFor(subs, period);
    return new Map([...m].map(([k, v]) => [k, toStanding(v)]));
  }
  async ownCap(sub: string, period: Period): Promise<OwnCap | null> {
    const cap: SpendLimit | undefined = (await userCaps(period)).get(sub);
    return cap ? { id: cap.id, amountCents: cap.amount === null ? null : Number(cap.amount) } : null;
  }
  async setOwnCap(sub: string, period: Period, amountCents: number | null) {
    const { aws, s } = getCtx();
    await adminSend(aws, s, 'POST', '/v1/organizations/spend_limits', { scope: { type: 'user', user_id: sub }, amount: amountCents === null ? null : String(amountCents), period });
    invalidate('admin:');
    return { auditId: await latestAuditId(sub, period) };
  }
  async removeOwnCap(sub: string, period: Period) {
    const cap = await this.ownCap(sub, period);
    if (!cap) return { removed: false, auditId: null };
    const { aws, s } = getCtx();
    await adminSend(aws, s, 'DELETE', `/v1/organizations/spend_limits/${encodeURIComponent(cap.id)}`);
    invalidate('admin:');
    return { removed: true, auditId: await latestAuditId(sub, period) };
  }
}

let adapter: GatewayAdapter | null = null;
export function gateway(): GatewayAdapter { return (adapter ??= new ClaudeAppsGatewayAdapter()); }
/** Test-only: inject an adapter (null restores the real one). */
export function __setGatewayAdapterForTests(a: GatewayAdapter | null): void { adapter = a; }
