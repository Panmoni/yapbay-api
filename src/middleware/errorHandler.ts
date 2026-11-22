import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logError, logger } from '../logger';
import { AppError } from '../utils/appError';
import { sendAppError, sendErrorResponse, sendValidationError } from '../utils/errorResponse';
import { mapPgError } from '../utils/pgError';

function sendMappedPgError(
  req: Request,
  res: Response,
  mapped: NonNullable<ReturnType<typeof mapPgError>>,
): void {
  if (mapped.retryAfter !== undefined) {
    res.setHeader('Retry-After', String(mapped.retryAfter));
  }
  const body = {
    error: {
      code: mapped.code,
      message: mapped.message,
      details: {
        request_id: req.requestId ?? 'unknown',
        timestamp: new Date().toISOString(),
        path: req.originalUrl || req.path || '/',
        method: req.method || 'UNKNOWN',
        ...(mapped.retryAfter !== undefined && { retry_after: mapped.retryAfter }),
      },
      ...(mapped.fields && { fields: mapped.fields }),
    },
  };
  res.status(mapped.status).json(body);
}

/**
 * Map any thrown value onto a response:
 *
 * - `AppError` → its own status, code, and message (5xx logged as errors,
 *   4xx as warnings)
 * - PostgreSQL driver error → the whitelisted mapping from `mapPgError`
 * - anything else → 500 `internal_error` with a generic message. The raw
 *   error message is logged, never sent: it can carry SQL, file paths, or
 *   upstream response text.
 */
function sendHandledError(err: unknown, req: Request, res: Response, context: string): void {
  if (err instanceof AppError) {
    if (err.status >= 500) {
      logError(context, err);
    } else {
      // Expected client error, but still a server-side trace: e.g. a trade
      // rejected inside the offer lock is the only sign of concurrent depletion.
      logger.warn(
        { code: err.code, status: err.status, request_id: req.requestId },
        `${context}: ${err.message}`,
      );
    }
    sendAppError(req, res, err);
    return;
  }

  logError(context, err);

  const mapped = mapPgError(err);
  if (mapped) {
    sendMappedPgError(req, res, mapped);
    return;
  }

  sendErrorResponse(req, res, 500, 'internal_error', 'Internal server error');
}

/**
 * Wraps an async route handler to catch errors and respond appropriately.
 */
export const withErrorHandling = (handler: (req: Request, res: Response) => Promise<void>) => {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      sendHandledError(err, req, res, `Route ${req.method} ${req.path} failed`);
    }
  };
};

/**
 * Express 4-arg error middleware. Catches errors that escape route handlers
 * and `validate()` middleware, including stray `ZodError`s thrown from
 * services or inline parses.
 *
 * MUST be registered at the bottom of the middleware stack in `server.ts`,
 * after all routes.
 *
 * - `ZodError` → 400 validation_error (treated as a body validation failure)
 * - `AppError` → its status and code; PG errors and everything else as in
 *   `sendHandledError`
 */
export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 4th arg required by Express to recognize this as an error handler
  _next: NextFunction,
): void {
  if (res.headersSent) {
    // Response already started — Express default behavior is to close the
    // socket. Nothing useful we can do here.
    return;
  }

  if (err instanceof ZodError) {
    logError(`Stray ZodError in ${req.method} ${req.originalUrl}`, err);
    sendValidationError(req, res, 'body', err);
    return;
  }

  sendHandledError(err, req, res, `Unhandled error in ${req.method} ${req.originalUrl}`);
}
