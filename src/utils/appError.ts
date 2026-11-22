/**
 * Closed set of machine-readable error codes. Every error response the API
 * sends carries exactly one of these in `error.code`, so clients branch on
 * the code instead of matching message strings (messages may change wording
 * at any time; codes may not).
 *
 * Adding a code is a contract change: append it here and the OpenAPI
 * `ErrorResponse` schema picks it up. Renaming or removing one breaks clients.
 */
export const ERROR_CODES = [
  // 400 — request shape and values
  'validation_error',
  'missing_field',
  'invalid_value',
  'invalid_amount',
  'invalid_network',
  'invalid_state_transition',
  'missing_idempotency_key',
  'invalid_idempotency_key',
  // identity and access (mostly 401 / 403)
  'unauthorized',
  'forbidden',
  'wallet_claim_missing',
  'https_required',
  'ip_blocked',
  // 404
  'not_found',
  // 409 and domain rules
  'conflict',
  'idempotency_key_conflict',
  'idempotency_request_in_progress',
  'referenced_resource_missing',
  'resource_finalized',
  'retry_conflict',
  'offer_unavailable',
  'offer_has_active_trades',
  'self_trade',
  'trade_not_cancellable',
  // 429
  'rate_limit_exceeded',
  // 5xx
  'internal_error',
  'response_validation_error',
  'network_unavailable',
  'prices_unavailable',
  'service_unavailable',
  // appended after the original set (new codes go at the end)
  'invalid_host', // 400 — Host / X-Forwarded-Host not in ALLOWED_HOSTS
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * An error the API reports to the client as-is: HTTP status, stable code,
 * client-safe message, and optional extra context merged into
 * `error.details`. Throw it from a `withErrorHandling` handler, pass it to
 * `next()` from middleware, or send it directly with `sendAppError`.
 *
 * The message is sent to the client verbatim — never put raw driver or
 * upstream error text in it.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
