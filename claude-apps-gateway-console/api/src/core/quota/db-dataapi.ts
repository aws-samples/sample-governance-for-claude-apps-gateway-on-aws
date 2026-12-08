// SqlExecutor over the RDS Data API: HTTPS with IAM, no VPC and no connection
// pool for the Lambda. Named `:param` placeholders are the Data API's own. Statements run one per call; a transaction
// is a Data API transaction id carried on each call. A paused Aurora Serverless v2 cluster answers the first call with
// DatabaseResumingException while it resumes (about 15 s): that call is retried once a second for RESUME_WAIT_MS.
import {
  BeginTransactionCommand, CommitTransactionCommand, ExecuteStatementCommand, RDSDataClient, RollbackTransactionCommand, type SqlParameter,
} from '@aws-sdk/client-rds-data';
import { isJson, paramNames, type SqlExecutor, type SqlValue } from './sql.js';

export interface DataApiTarget { clusterArn: string; secretArn: string; database: string; region: string }
/** How long a call waits for a paused cluster to resume before giving up. */
export const RESUME_WAIT_MS = 20_000;
const RESUME_POLL_MS = 1_000;

export class DatabaseResuming extends Error { constructor() { super('The Admin Center database is waking up. Try again in a few seconds.'); this.name = 'DatabaseResuming'; } }

/** One Data API parameter from a value: null, boolean, integer, double, text, or JSON text with the JSON hint. */
export function toParameter(name: string, v: SqlValue): SqlParameter {
  if (v === null || v === undefined) return { name, value: { isNull: true } };
  if (isJson(v)) return { name, value: { stringValue: JSON.stringify(v.json) }, typeHint: 'JSON' };
  if (typeof v === 'boolean') return { name, value: { booleanValue: v } };
  if (typeof v === 'number') return Number.isInteger(v) ? { name, value: { longValue: v } } : { name, value: { doubleValue: v } };
  return { name, value: { stringValue: v } };
}

/** Rows from a JSON-formatted result: the Data API returns `formattedRecords` as a JSON array of objects (10 MB limit). */
export const parseRecords = <T>(formatted: string | undefined): T[] => (formatted ? (JSON.parse(formatted) as T[]) : []);

const isResuming = (e: unknown) => (e as { name?: string })?.name === 'DatabaseResumingException';

export class DataApiExecutor implements SqlExecutor {
  constructor(private client: RDSDataClient, private target: DataApiTarget, private transactionId?: string, private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {}

  static forTarget(target: DataApiTarget, client = new RDSDataClient({ region: target.region })): DataApiExecutor { return new DataApiExecutor(client, target); }

  /** Sends a command, waiting through a resume. Anything else is thrown as the SDK raised it. */
  private async send<R>(fn: () => Promise<R>): Promise<R> {
    const started = Date.now();
    for (;;) {
      try { return await fn(); }
      catch (e) {
        if (!isResuming(e)) throw e;
        if (Date.now() - started >= RESUME_WAIT_MS) throw new DatabaseResuming();
        await this.sleep(RESUME_POLL_MS);
      }
    }
  }

  async query<T = Record<string, unknown>>(sql: string, params: Record<string, SqlValue> = {}): Promise<T[]> {
    const names = paramNames(sql);
    const missing = names.filter((n) => !(n in params));
    if (missing.length) throw new Error(`SQL parameter(s) without a value: ${missing.join(', ')}`);
    const parameters = names.map((n) => toParameter(n, params[n]));
    const r = await this.send(() => this.client.send(new ExecuteStatementCommand({
      resourceArn: this.target.clusterArn, secretArn: this.target.secretArn, database: this.target.database, sql, parameters,
      formatRecordsAs: 'JSON', ...(this.transactionId ? { transactionId: this.transactionId } : {}),
    })));
    return parseRecords<T>(r.formattedRecords);
  }

  async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    if (this.transactionId) return fn(this);                       // already in one: nested work joins it
    const b = await this.send(() => this.client.send(new BeginTransactionCommand({ resourceArn: this.target.clusterArn, secretArn: this.target.secretArn, database: this.target.database })));
    const id = b.transactionId!;
    const tx = new DataApiExecutor(this.client, this.target, id, this.sleep);
    try {
      const out = await fn(tx);
      await this.client.send(new CommitTransactionCommand({ resourceArn: this.target.clusterArn, secretArn: this.target.secretArn, transactionId: id }));
      return out;
    } catch (e) {
      try { await this.client.send(new RollbackTransactionCommand({ resourceArn: this.target.clusterArn, secretArn: this.target.secretArn, transactionId: id })); } catch { /* the transaction expires on its own */ }
      throw e;
    }
  }
}
