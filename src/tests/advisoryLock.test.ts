import { expect } from 'chai';
import type { PoolClient } from 'pg';
import pool from '../db';
import {
  AdvisoryLockNamespace,
  acquireXactLock,
  advisoryLockKey,
  releaseSessionLock,
  tryAcquireSessionLock,
} from '../utils/advisoryLock';

describe('advisoryLock', () => {
  it('gives every namespace a unique 32-bit value', () => {
    const values: number[] = Object.values(AdvisoryLockNamespace);
    expect(new Set(values).size).to.equal(values.length);
    for (const v of values) {
      expect(advisoryLockKey(v)).to.equal(v);
    }
  });

  it('hashes string keys deterministically and rejects non-int32 numbers', () => {
    expect(advisoryLockKey('10.0.0.0/24')).to.equal(advisoryLockKey('10.0.0.0/24'));
    expect(advisoryLockKey('10.0.0.0/24')).to.not.equal(advisoryLockKey('10.0.1.0/24'));
    expect(() => advisoryLockKey(1.5)).to.throw(RangeError);
    expect(() => advisoryLockKey(2 ** 31)).to.throw(RangeError);
  });

  describe('against Postgres', () => {
    let a: PoolClient;
    let b: PoolClient;
    const key = 424_242;
    const [nsOne, nsTwo] = [
      AdvisoryLockNamespace.Idempotency,
      AdvisoryLockNamespace.SolanaAutoCancel,
    ];

    beforeEach(async () => {
      a = await pool.connect();
      b = await pool.connect();
    });

    afterEach(() => {
      // Destroy rather than pool the sessions, so no lock survives a failed test.
      a.release(true);
      b.release(true);
    });

    it('lets two namespaces take the same session key without blocking each other', async () => {
      expect(await tryAcquireSessionLock(a, nsOne, key)).to.equal(true);
      expect(await tryAcquireSessionLock(b, nsTwo, key)).to.equal(true);
      // Same namespace and key is still exclusive.
      expect(await tryAcquireSessionLock(b, nsOne, key)).to.equal(false);
      expect(await releaseSessionLock(a, nsOne, key)).to.equal(true);
      expect(await releaseSessionLock(a, nsOne, key)).to.equal(false);
    });

    it('lets a transaction lock in one namespace coexist with the same key in another', async () => {
      await a.query('BEGIN');
      await b.query('BEGIN');
      try {
        await acquireXactLock(a, nsOne, key);
        await b.query("SET LOCAL lock_timeout = '1s'");
        await acquireXactLock(b, nsTwo, key);
        // Same namespace and key from the other session times out.
        let code: string | undefined;
        try {
          await acquireXactLock(b, nsOne, key);
        } catch (error) {
          code = (error as { code?: string }).code;
          if (code !== '55P03') {
            throw error;
          }
        }
        expect(code).to.equal('55P03'); // lock_not_available
      } finally {
        await a.query('ROLLBACK');
        await b.query('ROLLBACK');
      }
    });
  });
});
