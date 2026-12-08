// How repo-pg.ts reaches PostgreSQL: one statement at a time with named `:param` placeholders,
// the RDS Data API's own syntax, so the Lambda sends SQL text to the Data API unchanged (db-dataapi.ts) and the tests
// rewrite the same text to `$1` for a direct connection (test/harness/sqlPg.ts). Rows come back as plain objects;
// columns the two paths type differently (bigint, jsonb, timestamptz) are normalized here so the repository reads one
// shape.
export type SqlScalar = string | number | boolean | null;
/** A parameter to store in a json/jsonb column (sent as text with the JSON type hint, cast in SQL). */
export interface JsonParam { json: unknown }
export type SqlValue = SqlScalar | JsonParam;
export const json = (v: unknown): JsonParam => ({ json: v });
export const isJson = (v: SqlValue): v is JsonParam => typeof v === 'object' && v !== null && 'json' in v;

export interface SqlExecutor {
  /** One statement; named parameters; rows as objects (column name → value). */
  query<T = Record<string, unknown>>(sql: string, params?: Record<string, SqlValue>): Promise<T[]>;
  /** `fn` runs against one transaction: committed when it returns, rolled back when it throws. */
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

/** `:name` placeholders in a statement, in order of first appearance. Skips `::type` casts. */
export function paramNames(sql: string): string[] {
  const out: string[] = [];
  for (const m of sql.matchAll(/(?<![:\w]):([A-Za-z_][A-Za-z0-9_]*)/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** timestamptz → ISO 8601 UTC text, the one shape both executors return. Use for every time column read. */
export const T = (col: string, as = col.split('.').pop()!) => `to_char((${col}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ${as}`;

/* ---------- normalizers for values as the executors return them ---------- */
/** bigint: the Data API gives a number, node-postgres a string. */
export const num = (v: unknown): number => (v === null || v === undefined ? NaN : Number(v));
export const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
/** jsonb: the Data API's JSON format gives text, node-postgres a parsed value. */
export const jsonb = <X>(v: unknown): X => (typeof v === 'string' ? (JSON.parse(v) as X) : (v as X));
export const bool = (v: unknown): boolean => v === true || v === 'true' || v === 1;
export const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
