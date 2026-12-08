// SqlExecutor over a direct PostgreSQL connection (node-postgres), for the repository tests: the same `:param` SQL the
// Lambda sends to the Data API, rewritten to `$1` placeholders. Needs a database: QUOTA_DB_URL (postgres://…), or the
// throwaway container `npm run db:test` starts from build/check-db.Dockerfile. Without one the tests that need it skip.
import pg from 'pg';
import { isJson, paramNames, type SqlExecutor, type SqlValue } from '../../src/core/quota/sql.js';

export const DB_URL = process.env.QUOTA_DB_URL || '';

/** `:name` → `$n` in order of first appearance; the values in that order. Skips `::casts`. */
export function positional(sql: string, params: Record<string, SqlValue>): { text: string; values: unknown[] } {
  const names = paramNames(sql);
  const missing = names.filter((n) => !(n in params));
  if (missing.length) throw new Error(`SQL parameter(s) without a value: ${missing.join(', ')}`);
  const text = sql.replace(/(?<![:\w]):([A-Za-z_][A-Za-z0-9_]*)/g, (_, n: string) => `$${names.indexOf(n) + 1}`);
  const values = names.map((n) => { const v = params[n]; return isJson(v) ? JSON.stringify(v.json) : v; });
  return { text, values };
}

export class PgExecutor implements SqlExecutor {
  constructor(private c: pg.Pool | pg.PoolClient) {}
  static connect(url = DB_URL): PgExecutor { return new PgExecutor(new pg.Pool({ connectionString: url, max: 4 })); }
  async end(): Promise<void> { if (this.c instanceof pg.Pool) await this.c.end(); }

  async query<T = Record<string, unknown>>(sql: string, params: Record<string, SqlValue> = {}): Promise<T[]> {
    const { text, values } = positional(sql, params);
    const r = await this.c.query(text, values);
    return r.rows as T[];
  }

  async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    if (!(this.c instanceof pg.Pool)) return fn(this);           // nested: join the open transaction
    const client = await this.c.connect();
    try {
      await client.query('begin');
      const out = await fn(new PgExecutor(client));
      await client.query('commit');
      return out;
    } catch (e) {
      try { await client.query('rollback'); } catch { /* connection gone */ }
      throw e;
    } finally { client.release(); }
  }
}

/** Drops every quota table so a test file starts clean. */
export async function dropAll(db: SqlExecutor): Promise<void> {
  for (const t of ['warning_settings', 'notice_markers', 'notifications', 'budget_measures', 'budgets', 'approval_rules', 'scheduled_reverts', 'decisions', 'requests', 'principals', 'schema_migrations']) {
    await db.query(`drop table if exists ${t} cascade`);
  }
}
