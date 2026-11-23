import type { PoolClient } from 'pg';
import { withTransaction } from '../db';
import type { AuthenticatedRequest } from '../middleware/auth';
import { AppError } from '../utils/appError';

/** Who made an admin write, and the HTTP request it came from. */
export interface AdminActor {
  actorId: string;
  requestId: string | null;
}

/** What an admin write changed. `before` is null for a create, `after` for a delete. */
export interface AdminAuditChange {
  action: string;
  after: unknown;
  before: unknown;
  targetId: string | number;
  targetType: string;
}

/**
 * The actor for an admin route: the admin JWT subject and the request id.
 * Fails closed with 403 when the request carries no admin subject, so an
 * admin write can never be recorded without knowing who made it.
 */
export function adminActor(req: AuthenticatedRequest): AdminActor {
  const sub = req.user?.sub;
  if (req.user?.role !== 'admin' || typeof sub !== 'string' || sub === '') {
    throw new AppError(403, 'forbidden', 'Forbidden');
  }
  return { actorId: sub, requestId: req.requestId ?? null };
}

function toJson(image: unknown): string | null {
  return image === null || image === undefined ? null : JSON.stringify(image);
}

/**
 * Run an admin write and record its admin_audit_log entry in one transaction.
 *
 * `write` makes the change through the client it is given and returns its
 * result plus what it changed. The entry is inserted after `write` returns,
 * in the same transaction: if `write` throws or the insert fails, both roll
 * back, so a committed admin write always has exactly one entry and a failed
 * one has none.
 *
 * The transaction also sets yapbay.actor and yapbay.source = 'admin', so the
 * status history rows the write produces name the admin too.
 *
 * What `write` must do, which nothing here can check:
 * - make every query through `client`; a query on the pool (`query`,
 *   `withTransaction`) commits on its own, outside this transaction and
 *   without the actor settings
 * - read the before image with SELECT … FOR UPDATE, so it is the row the
 *   write actually replaced
 * - keep secrets (password hashes, tokens, keys) out of `before`/`after`:
 *   the log is append-only, so an image can never be redacted
 *
 * Every admin write route must go through this; the route validation
 * contract test fails on an admin write route that does not.
 */
export async function runAdminWrite<T>(
  actor: AdminActor,
  write: (client: PoolClient) => Promise<{ result: T; audit: AdminAuditChange }>,
): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(
      `SELECT set_config('yapbay.actor', $1, true), set_config('yapbay.source', 'admin', true)`,
      [actor.actorId],
    );
    const { result, audit } = await write(client);
    await client.query(
      `INSERT INTO admin_audit_log
         (actor_id, action, target_type, target_id, before, after, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        actor.actorId,
        audit.action,
        audit.targetType,
        String(audit.targetId),
        toJson(audit.before),
        toJson(audit.after),
        actor.requestId,
      ],
    );
    return result;
  });
}
