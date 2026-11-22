/// <reference path="./express.d.ts" />
// ts-node (mocha) compiles per file and misses the req.requestId augmentation without this.
import { randomUUID } from 'node:crypto';
import { trace } from '@opentelemetry/api';
import type { Request } from 'express';
import pino, { type Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { env } from './config/env';

/**
 * Structured application logger backed by Pino.
 *
 * - Prod/staging: JSON to stdout (picked up by journald via the systemd service).
 * - Development: pino-pretty for human-readable output.
 * - Tests: silenced to keep the Mocha reporter clean.
 *
 * The previous implementation used synchronous `fs.appendFileSync` on every
 * request and wrote raw request bodies to disk — that blocks the event loop
 * and leaks PII. Pino writes asynchronously and redacts authorization,
 * cookies, and common secret-bearing fields at serialization time.
 */

const isTest = env.NODE_ENV === 'test';
const isDev = env.NODE_ENV === 'development';

const transport = isDev
  ? {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
    }
  : undefined;

// Mixin injects the current trace/span id (if any) into every log line so
// structured logs correlate with OpenTelemetry traces.
const traceMixin = () => {
  const span = trace.getActiveSpan();
  if (!span) {
    return {};
  }
  const ctx = span.spanContext();
  return { trace_id: ctx.traceId, span_id: ctx.spanId };
};

/**
 * Redaction rules shared by app logs and request logs. Exported so tests can
 * build a capturing logger with the exact production rules.
 */
export const redactOptions = {
  paths: [
    'req.headers.authorization',
    'req.headers.cookie',
    'req.headers["x-api-key"]',
    'headers.authorization',
    'headers.cookie',
    'headers["x-api-key"]',
    'body.password',
    'body.token',
    'body.secret',
    'body.private_key',
    'body.privateKey',
    'body.privateKeyHex',
    'body.keypair',
    'body.seed',
    'body.mnemonic',
    'body.jwk',
    'body.jwt',
    'body.apiKey',
    'body.apiSecret',
    '*.password',
    '*.token',
    '*.secret',
    '*.private_key',
    '*.privateKey',
    '*.privateKeyHex',
    '*.keypair',
    '*.seed',
    '*.mnemonic',
    '*.jwk',
    '*.apiKey',
    '*.apiSecret',
  ],
  censor: '***REDACTED***',
};

export const logger = pino({
  level: isTest ? 'silent' : env.LOG_LEVEL,
  mixin: traceMixin,
  redact: redactOptions,
  ...(transport && { transport }),
});

/**
 * Build the request-logging middleware: one JSON line per request via
 * pino-http, carrying `req.id` (the X-Request-Id), `req.method`, `req.path`,
 * `res.statusCode` and `responseTime` (ms). `requestIdMiddleware` must run
 * first so `req.requestId` is set.
 *
 * The serializers are allowlists: headers, client IP and the query string
 * are never logged (ADR 0004 — no PII in logs, and query strings can carry
 * tokens). Bodies are NOT logged unless LOG_BODY=1 (dev only); the shared
 * `redact` rules then mask secret-bearing body fields.
 */
export const createRequestLogger = (baseLogger: Logger, logBody = env.LOG_BODY) =>
  pinoHttp({
    logger: baseLogger,
    genReqId: (req) => (req as Request).requestId ?? randomUUID(),
    serializers: {
      req: (req: { id: unknown; method: string; url?: string }) => ({
        id: req.id,
        method: req.method,
        path: (req.url ?? '').split('?')[0],
      }),
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
    },
    // customProps runs at request start and again on finish; express.json has
    // parsed the body only by the second call, so `body` binds once.
    customProps: (req) => {
      const body = (req as Request).body;
      return logBody && body !== undefined ? { body } : {};
    },
    customLogLevel: (req, res, err) => {
      if (err || res.statusCode >= 500) {
        return 'error';
      }
      // Client disconnect or socket timeout: pino-http logs "request aborted"
      // with the default 200 status, which must not read as healthy traffic.
      if (!res.writableEnded || req.readableAborted) {
        return 'warn';
      }
      return res.statusCode >= 400 ? 'warn' : 'info';
    },
  });

export const requestLogger = createRequestLogger(logger);

/**
 * Log an error with a message. Kept API-compatible with the previous
 * file-based logger so existing call sites don't need edits.
 */
export const logError = (message: string, error: unknown) => {
  if (error instanceof Error) {
    logger.error({ err: error }, message);
  } else {
    logger.error({ error }, message);
  }
};
