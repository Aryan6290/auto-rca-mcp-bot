import pg from 'pg';
import { TableColumnSchema, WarehousePort } from '../domain/ports.js';
import { assertSafeDatabaseSql, SecurityGuardError } from '../security/guards.js';

export interface PgQueryResultLike {
  fields?: Array<{ name: string }>;
  rows: Array<Record<string, unknown>>;
}

export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<PgQueryResultLike>;
  release(): void;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export interface PostgresWarehouseOptions {
  connectionString: string;
  allowedTables?: string[];
  maxRows?: number;
  statementTimeoutMs?: number;
  poolMax?: number;
  schema?: string;
  pool?: PgPoolLike;
}

function normalizeCellValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : value.toString();
  }
  return value;
}

/**
 * Defense-in-depth read-only PostgreSQL adapter:
 * - Validates single SELECT / WITH ... SELECT, blocks dangerous pg_* functions/catalogs,
 *   and enforces an explicit table allowlist.
 * - Wraps every query with a hard row cap (`LIMIT maxRows`).
 * - Executes inside `BEGIN TRANSACTION READ ONLY` with `SET LOCAL statement_timeout`
 *   and `SET LOCAL lock_timeout`, always ending with `ROLLBACK`.
 */
export class PostgresWarehouseAdapter implements WarehousePort {
  private readonly pool: PgPoolLike;
  private readonly allowedTables: string[];
  private readonly maxRows: number;
  private readonly statementTimeoutMs: number;
  private readonly schema: string;

  constructor(options: PostgresWarehouseOptions) {
    this.allowedTables = (options.allowedTables ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    this.maxRows = Math.min(Math.max(Math.floor(options.maxRows ?? 100), 1), 500);
    this.statementTimeoutMs = Math.min(Math.max(Math.floor(options.statementTimeoutMs ?? 5000), 250), 30000);
    this.schema = options.schema?.trim() || 'public';
    this.pool =
      options.pool ??
      new pg.Pool({
        connectionString: options.connectionString,
        max: Math.min(Math.max(Math.floor(options.poolMax ?? 4), 1), 10),
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 10000,
      });
  }

  private async runInReadOnlyTransaction<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      await client.query(`SET LOCAL statement_timeout = '${this.statementTimeoutMs}ms'`);
      await client.query("SET LOCAL lock_timeout = '1000ms'");
      return await fn(client);
    } finally {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback error if connection dropped
      }
      client.release();
    }
  }

  async select(sql: string): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
    const safeSql = assertSafeDatabaseSql(sql, this.allowedTables);
    const wrappedSql = `SELECT * FROM (${safeSql}) AS _auto_rca_q LIMIT ${this.maxRows}`;

    return this.runInReadOnlyTransaction(async (client) => {
      const result = await client.query(wrappedSql);
      const rows = result.rows.map((row) => {
        const normalized: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(row)) {
          normalized[key] = normalizeCellValue(val);
        }
        return normalized;
      });
      const columns =
        result.fields?.map((f) => f.name) ?? (rows[0] ? Object.keys(rows[0]) : []);
      return { columns, rows };
    });
  }

  async describeTables(
    requestedTables?: string[],
  ): Promise<{ allowedTables: string[]; columns: TableColumnSchema[] }> {
    const targetTables =
      requestedTables && requestedTables.length > 0
        ? requestedTables.map((t) => t.trim().toLowerCase()).filter(Boolean)
        : this.allowedTables;

    if (this.allowedTables.length > 0) {
      const allowedSet = new Set(this.allowedTables);
      for (const tbl of targetTables) {
        if (!allowedSet.has(tbl)) {
          throw new SecurityGuardError(
            `Table "${tbl}" is not in the read-only allowlist (${this.allowedTables.join(', ')})`,
            'DISALLOWED_TABLE',
          );
        }
      }
    }

    if (targetTables.length === 0) {
      return { allowedTables: this.allowedTables, columns: [] };
    }

    const introspectSql = `
      SELECT
        c.table_name,
        c.column_name,
        c.data_type,
        c.is_nullable,
        EXISTS (
          SELECT 1
          FROM pg_index i
          JOIN pg_class tbl ON tbl.oid = i.indrelid
          JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
          JOIN pg_attribute a ON a.attrelid = tbl.oid AND a.attnum = ANY(i.indkey)
          WHERE ns.nspname = c.table_schema
            AND tbl.relname = c.table_name
            AND a.attname = c.column_name
        ) AS is_indexed
      FROM information_schema.columns c
      WHERE c.table_schema = $1
        AND c.table_name = ANY($2::text[])
      ORDER BY c.table_name, c.ordinal_position
    `;

    return this.runInReadOnlyTransaction(async (client) => {
      const result = await client.query(introspectSql, [this.schema, targetTables]);
      const columns: TableColumnSchema[] = result.rows.map((row) => ({
        table: String(row.table_name),
        column: String(row.column_name),
        dataType: String(row.data_type),
        nullable: String(row.is_nullable).toUpperCase() === 'YES',
        indexed: Boolean(row.is_indexed),
      }));
      return { allowedTables: this.allowedTables, columns };
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
