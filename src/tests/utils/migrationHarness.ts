// Shared harness for tests that exercise migration-installed triggers and
// constraints against the live test database.
//
// `useRollbackClient()` registers mocha hooks on the enclosing describe: one
// pooled client for the block, BEGIN before every test, ROLLBACK after it.
// Nothing a test writes survives, which matters because finalized rows and
// status history rows cannot be deleted once written.
//
// `expectRejected` / `expectAccepted` run one statement inside a SAVEPOINT so
// an expected failure leaves the outer test transaction usable.

import { expect } from 'chai';
import type { PoolClient } from 'pg';
import pool from '../../db';

interface PgErr {
  code?: string;
  message?: string;
}

/** Returns a getter for the block's client; valid inside tests and hooks. */
export function useRollbackClient(): () => PoolClient {
  let client: PoolClient | undefined;

  before(async () => {
    client = await pool.connect();
  });

  beforeEach(async () => {
    await client?.query('BEGIN');
  });

  afterEach(async () => {
    await client?.query('ROLLBACK');
  });

  after(() => {
    client?.release();
    client = undefined;
  });

  return () => {
    if (!client) {
      throw new Error('useRollbackClient: client used outside a test or hook');
    }
    return client;
  };
}

/**
 * Runs a statement that must fail. Asserts the SQLSTATE (and the message, when
 * given) and returns the error. The statement's effects are rolled back to a
 * savepoint; the outer transaction stays open.
 */
export async function expectRejected(
  client: PoolClient,
  sql: string,
  params: unknown[],
  expected: { code: string; message?: RegExp },
): Promise<PgErr> {
  await client.query('SAVEPOINT expect_rejected');
  try {
    await client.query(sql, params);
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT expect_rejected');
    const pgErr = err as PgErr;
    expect(pgErr.code, `SQLSTATE for: ${sql}`).to.equal(expected.code);
    if (expected.message) {
      expect(pgErr.message).to.match(expected.message);
    }
    return pgErr;
  }
  await client.query('ROLLBACK TO SAVEPOINT expect_rejected');
  throw new Error(`expected statement to be rejected with ${expected.code}: ${sql}`);
}

/** Runs a statement that must succeed and returns its row count. */
export async function expectAccepted(
  client: PoolClient,
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const res = await client.query(sql, params);
  return res.rowCount ?? 0;
}

/** SQLSTATEs the migrations under test raise. */
export const SQLSTATE = {
  checkViolation: '23514',
  foreignKeyViolation: '23503',
  uniqueViolation: '23505',
  raiseException: 'P0001',
  /** Custom code from migrations 0038 and later: "yapbay: finalized row". */
  finalizedRow: 'YB001',
} as const;
