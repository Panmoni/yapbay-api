// Idempotency key middleware — replay-safe mutations for financial routes.
//
// Contract (documented in docs/api-ref.md):
// - Client sends `Idempotency-Key: <uuid-v4>` on POST/PUT that mutate state.
// - First call executes normally; response is cached for 24h (2xx only).
// - Repeat with same key + same body: server returns cached response.
// - Repeat with same key + *different* body: server returns 409 (hash mismatch).
// - Missing key on a protected route: server returns 400 in strict mode, or
//   passes through in permissive mode (set per-route).
//
// Correctness guarantees (from review fixes):
// - Cache rows are scoped to `(key, user_sub)` so one user cannot read
//   another user's cached response.
// - A first-time request claims its key before the handler runs: under a
//   pg advisory lock (txn-scoped, keyed on key||user_sub) it inserts
//   a pending placeholder row (NULL response). A concurrent same-key request
//   finds the placeholder, polls until the first request stores its
//   response, then replays it. If the first request is still running after
//   the wait budget, the racer gets 409 `idempotency_request_in_progress`.
//   The handler never runs twice for one key (PAN-519), with two stated
//   exceptions: the claim query fails (storage outage → fail open, below),
//   or a handler outlives PENDING_TTL.
// - A placeholder expires after PENDING_TTL, so one orphaned by a crashed
//   process or a dropped connection stops blocking its key on its own.
//   PENDING_TTL must exceed the longest handler: past it, a retry reclaims
//   the key and runs the handler again (logged as a lost placeholder).
// - Only 2xx responses are cached. 4xx/5xx drop the placeholder, so replays
//   re-execute and clients can recover from validation errors without
//   rotating the key. A waiting same-key request then claims the key.
// - The cache key hash is over canonicalized JSON (sorted keys, recursive)
//   plus the full `req.originalUrl`, so different `:id` params don't collide
//   and key order in the body is normalized.
// - Interception covers res.json, res.send, and res.end so handlers using any
//   of those methods (or returning raw strings) are all cached correctly.
//
// Storage: `idempotency_records` table (migrations 0035, 0036, 20261122-182320).

import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NextFunction, Response } from 'express';
import { withTransaction } from '../db';
import { logError, logger } from '../logger';
import { idempotencyCacheHits } from '../metrics';
import { AdvisoryLockNamespace, acquireXactLock } from '../utils/advisoryLock';
import { AppError } from '../utils/appError';
import { sendAppError } from '../utils/errorResponse';
import type { AuthenticatedRequest } from './auth';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface IdempotencyOptions {
  /**
   * How long a request waits for a concurrent same-key request to finish
   * before it gets 409 `idempotency_request_in_progress`. Default 5000 ms.
   */
  inProgressWaitMs?: number;
  /** When true, reject requests without an Idempotency-Key header (HTTP 400). */
  required?: boolean;
}

/** Lifetime of a pending placeholder. A completed row gets the usual 24 h. */
const PENDING_TTL = '5 minutes';
const DEFAULT_IN_PROGRESS_WAIT_MS = 5000;
const POLL_INTERVAL_MS = 100;

interface RecordRow {
  id: string;
  live: boolean;
  request_hash: string;
  response_body: unknown;
  response_status: number | null;
}

type ClaimResult =
  | { kind: 'claimed'; id: string }
  | { kind: 'conflict' }
  | { kind: 'pending' }
  | { kind: 'replay'; status: number; body: unknown };

/**
 * Deterministic JSON serialization: recursively sort object keys so
 * `{a:1,b:2}` and `{b:2,a:1}` produce the same hash. Arrays keep order.
 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

function hashRequest(method: string, url: string, body: unknown): string {
  const payload = `${method}\n${url}\n${canonicalize(body ?? null)}`;
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Look up the key under its advisory lock. A live row decides the outcome
 * (replay, conflict, or pending). Otherwise insert a pending placeholder —
 * replacing an expired row, which the partial unique index would block —
 * and hand its id to the caller, which now owns the key.
 */
async function claimKey(
  key: string,
  userSub: string | null,
  route: string,
  requestHash: string,
): Promise<ClaimResult> {
  return withTransaction(async (client) => {
    await acquireXactLock(client, AdvisoryLockNamespace.Idempotency, `${key}\0${userSub ?? ''}`);
    const lookup = await client.query<RecordRow>(
      `SELECT id, request_hash, response_status, response_body,
              expires_at > NOW() AS live
         FROM idempotency_records
        WHERE key = $1
          AND user_sub IS NOT DISTINCT FROM $2`,
      [key, userSub],
    );
    const row = lookup.rows[0];
    if (row?.live) {
      if (row.request_hash !== requestHash) {
        return { kind: 'conflict' };
      }
      if (row.response_status === null) {
        return { kind: 'pending' };
      }
      return { kind: 'replay', status: row.response_status, body: row.response_body };
    }
    if (row) {
      await client.query('DELETE FROM idempotency_records WHERE id = $1', [row.id]);
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO idempotency_records (key, user_sub, route, request_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '${PENDING_TTL}')
       RETURNING id`,
      [key, userSub, route, requestHash],
    );
    return { kind: 'claimed', id: inserted.rows[0].id };
  });
}

function sendInProgress(req: AuthenticatedRequest, res: Response): void {
  idempotencyCacheHits.inc({ outcome: 'in_progress' });
  res.setHeader('Retry-After', '1');
  sendAppError(
    req,
    res,
    new AppError(
      409,
      'idempotency_request_in_progress',
      'A request with this Idempotency-Key is still in progress. Retry shortly.',
    ),
  );
}

/**
 * Wrap a route (or router sub-tree) with idempotency semantics.
 */
export function idempotency(options: IdempotencyOptions = {}) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    // Only applies to mutating verbs.
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      next();
      return;
    }

    const rawKey = req.header('idempotency-key');

    if (!rawKey) {
      if (options.required) {
        sendAppError(
          req,
          res,
          new AppError(
            400,
            'missing_idempotency_key',
            'This endpoint requires an Idempotency-Key header (UUID v4).',
          ),
        );
        return;
      }
      next();
      return;
    }

    // Normalize: UUIDs are case-insensitive per RFC 4122; store lowercase
    // so key equality survives client casing differences.
    const key = rawKey.toLowerCase();
    if (!UUID_V4_RE.test(key)) {
      sendAppError(
        req,
        res,
        new AppError(400, 'invalid_idempotency_key', 'Idempotency-Key must be a UUID v4.'),
      );
      return;
    }

    const userSub = req.user?.sub ?? null;
    // Use originalUrl (includes :id params + query string) — req.route is
    // undefined at router-level middleware.
    const requestHash = hashRequest(req.method, req.originalUrl, req.body);
    const deadline = Date.now() + (options.inProgressWaitMs ?? DEFAULT_IN_PROGRESS_WAIT_MS);

    // Claim the key, or wait for a concurrent same-key request to finish.
    // `claimedId` is the placeholder row this request owns; null means
    // storage failed and the request runs without idempotency (fail open).
    let claimedId: string | null = null;
    let sawPending = false;
    // A waiter whose client disconnects stops waiting — it must not go on to
    // claim the key and run the handler for nobody.
    let waiterGone = false;
    const onWaiterClose = (): void => {
      waiterGone = true;
    };
    res.once('close', onWaiterClose);
    for (;;) {
      let result: ClaimResult;
      try {
        result = await claimKey(key, userSub, req.originalUrl, requestHash);
      } catch (err) {
        logError('idempotency lookup failed', err as Error);
        if (sawPending) {
          // Another request with this key is known to be in flight. Running
          // the handler now could execute it twice, so fail closed.
          sendInProgress(req, res);
          return;
        }
        // Storage unavailable — fail open (don't block the request), but
        // surface for ops. Idempotency degrades to best-effort in this window.
        break;
      }
      if (result.kind === 'claimed') {
        claimedId = result.id;
        break;
      }
      if (result.kind === 'conflict') {
        idempotencyCacheHits.inc({ outcome: 'conflict' });
        sendAppError(
          req,
          res,
          new AppError(
            409,
            'idempotency_key_conflict',
            'This Idempotency-Key was previously used with a different request body.',
          ),
        );
        return;
      }
      if (result.kind === 'replay') {
        idempotencyCacheHits.inc({ outcome: 'hit' });
        res.setHeader('Idempotent-Replayed', 'true');
        res.status(result.status).json(result.body);
        return;
      }
      // Pending: the first request is still running. If it ends non-2xx it
      // drops its placeholder and the next poll claims the key.
      sawPending = true;
      if (Date.now() >= deadline) {
        sendInProgress(req, res);
        return;
      }
      await sleep(POLL_INTERVAL_MS);
      if (waiterGone) {
        return;
      }
    }
    res.off('close', onWaiterClose);

    idempotencyCacheHits.inc({ outcome: 'miss' });

    // Capture the response body by intercepting json/send/end. Whatever the
    // handler emits first wins; subsequent interceptions are ignored.
    let captured: { body: unknown } | null = null;
    let closed = false;
    const capture = (body: unknown): void => {
      if (captured === null) {
        captured = { body };
        // The client already disconnected, so `finish` will never fire —
        // store the result now rather than leave the placeholder pending.
        if (closed) {
          finalize();
        }
      }
    };

    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    const origEnd = res.end.bind(res);

    res.json = (body: unknown) => {
      capture(body);
      return origJson(body);
    };
    // Express's res.send delegates to res.json for objects, but for strings
    // and Buffers it writes raw. Capture in both cases.
    // biome-ignore lint/suspicious/noExplicitAny: express send has an overloaded signature
    res.send = ((body?: any) => {
      if (body !== undefined) {
        capture(body);
      }
      return origSend(body);
      // biome-ignore lint/suspicious/noExplicitAny: preserving express signature
    }) as any;
    // biome-ignore lint/suspicious/noExplicitAny: express end has an overloaded signature
    res.end = ((chunk?: any, ...rest: any[]) => {
      if (chunk !== undefined && typeof chunk !== 'function') {
        capture(chunk);
      }
      return (origEnd as (...a: unknown[]) => Response)(chunk, ...rest);
      // biome-ignore lint/suspicious/noExplicitAny: preserving express signature
    }) as any;

    // Store the outcome once the handler has responded. Only cache 2xx —
    // 4xx/5xx drop the placeholder so the client can fix bad input and retry
    // without rotating the key.
    const releasePlaceholder = (): void => {
      if (claimedId === null) {
        return;
      }
      // Only our own placeholder, and only while it is still pending.
      withTransaction((client) =>
        client.query('DELETE FROM idempotency_records WHERE id = $1 AND response_status IS NULL', [
          claimedId,
        ]),
      ).catch((err) =>
        // The placeholder now blocks retries until PENDING_TTL expires.
        logError('idempotency placeholder release failed', err),
      );
    };

    let finalized = false;
    function finalize(): void {
      if (finalized) {
        return;
      }
      finalized = true;
      // The status actually sent, not the one at capture time: if res.json
      // threw after capture, the error handler's 500 is what the client saw.
      const status = res.statusCode;
      const c = captured as { body: unknown } | null;
      if (c === null || status < 200 || status >= 300) {
        releasePlaceholder();
        return;
      }
      // Serialize body to JSON string for JSONB storage. Non-JSON responses
      // (e.g. raw html/buffer) are wrapped so they survive round-trip.
      // `?? null` keeps `res.json(undefined)` from becoming SQL NULL, which the
      // pending-consistency CHECK rejects. This runs inside a `finish`
      // listener, so a throw (BigInt, circular) must not escape.
      let bodyJson: string;
      try {
        bodyJson =
          typeof c.body === 'string' || Buffer.isBuffer(c.body)
            ? JSON.stringify({ _raw: c.body.toString() })
            : JSON.stringify(c.body ?? null);
      } catch (err) {
        logError('idempotency response not serializable', err);
        releasePlaceholder();
        return;
      }
      withTransaction(async (client) => {
        if (claimedId !== null) {
          // Fill in our placeholder and give it the full 24 h lifetime. The
          // `response_status IS NULL` guard stops a placeholder that expired
          // and was re-claimed by a retry from being overwritten twice.
          const updated = await client.query(
            `UPDATE idempotency_records
                SET response_status = $2,
                    response_body = $3::jsonb,
                    expires_at = NOW() + INTERVAL '24 hours'
              WHERE id = $1
                AND response_status IS NULL`,
            [claimedId, status, bodyJson],
          );
          if (updated.rowCount === 0) {
            // Our placeholder expired and was reclaimed or swept: a retry may
            // have executed the handler a second time. Make it visible.
            logError(
              'idempotency placeholder lost before store',
              new Error(`placeholder ${claimedId} expired before the handler finished`),
            );
          }
          return;
        }
        // No placeholder (the claim failed open). INSERT … ON CONFLICT DO
        // NOTHING against whichever partial unique index matches
        // (user_sub NULL → anon_key; NOT NULL → user_key); first write wins.
        if (userSub === null) {
          await client.query(
            `INSERT INTO idempotency_records
               (key, user_sub, route, request_hash, response_status, response_body)
             VALUES ($1, NULL, $2, $3, $4, $5::jsonb)
             ON CONFLICT (key) WHERE user_sub IS NULL DO NOTHING`,
            [key, req.originalUrl, requestHash, status, bodyJson],
          );
        } else {
          await client.query(
            `INSERT INTO idempotency_records
               (key, user_sub, route, request_hash, response_status, response_body)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)
             ON CONFLICT (key, user_sub) WHERE user_sub IS NOT NULL DO NOTHING`,
            [key, userSub, req.originalUrl, requestHash, status, bodyJson],
          );
        }
      }).catch((err) => logError('idempotency store failed', err as Error));
    }

    res.on('finish', finalize);
    // A dropped connection fires `close` without `finish`. If the handler has
    // already responded, store that; if it is still running, `capture` stores
    // it later. Never release the placeholder here: the handler may yet
    // commit, and releasing would let a retry execute it a second time.
    res.on('close', () => {
      closed = true;
      if (captured !== null) {
        finalize();
      }
    });

    next();
  };
}

/** Purge expired idempotency rows. Intended to be called on an hourly cron. */
export async function sweepExpiredIdempotencyRecords(): Promise<number> {
  const { query } = await import('../db');
  const rows = await query('DELETE FROM idempotency_records WHERE expires_at < NOW() RETURNING 1');
  const deleted = rows.length;
  if (deleted > 0) {
    logger.info({ deleted }, 'idempotency sweep');
  }
  return deleted;
}

// Exposed for tests.
export const _internals = { canonicalize, hashRequest, UUID_V4_RE, generateKey: randomUUID };
