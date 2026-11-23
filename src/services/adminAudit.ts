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
 *
 * Today the subject is the one shared ADMIN_USERNAME (src/routes/auth/admin.ts),
 * so the log names that credential, not a person: it tells admins apart only
 * once each has their own login.
 */
export function adminActor(req: AuthenticatedRequest): AdminActor {
  const sub = req.user?.sub;
  if (req.user?.role !== 'admin' || typeof sub !== 'string' || sub === '') {
    throw new AppError(403, 'forbidden', 'Forbidden');
  }
  return { actorId: sub, requestId: req.requestId ?? null };
}

// null means "no row" (a create has no before, a delete no after). undefined
// is refused: it is what rows[0] gives when a SELECT or RETURNING matched
// nothing, and logging it as "no row" would record an update as a create.
function toJson(image: unknown, field: 'before' | 'after'): string | null {
  if (image === null) {
    return null;
  }
  const json = image === undefined ? undefined : JSON.stringify(image);
  if (json === undefined) {
    throw new Error(`admin audit: ${field} must be a row or null`);
  }
  return json;
}

function targetKey(id: string | number): string {
  if ((typeof id === 'string' && id !== '') || Number.isSafeInteger(id)) {
    return String(id);
  }
  throw new Error(`admin audit: invalid targetId ${String(id)}`);
}

/**
 * Run an admin write and record its admin_audit_log entry in one transaction.
 *
 * `write` makes the change through the client it is given and returns its
 * result plus what it changed. The entry is inserted after `write` returns,
 * in the same transaction: if `write` throws or the insert fails, both roll
 * back, so a committed admin write always has exactly one entry and a failed
 * one has none. A rejected attempt (say a finalized-row guard raising YB001)
 * therefore leaves no entry either; only the error log records it.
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
 * - keep secrets (password hashes, tokens, keys) out of `before`/`after`,
 *   and never image a whole accounts row (email, phone, telegram): image the
 *   changed columns and the key. The log is append-only, so an image can
 *   never be redacted. Trade, escrow and offer rows may go in whole; their
 *   status history already holds the same columns.
 *
 * Every admin write route must go through this; the route validation
 * contract test fails on an admin write route that does not, and on any
 * other INSERT INTO admin_audit_log.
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
        targetKey(audit.targetId),
        toJson(audit.before, 'before'),
        toJson(audit.after, 'after'),
        actor.requestId,
      ],
    );
    return result;
  });
}
