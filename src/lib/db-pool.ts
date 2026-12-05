/**
 * Prismatic — Database Adapter
 *
 * Unified DB layer that works with BOTH:
 *   1. Neon serverless (production, https://*.neon.tech)
 *   2. Local PostgreSQL (development, postgresql://127.0.0.1:5432)
 *
 * Why this exists:
 *   @neondatabase/serverless's `neon()` function only works with Neon's HTTP
 *   proxy at https://api.<host>/sql. When DATABASE_URL points to
 *   127.0.0.1:5432, the proxy URL becomes https://api.0.0.1/sql and
 *   Node fails with "Failed to parse URL".
 *
 *   This module auto-detects the backend by inspecting DATABASE_URL and
 *   routes queries through either Neon's HTTP pool or `pg`'s TCP pool.
 *
 * Existing code can switch with a one-line import change:
 *   // before
 *   import { neon, Pool, NeonQueryFunction } from '@neondatabase/serverless';
 *   // after
 *   import { neon, Pool, NeonQueryFunction } from '@/lib/db-pool';
 */

import {
  Pool as NeonPool,
  neon as neonOriginal,
  neonConfig as NeonConfig,
} from '@neondatabase/serverless';
import { Pool as PgPool } from 'pg';
import { assertSqlSafe } from '@/lib/sql-guard';

function isNeonUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /\.neon\.|\.neonauth\./i.test(url);
}

// ─── Tagged-template SQL helper ─────────────────────────────────────────────────

/**
 * Shared pool for the one-shot `neon()` helper.
 *
 * Creating a pool per query meant a new TCP connection (or HTTP session) for
 * every single statement — no connection reuse, no keep-alive, and a large
 * latency penalty on every call. A single lazily-created pool is reused
 * instead; it is closed by {@link closePool} during graceful shutdown.
 */
let helperPool: NeonPool | PgPool | null = null;

function getHelperPool(): NeonPool | PgPool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not set');
  }
  if (!helperPool) {
    helperPool = isNeonUrl(connectionString)
      ? new NeonPool({ connectionString, max: 5 })
      : new PgPool({ connectionString, max: 5, ssl: false });
  }
  return helperPool;
}

/**
 * A raw SQL fragment that can be embedded inside a tagged template.
 *
 * Mirrors `@neondatabase/serverless`'s `UnsafeRawSql`: `sql.unsafe(text)`
 * returns one of these, and the tagged template splices its `.sql` straight
 * into the query text instead of binding it as a parameter.
 *
 * Without this, `sql\`SELECT 1 FROM ${sql.unsafe(t)}\`` would produce
 * `SELECT 1 FROM $1` and Postgres would fail with a syntax error.
 */
export class UnsafeRawSql {
  sql: string;
  constructor(sql: string) {
    this.sql = sql;
  }
}

/** Type guard for an embedded raw SQL fragment. */
function isUnsafeRawSql(value: unknown): value is UnsafeRawSql {
  return value instanceof UnsafeRawSql ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as { sql?: unknown }).sql === 'string' &&
      (value as { sql?: unknown }).sql !== undefined);
}

/**
 * Build parameterized SQL from a tagged template.
 *
 * Identical API to `@neondatabase/serverless`'s `neon()` tagged template.
 * Supports interpolation `${value}` → $1, $2, ... placeholders.
 *
 * Values that are {@link UnsafeRawSql} fragments (produced by `sql.unsafe()`)
 * are spliced into the query text verbatim — this is how table and column
 * names are interpolated safely.
 */
async function runSql(
  strings: TemplateStringsArray,
  values: unknown[]
): Promise<Record<string, unknown>[]> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not set');
  }

  let queryText = '';
  const params: unknown[] = [];
  for (let i = 0; i < strings.length; i++) {
    queryText += strings[i];
    if (i < values.length) {
      const value = values[i];
      if (isUnsafeRawSql(value)) {
        // Raw fragment — splice verbatim, no placeholder.
        queryText += value.sql;
      } else {
        params.push(value);
        queryText += `$${params.length}`;
      }
    }
  }

  assertSqlSafe(queryText);

  const res = await getHelperPool().query(queryText, params as never[]);
  return res.rows as Record<string, unknown>[];
}

/**
 * Run a raw SQL string with bound parameters.
 *
 * Used by `sql.unsafe(query, params)`. The query text must never contain
 * user-supplied data — always pass values as bound parameters.
 */
async function runRawSql(
  queryText: string,
  params: unknown[]
): Promise<Record<string, unknown>[]> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not set');
  }

  assertSqlSafe(queryText);

  const res = await getHelperPool().query(queryText, params as never[]);
  return res.rows as Record<string, unknown>[];
}

/**
 * Backwards-compatible `neon()` factory matching `@neondatabase/serverless` API.
 *
 *   const sql = neon(DATABASE_URL);
 *   await sql`SELECT * FROM users WHERE id = ${id}`;
 *
 * Also exposes `sql.unsafe(query)` for embedding raw SQL (table/column names),
 * mirroring `@neondatabase/serverless`'s API.
 *
 * `sql.unsafe(query, params)` additionally supports the *standalone* form
 * used elsewhere in this codebase — executing raw SQL with bound parameters
 * and returning the rows directly. Pass a single argument to get an
 * embeddable fragment instead.
 */
export function neon(_connectionString?: string): NeonQueryFunction {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL environment variable is not set');
  }
  const tagged = (strings: TemplateStringsArray, ...values: unknown[]) =>
    runSql(strings, values);
  tagged.unsafe = (query: string, params?: unknown[]) => {
    // Single-argument call → embeddable fragment (native neon semantics).
    if (params === undefined) return new UnsafeRawSql(query);
    // Two-argument call → execute now and return the rows (local extension).
    return runRawSql(query, params);
  };
  return tagged as NeonQueryFunction;
}

/**
 * A long-lived Pool compatible with both NeonPool and PgPool.
 *
 * The constructor accepts either connection string or config object so existing
 * `new Pool({ connectionString })` / `new Pool(connectionString)` calls work
 * unchanged.
 */
export class Pool {
  private pool: NeonPool | PgPool;

  constructor(configOrString: string | { connectionString?: string; max?: number }) {
    const connectionString =
      typeof configOrString === 'string'
        ? configOrString
        : configOrString.connectionString;
    const max = typeof configOrString === 'string' ? 10 : configOrString.max ?? 10;

    if (!connectionString) {
      throw new Error('Pool: connectionString is required');
    }

    if (isNeonUrl(connectionString)) {
      this.pool = new NeonPool({ connectionString, max });
    } else {
      this.pool = new PgPool({ connectionString, max, ssl: false });
    }
  }

  /**
   * Run a query.
   *
   * Generic over the row shape so callers can declare the columns they select:
   *   const r = await pool.query<{ id: string; createdAt: Date }>(sql, params);
   *
   * The default row type is `any` (not `unknown`) so that existing call sites
   * that read specific columns keep compiling without a cast.
   */
  async query<T = any>(
    textOrStrings: string | TemplateStringsArray,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount?: number }> {
    // Support both: pool.query("SELECT $1", [1]) and pool.query`SELECT ${1}`
    if (Array.isArray(textOrStrings)) {
      // Tagged template form
      const strings = textOrStrings as unknown as TemplateStringsArray;
      const values = params ?? [];
      let queryText = '';
      const args: unknown[] = [];
      for (let i = 0; i < strings.length; i++) {
        queryText += strings[i];
        if (i < values.length) {
          args.push(values[i]);
          queryText += `$${args.length}`;
        }
      }
      return this.run<T>(queryText, args);
    }

    // String form
    return this.run<T>(textOrStrings as string, params ?? []);
  }

  /**
   * Execute a query against whichever backend pool is active.
   *
   * `NeonPool` and `PgPool` expose different `query` overloads, so the union
   * type cannot be called directly. This narrows to a single signature.
   */
  private async run<T>(queryText: string, params: unknown[]): Promise<{ rows: T[]; rowCount?: number }> {
    const res = await this.pool.query(queryText, params as never[]);
    return res as unknown as { rows: T[]; rowCount?: number };
  }

  async connect() {
    if ('connect' in this.pool) {
      return await (this.pool as PgPool).connect();
    }
    throw new Error('connect() not supported on NeonPool');
  }

  async end(): Promise<void> {
    if ('end' in this.pool) {
      await (this.pool as NeonPool | PgPool).end();
    }
  }
}

// ─── Type re-exports ────────────────────────────────────────────────────────────

/**
 * The shape of the SQL helper returned by {@link neon}.
 *
 * Mirrors `@neondatabase/serverless`'s `NeonQueryFunction` generic parameters
 * (`ArrayMode`, `FullResults`) so existing call sites that write
 * `NeonQueryFunction<false, false>` keep compiling, and additionally exposes
 * `unsafe()` for raw SQL with bound parameters.
 *
 * `Row` controls the shape of each returned row. It defaults to a permissive
 * record so call sites can read the columns they selected without a cast.
 */
export type NeonQueryFunction<
  ArrayMode extends boolean = false,
  FullResults extends boolean = false,
  Row = Record<string, any>,
> = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]>;
  /**
   * `unsafe(query)` returns an embeddable raw SQL fragment for use inside a
   * tagged template — the native `@neondatabase/serverless` behaviour.
   *
   * `unsafe(query, params)` executes the raw SQL immediately with bound
   * parameters and resolves to the rows.
   */
  unsafe(query: string): UnsafeRawSql;
  unsafe(query: string, params: unknown[]): Promise<Row[]>;
};

export const neonConfig = NeonConfig;
export const neonServerless = neonOriginal;

// ─── Shared singleton pool (for callers that want getPool()) ───────────────────

const globalForPool = globalThis as unknown as {
  __prismaticPool: Pool | undefined;
};

export function getPool(): Pool {
  if (!globalForPool.__prismaticPool) {
    globalForPool.__prismaticPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
    });
  }
  return globalForPool.__prismaticPool;
}

export async function closePool(): Promise<void> {
  if (globalForPool.__prismaticPool) {
    await globalForPool.__prismaticPool.end();
    globalForPool.__prismaticPool = undefined;
  }
  if (helperPool) {
    await helperPool.end().catch(() => {});
    helperPool = null;
  }
}

export async function gracefulShutdown(): Promise<void> {
  console.log('[db-pool] Shutting down pool...');
  await closePool();
  console.log('[db-pool] Pool closed.');
}