import type { NextFunction, Request, Response } from 'express';
import { logger } from '../logger';
import { AppError } from '../utils/appError';
import { sendAppError } from '../utils/errorResponse';

/**
 * Host-header allowlist middleware.
 *
 * Rejects any request whose `Host` header (and `X-Forwarded-Host`, when
 * present) names a host outside the allowlist, with 400, before routing. This
 * stops a forged Host from reaching code that builds absolute URLs. With
 * `trust proxy` set, Express reads `req.hostname` from `X-Forwarded-Host`, so
 * that header is checked too.
 *
 * Configured by `ALLOWED_HOSTS`: a comma-separated list of hostnames, matched
 * case-insensitively with any port and one trailing dot ignored (e.g.
 * `api.yapbay.com,localhost`). IPv6 literals need brackets (`[::1]`).
 * Unset or empty disables the check, and logs a warning in production.
 *
 * Health probes (`/health`, `/health/*`) and `/metrics` always pass, so a
 * container probe or metrics scraper keeps working whatever Host it sends.
 * `/metrics` has its own bearer-token check and builds no URLs.
 */
export function createHostAllowlist(
  allowedHostsEnv: string | undefined,
): (req: Request, res: Response, next: NextFunction) => void {
  const allowed = new Set(
    (allowedHostsEnv ?? '')
      .split(',')
      .map((h) => normalizeHost(h))
      .filter(Boolean),
  );

  if (allowed.size === 0) {
    if (process.env.NODE_ENV === 'production') {
      logger.warn('ALLOWED_HOSTS is not set; Host-header validation is disabled');
    }
    return (_req, _res, next) => next();
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.path === '/health' || req.path.startsWith('/health/') || req.path === '/metrics') {
      next();
      return;
    }

    const host = req.headers.host;
    const forwardedHost = req.headers['x-forwarded-host'];
    const forwardedHosts =
      forwardedHost === undefined
        ? []
        : (Array.isArray(forwardedHost) ? forwardedHost : [forwardedHost]).flatMap((v) =>
            v.split(','),
          );

    const candidates = [host, ...forwardedHosts];
    const ok = candidates.every((h) => h !== undefined && allowed.has(normalizeHost(h)));

    if (!ok) {
      sendAppError(
        req,
        res,
        new AppError(400, 'invalid_host', 'Host header is missing or not allowed'),
      );
      return;
    }

    next();
  };
}

/**
 * Lowercase a Host value, strip any port and one trailing dot (the FQDN form
 * `api.yapbay.com.`); keeps the brackets on an IPv6 literal.
 */
function normalizeHost(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? '' : value.slice(0, end + 1);
  }
  const host = value.split(':')[0] ?? '';
  return host.endsWith('.') ? host.slice(0, -1) : host;
}
