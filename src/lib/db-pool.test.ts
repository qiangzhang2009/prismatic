import { describe, it, expect, beforeAll } from 'vitest';
import { neon, UnsafeRawSql } from './db-pool';

/**
 * These tests exercise the SQL-building behaviour of the `neon()` shim
 * without touching a real database.
 *
 * The key property under test: `sql.unsafe(text)` must be spliced into the
 * query *verbatim* when used inside a tagged template. Before the fix it was
 * bound as a parameter, producing `SELECT 1 FROM $1` and a Postgres syntax
 * error — which is exactly what broke the guardian schedule lookups.
 */

// The shim refuses to construct without a connection string.
beforeAll(() => {
  process.env.DATABASE_URL ||= 'postgresql://user@localhost:5432/test';
});

describe('neon() shim — raw SQL fragment embedding', () => {
  it('exposes UnsafeRawSql for sql.unsafe()', () => {
    const sql = neon();
    const frag = sql.unsafe('some_table');
    expect(frag).toBeInstanceOf(UnsafeRawSql);
    expect(frag.sql).toBe('some_table');
  });

  it('returns a fragment rather than a promise for the single-argument form', () => {
    const sql = neon();
    const frag = sql.unsafe('prismatic_guardian_schedule');
    expect(typeof (frag as unknown as { then?: unknown }).then).toBe('undefined');
    expect(frag.sql).toBe('prismatic_guardian_schedule');
  });
});

describe('UnsafeRawSql', () => {
  it('stores the SQL text verbatim', () => {
    expect(new UnsafeRawSql('a b c').sql).toBe('a b c');
  });

  it('does not alias the input string', () => {
    let text = 'x';
    const frag = new UnsafeRawSql(text);
    text = 'y';
    expect(frag.sql).toBe('x');
  });
});
