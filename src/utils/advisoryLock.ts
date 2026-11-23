// The only place in src/ that issues pg_advisory_* calls.
//
// Postgres advisory locks share one key space per database. Every lock here
// uses the two-int form (namespace, key), so two features can only collide if
// they share a namespace. Each purpose gets its own value in the closed list
// below, and a test enforces that the values stay unique.

import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

/**
 * One value per lock purpose. Values must stay unique (advisoryLock.test.ts
 * enforces it) and must never be renumbered while a deployed process may still
 * hold the old one. Keys within a namespace are 32-bit, so a string key has a
 * narrower hash space than a full 64-bit key — fine for serialisation, where a
 * collision only costs a wait.
 */
export const AdvisoryLockNamespace = {
  /** Per-network Solana auto-cancel run (session-scoped). Key: network id. */
  SolanaAutoCancel: 334_001,
  /** Idempotency-Key replay guard (txn-scoped). Key: key + user sub. */
  Idempotency: 334_002,
  /** Cloudflare /24 subnet-ban escalation (txn-scoped). Key: CIDR. */
  CloudflareSubnetBan: 334_003,
} as const;

export type AdvisoryLockNamespace =
  (typeof AdvisoryLockNamespace)[keyof typeof AdvisoryLockNamespace];

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/**
 * Map a lock key to the signed 32-bit int Postgres expects. Integers pass
 * through; strings hash to the first 4 bytes of their sha256. A string hash
 * collision only serialises two unrelated callers in the same namespace — it
 * never lets one release the other's lock.
 */
export function advisoryLockKey(key: number | string): number {
  if (typeof key === 'string') {
    return createHash('sha256').update(key).digest().readInt32BE(0);
  }
  if (!Number.isInteger(key) || key < INT32_MIN || key > INT32_MAX) {
    throw new RangeError(`Advisory lock key must be a 32-bit integer, got ${key}`);
  }
  return key;
}

/**
 * Block until the lock is held. Released automatically at COMMIT/ROLLBACK, so
 * the client must be inside a transaction.
 */
export async function acquireXactLock(
  client: PoolClient,
  namespace: AdvisoryLockNamespace,
  key: number | string,
): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [namespace, advisoryLockKey(key)]);
}

/**
 * Try to take a session-scoped lock without blocking. The lock outlives any
 * transaction: the caller must release it with `releaseSessionLock` on the
 * same client, and must not return a client to the pool while it may still
 * hold the lock.
 */
export async function tryAcquireSessionLock(
  client: PoolClient,
  namespace: AdvisoryLockNamespace,
  key: number | string,
): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_lock($1, $2) AS locked',
    [namespace, advisoryLockKey(key)],
  );
  const row = rows[0];
  if (!row) {
    throw new Error('pg_try_advisory_lock returned no row');
  }
  return row.locked;
}

/** Release a session-scoped lock. Returns false when this session did not hold it. */
export async function releaseSessionLock(
  client: PoolClient,
  namespace: AdvisoryLockNamespace,
  key: number | string,
): Promise<boolean> {
  const { rows } = await client.query<{ unlocked: boolean }>(
    'SELECT pg_advisory_unlock($1, $2) AS unlocked',
    [namespace, advisoryLockKey(key)],
  );
  const row = rows[0];
  if (!row) {
    throw new Error('pg_advisory_unlock returned no row');
  }
  return row.unlocked;
}
