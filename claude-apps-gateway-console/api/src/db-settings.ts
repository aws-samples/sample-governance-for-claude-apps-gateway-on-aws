// The database-settings function: the only holder of rds:ModifyDBCluster, on
// the console's cluster only. IAM can't limit that action to one attribute (the same call can lift deletion protection
// or reset the password), so the right lives here, in code that takes a preset and nothing else; the API Lambda may
// only invoke it. Every change is logged; CloudTrail records the ModifyDBCluster call too.
import { DescribeDBClustersCommand, ModifyDBClusterCommand, RDSClient } from '@aws-sdk/client-rds';
import { PAUSE_PRESETS, presetOf, scalingFor, type PausePreset } from './core/quota/db-presets.js';

interface Event { action?: unknown; preset?: unknown; actor?: unknown }
export interface DbState { clusterId: string; status: string; minCapacity: number | null; maxCapacity: number | null; secondsUntilAutoPause: number | null; preset: PausePreset | null; pendingModified: boolean }

const rds = new RDSClient({ region: process.env.AWS_REGION });
const clusterId = () => { const id = process.env.CONSOLE_DB_CLUSTER_ID; if (!id) throw new Error('CONSOLE_DB_CLUSTER_ID is not set'); return id; };

async function describe(): Promise<DbState> {
  const r = await rds.send(new DescribeDBClustersCommand({ DBClusterIdentifier: clusterId() }));
  const c = r.DBClusters?.[0];
  if (!c) throw new Error(`No cluster ${clusterId()}`);
  const s = c.ServerlessV2ScalingConfiguration;
  return {
    clusterId: c.DBClusterIdentifier!, status: c.Status ?? 'unknown', minCapacity: s?.MinCapacity ?? null, maxCapacity: s?.MaxCapacity ?? null,
    secondsUntilAutoPause: s?.SecondsUntilAutoPause ?? null, preset: presetOf(s), pendingModified: !!c.PendingModifiedValues && Object.keys(c.PendingModifiedValues).length > 0,
  };
}

export async function handler(event: Event): Promise<{ ok: true; state: DbState; changed?: boolean } | { ok: false; message: string }> {
  if (event.action === 'describe') return { ok: true, state: await describe() };
  if (event.action !== 'set') return { ok: false, message: 'action must be describe or set' };
  if (!PAUSE_PRESETS.includes(event.preset as PausePreset)) return { ok: false, message: `preset must be one of ${PAUSE_PRESETS.join(', ')}` };
  const preset = event.preset as PausePreset;
  const actor = typeof event.actor === 'string' ? event.actor.slice(0, 200) : 'unknown';
  const before = await describe();
  if (before.preset === preset) return { ok: true, state: before, changed: false };
  if (before.status !== 'available') return { ok: false, message: `The database is ${before.status}; try again when it's available.` };
  const scaling = scalingFor(preset, before.maxCapacity ?? 2);
  await rds.send(new ModifyDBClusterCommand({ DBClusterIdentifier: clusterId(), ServerlessV2ScalingConfiguration: scaling, ApplyImmediately: true }));
  console.log(JSON.stringify({ evt: 'console.db.settings', actor, at: new Date().toISOString(), from: before.preset, to: preset, scaling }));
  return { ok: true, state: { ...before, minCapacity: scaling.MinCapacity, secondsUntilAutoPause: scaling.SecondsUntilAutoPause ?? null, preset }, changed: true };
}
