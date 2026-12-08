// Which Repository this process uses. The deployed Lambda has the cluster from the stack
// (CONSOLE_DB_CLUSTER_ARN, CONSOLE_DB_SECRET_ARN, CONSOLE_DB_NAME) and uses PostgreSQL through the Data API; the dev
// server without those settings, and the tests, use memory. The feature itself is on only with CONSOLE_QUOTA_REQUESTS=true
// (quotaEnabled), which the stack sets when it deploys the database.
import { getCtx } from '../ctx.js';
import { DataApiExecutor } from './db-dataapi.js';
import { MemoryRepository } from './repo-memory.js';
import { PgRepository } from './repo-pg.js';
import type { Repository } from './repo.js';

let repo: Repository | null = null;

/** Quota requests, approvals and budgets are served at all. Off: today's console, byte for byte. */
export const quotaEnabled = (): boolean => process.env.CONSOLE_QUOTA_REQUESTS === 'true';

export function quotaRepo(): Repository {
  if (repo) return repo;
  const { s } = getCtx();
  const arn = process.env.CONSOLE_DB_CLUSTER_ARN, secret = process.env.CONSOLE_DB_SECRET_ARN;
  repo = arn && secret
    ? new PgRepository(DataApiExecutor.forTarget({ clusterArn: arn, secretArn: secret, database: process.env.CONSOLE_DB_NAME || 'console', region: s.region }))
    : new MemoryRepository();
  return repo;
}

/** Test-only: inject a repository (or null to rebuild from the environment on the next call). */
export function __setQuotaRepoForTests(r: Repository | null): void { repo = r; }
