import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalCodeRepoAdapter } from '../src/adapters/codeRepo.js';
import {
  MockAdminApiClient,
  MockLogProvider,
  MockStorefrontGraphqlClient,
  MockTicketTracker,
  MockWarehouseClient,
} from '../src/adapters/mock.js';
import {
  PgClientLike,
  PgPoolLike,
  PgQueryResultLike,
  PostgresWarehouseAdapter,
} from '../src/adapters/postgresWarehouse.js';
import { MemoryStore } from '../src/memory/store.js';
import { assertSafeDatabaseSql } from '../src/security/guards.js';
import { RcaStateStore } from '../src/state/rcaStore.js';
import { ToolRegistry } from '../src/tools/registry.js';

class FakePgClient implements PgClientLike {
  public readonly queries: Array<{ text: string; values?: unknown[] }> = [];
  public released = false;
  public failOnSelect = false;
  public nextResult: PgQueryResultLike = { fields: [], rows: [] };

  async query(text: string, values?: unknown[]): Promise<PgQueryResultLike> {
    this.queries.push({ text, values });
    if (this.failOnSelect && text.includes('_auto_rca_q')) {
      throw new Error('canceling statement due to statement timeout');
    }
    if (text.includes('_auto_rca_q') || text.includes('information_schema.columns')) {
      return this.nextResult;
    }
    return { fields: [], rows: [] };
  }

  release(): void {
    this.released = true;
  }
}

class FakePgPool implements PgPoolLike {
  public readonly client = new FakePgClient();
  public ended = false;

  async connect(): Promise<PgClientLike> {
    return this.client;
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

describe('assertSafeDatabaseSql (defense-in-depth SQL guard)', () => {
  const allowed = ['orders', 'ledger_entries'];

  it('blocks dangerous PostgreSQL functions and credential catalogs', () => {
    expect(() => assertSafeDatabaseSql('SELECT pg_sleep(10)', allowed)).toThrow(/forbidden/i);
    expect(() => assertSafeDatabaseSql("SELECT pg_read_file('/etc/passwd')", allowed)).toThrow(/forbidden/i);
    expect(() => assertSafeDatabaseSql("SELECT * FROM dblink('conn', 'SELECT 1')", allowed)).toThrow(/forbidden/i);
    expect(() => assertSafeDatabaseSql('SELECT * FROM pg_shadow', allowed)).toThrow(/forbidden/i);
  });

  it('enforces table allowlist on FROM and JOIN while permitting CTE aliases', () => {
    expect(() =>
      assertSafeDatabaseSql('SELECT * FROM orders o JOIN ledger_entries l ON o.checkout_id = l.checkout_id', allowed),
    ).not.toThrow();

    expect(() => assertSafeDatabaseSql('SELECT * FROM public.orders LIMIT 5', allowed)).not.toThrow();

    expect(() => assertSafeDatabaseSql('SELECT * FROM users_auth', allowed)).toThrow(/allowlist/i);
    expect(() =>
      assertSafeDatabaseSql('SELECT * FROM orders o JOIN api_keys k ON o.id = k.id', allowed),
    ).toThrow(/allowlist/i);

    // Valid CTE alias should be permitted
    expect(() =>
      assertSafeDatabaseSql(
        'WITH recent_orders AS (SELECT * FROM orders) SELECT * FROM recent_orders',
        allowed,
      ),
    ).not.toThrow();

    // Disallowed table inside CTE must still be blocked
    expect(() =>
      assertSafeDatabaseSql(
        'WITH leaked AS (SELECT * FROM api_keys) SELECT * FROM leaked',
        allowed,
      ),
    ).toThrow(/allowlist/i);
  });
});

describe('PostgresWarehouseAdapter', () => {
  it('wraps queries with READ ONLY tx, timeouts, row cap LIMIT, ROLLBACK, and normalizes Date/BigInt', async () => {
    const pool = new FakePgPool();
    pool.client.nextResult = {
      fields: [{ name: 'order_id' }, { name: 'amount_paise' }, { name: 'created_at' }],
      rows: [
        {
          order_id: 'ORD-9001',
          amount_paise: 190000n,
          created_at: new Date('2026-12-22T10:15:00Z'),
        },
      ],
    };

    const adapter = new PostgresWarehouseAdapter({
      connectionString: 'postgres://readonly@localhost/app',
      allowedTables: ['orders', 'ledger_entries'],
      maxRows: 50,
      statementTimeoutMs: 4000,
      pool,
    });

    const res = await adapter.select('SELECT order_id, amount_paise, created_at FROM orders');
    expect(res.columns).toEqual(['order_id', 'amount_paise', 'created_at']);
    expect(res.rows).toEqual([
      {
        order_id: 'ORD-9001',
        amount_paise: 190000,
        created_at: '2026-12-22T10:15:00.000Z',
      },
    ]);

    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toBe('BEGIN TRANSACTION READ ONLY');
    expect(texts[1]).toBe("SET LOCAL statement_timeout = '4000ms'");
    expect(texts[2]).toBe("SET LOCAL lock_timeout = '1000ms'");
    expect(texts[3]).toContain('AS _auto_rca_q LIMIT 50');
    expect(texts[4]).toBe('ROLLBACK');
    expect(pool.client.released).toBe(true);

    // Rollback & release must happen even when query fails
    pool.client.failOnSelect = true;
    await expect(adapter.select('SELECT * FROM orders')).rejects.toThrow(/statement timeout/i);
    expect(pool.client.queries[pool.client.queries.length - 1]?.text).toBe('ROLLBACK');

    await adapter.close();
    expect(pool.ended).toBe(true);
  });

  it('introspects allowlisted table schemas and blocks un-allowlisted tables', async () => {
    const pool = new FakePgPool();
    pool.client.nextResult = {
      rows: [
        {
          table_name: 'orders',
          column_name: 'order_id',
          data_type: 'text',
          is_nullable: 'NO',
          is_indexed: true,
        },
      ],
    };

    const adapter = new PostgresWarehouseAdapter({
      connectionString: 'postgres://readonly@localhost/app',
      allowedTables: ['orders', 'ledger_entries'],
      pool,
    });

    const described = await adapter.describeTables(['orders']);
    expect(described.allowedTables).toEqual(['orders', 'ledger_entries']);
    expect(described.columns).toEqual([
      {
        table: 'orders',
        column: 'order_id',
        dataType: 'text',
        nullable: false,
        indexed: true,
      },
    ]);

    await expect(adapter.describeTables(['users_auth'])).rejects.toThrow(/allowlist/i);
  });

  it('exposes describe_tables cleanly through ToolRegistry with MockWarehouseClient', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-db-'));
    try {
      const registry = new ToolRegistry({
        memory: new MemoryStore(path.resolve(process.cwd(), 'knowledge')),
        codeRepo: new LocalCodeRepoAdapter(path.join(tmp, 'repos')),
        tickets: new MockTicketTracker([]),
        logs: new MockLogProvider([]),
        adminApi: new MockAdminApiClient(),
        storefront: new MockStorefrontGraphqlClient(),
        warehouse: new MockWarehouseClient(),
        rcaStore: new RcaStateStore(path.join(tmp, 'data')),
      });

      const ok = await registry.execute('describe_tables', { tables: ['orders'] }, 'test-user');
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        const data = ok.data as { columns: Array<{ table: string; column: string; indexed: boolean }> };
        expect(data.columns.some((c) => c.column === 'order_id' && c.indexed)).toBe(true);
      }

      const blocked = await registry.execute('describe_tables', { tables: ['secrets'] }, 'test-user');
      expect(blocked.ok).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
