// The quota database's migration runner: a CloudFormation custom resource that
// applies core/quota/migrations.ts through the RDS Data API on every create and update, so a deploy that changes the
// schema fails if the migration fails. Delete does nothing: the cluster keeps its data (and a final snapshot). A new
// or paused cluster may not answer at once, so the whole run is retried for up to RUN_BUDGET_MS.
import { DataApiExecutor, DatabaseResuming } from './core/quota/db-dataapi.js';
import { runMigrations } from './core/quota/migrations.js';

interface CfnEvent { RequestType: 'Create' | 'Update' | 'Delete'; PhysicalResourceId?: string; ResourceProperties: { ClusterArn: string; SecretArn: string; Database: string; Hash?: string } }

export const RUN_BUDGET_MS = 4 * 60_000;
const TRANSIENT = /DatabaseResuming|DatabaseUnavailable|HttpEndpointNotEnabled|InternalServerError|ServiceUnavailable|Communications link failure/;

export async function handler(event: CfnEvent, opts: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<{ PhysicalResourceId: string; Data?: Record<string, string> }> {
  const id = event.PhysicalResourceId ?? `quota-db-migrations-${event.ResourceProperties.Database}`;
  if (event.RequestType === 'Delete') return { PhysicalResourceId: id };
  const p = event.ResourceProperties;
  const db = DataApiExecutor.forTarget({ clusterArn: p.ClusterArn, secretArn: p.SecretArn, database: p.Database, region: process.env.AWS_REGION ?? 'us-east-1' });
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const started = now();
  for (let attempt = 1; ; attempt++) {
    try {
      const applied = await runMigrations(db);
      console.log(JSON.stringify({ evt: 'console.db.migrate', applied, attempt, ms: now() - started }));
      return { PhysicalResourceId: id, Data: { Applied: applied.join(',') || 'none' } };
    } catch (e) {
      const err = e as Error;
      const transient = e instanceof DatabaseResuming || TRANSIENT.test(`${err.name} ${err.message}`);
      console.error(JSON.stringify({ evt: 'console.db.migrate_failed', attempt, transient, error: err.name, message: err.message }));
      if (!transient || now() - started > RUN_BUDGET_MS) throw e;
      await sleep(10_000);
    }
  }
}
