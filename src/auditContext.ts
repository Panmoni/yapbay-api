import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import type { PoolClient } from 'pg';

/**
 * Who is writing, for the status history tables' actor and source columns
 * (migrations/20261123-132523-add-status-history-tables.sql). The history
 * triggers read the transaction-local settings yapbay.actor and yapbay.source;
 * this module carries the values through the async call chain so the database
 * layer can set them on every write.
 *
 * Advisory only: any session can set these settings, so they say which code
 * path wrote a row, never who was authorised to.
 */
export type AuditSource =
  | 'api'
  | 'admin'
  | 'deadline'
  | 'solana_auto_cancel'
  | 'escrow_monitor'
  | 'listener';

export interface AuditContext {
  /** Wallet address or account id; absent for system jobs and anonymous calls. */
  actor?: string;
  source: AuditSource;
}

const storage = new AsyncLocalStorage<AuditContext>();

/** Run `fn` with `context` as the audit context of everything it awaits. */
export function runWithAuditContext<T>(context: AuditContext, fn: () => T): T {
  return storage.run(context, fn);
}

/**
 * Wrap a callback (an event handler, say) so each call runs in `context`.
 * Event emitters call listeners in the emitter's context, not the one that
 * registered them, so a listener must carry its own.
 */
export function withAuditContext<A extends unknown[], R>(
  context: AuditContext,
  fn: (...args: A) => R,
): (...args: A) => R {
  return (...args) => storage.run(context, () => fn(...args));
}

/**
 * Express middleware: every write a route makes records source 'api'.
 * requireJWT re-enters the context with the caller as actor. Mount it after
 * the body parser, whose stream callbacks would drop an earlier context.
 */
export function apiAuditContext(_req: Request, _res: Response, next: NextFunction): void {
  runWithAuditContext({ source: 'api' }, next);
}

export function currentAuditContext(): AuditContext | undefined {
  return storage.getStore();
}

/**
 * Set yapbay.actor and yapbay.source for the open transaction on `client`.
 * `set_config(..., true)` is transaction-local: outside a transaction it lasts
 * one statement, so call this after BEGIN. No-op without a context.
 */
export async function applyAuditSettings(
  client: Pick<PoolClient, 'query'>,
  context: AuditContext | undefined = currentAuditContext(),
): Promise<void> {
  if (!context) {
    return;
  }
  await client.query(
    `SELECT set_config('yapbay.actor', $1, true), set_config('yapbay.source', $2, true)`,
    [context.actor ?? '', context.source],
  );
}
