// ts-node (--no-config) compiles only imported files; pull in the Express
// Request augmentation (requestId, user) that errorResponse.ts relies on.
/// <reference path="../express.d.ts" />
import { expect } from 'chai';
import type { NextFunction, Request, Response } from 'express';
import {
  clearAllRateLimits,
  defaultRateLimit,
  getAllRateLimitEntries,
  lenientRateLimit,
  rateLimit,
  strictRateLimit,
  suspiciousPatternRateLimit,
} from '../middleware/rateLimiting';

type Limiter = (req: Request, res: Response, next: NextFunction) => void;

interface FakeResponse {
  body?: unknown;
  headers: Record<string, string>;
  statusCode?: number;
}

// TEST-NET-3 addresses (RFC 5737): public-looking, so getClientIp trusts req.ip,
// and never present in CF_TRUSTED_IPS.
let ipCounter = 0;
function nextIp(): string {
  ipCounter++;
  return `203.0.113.${ipCounter}`;
}

function makeReq(ip: string, sub?: string): Request {
  return {
    ip,
    get: () => undefined,
    headers: {},
    socket: { remoteAddress: ip },
    method: 'GET',
    path: '/test',
    originalUrl: '/test',
    ...(sub && { user: { sub } }),
  } as unknown as Request;
}

function call(limiter: Limiter, req: Request): { nextCalled: boolean; res: FakeResponse } {
  const fake: FakeResponse = { headers: {} };
  const res = {
    setHeader(name: string, value: string) {
      fake.headers[name] = value;
    },
    status(code: number) {
      fake.statusCode = code;
      return this;
    },
    json(body: unknown) {
      fake.body = body;
      return this;
    },
  } as unknown as Response;
  let nextCalled = false;
  limiter(req, res, () => {
    nextCalled = true;
  });
  return { nextCalled, res: fake };
}

/** Send `n` requests from one identity; return the last result. */
function burst(limiter: Limiter, req: Request, n: number) {
  let last = call(limiter, req);
  for (let i = 1; i < n; i++) {
    last = call(limiter, req);
  }
  return last;
}

describe('rateLimiting middleware', () => {
  beforeEach(() => {
    clearAllRateLimits();
  });

  describe('limits and windows for each exported limiter', () => {
    // defaultRateLimit picks its config when the module loads: the sandbox
    // config (5000/min) under NODE_ENV test or development, else 500/min.
    // `pnpm test:unit` pins NODE_ENV=test; other runners may load .env first.
    // The production config is also checked directly below.
    const sandbox = ['test', 'development'].includes(process.env.NODE_ENV ?? '');
    const defaultLimit = sandbox ? 5000 : 500;
    const cases: Array<{ name: string; limiter: Limiter; limit: number }> = [
      { name: 'defaultRateLimit', limiter: defaultRateLimit, limit: defaultLimit },
      { name: 'strictRateLimit', limiter: strictRateLimit, limit: 50 },
      { name: 'lenientRateLimit', limiter: lenientRateLimit, limit: 5000 },
      { name: 'suspiciousPatternRateLimit', limiter: suspiciousPatternRateLimit, limit: 20 },
    ];

    for (const { name, limiter, limit } of cases) {
      it(`${name}: allows ${limit} requests per 60s window, blocks request ${limit + 1}`, () => {
        const req = makeReq(nextIp());
        const before = Date.now();

        const atLimit = burst(limiter, req, limit);
        expect(atLimit.nextCalled).to.equal(true);
        expect(atLimit.res.headers['X-Rate-Limit-Limit']).to.equal(String(limit));
        expect(atLimit.res.headers['X-Rate-Limit-Remaining']).to.equal('0');

        // Window is 60s: the reset timestamp is ~60s after the first request.
        const resetSec = Number(atLimit.res.headers['X-Rate-Limit-Reset']);
        const windowSec = resetSec - Math.floor(before / 1000);
        expect(windowSec).to.be.within(59, 61);

        const over = call(limiter, req);
        expect(over.nextCalled).to.equal(false);
        expect(over.res.statusCode).to.equal(429);
      });
    }

    it('production default config allows 500 requests per 60s window', () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      let limiter: Limiter;
      try {
        limiter = rateLimit();
      } finally {
        if (prevEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = prevEnv;
        }
      }
      const req = makeReq(nextIp());
      const atLimit = burst(limiter, req, 500);
      expect(atLimit.nextCalled).to.equal(true);
      expect(atLimit.res.headers['X-Rate-Limit-Limit']).to.equal('500');
      expect(call(limiter, req).res.statusCode).to.equal(429);
    });

    it('resets the count once the window expires', async () => {
      const limiter = rateLimit({ windowMs: 50, maxRequests: 1 });
      const req = makeReq(nextIp());
      expect(call(limiter, req).nextCalled).to.equal(true);
      expect(call(limiter, req).res.statusCode).to.equal(429);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(call(limiter, req).nextCalled).to.equal(true);
    });
  });

  describe('429 response', () => {
    it('returns the standard error body plus rate_limit block and retry headers', () => {
      const limiter = rateLimit({ windowMs: 60_000, maxRequests: 2, message: 'slow down' });
      const req = makeReq(nextIp());
      burst(limiter, req, 2);
      const { nextCalled, res } = call(limiter, req);

      expect(nextCalled).to.equal(false);
      expect(res.statusCode).to.equal(429);
      expect(res.headers['X-Rate-Limit-Remaining']).to.equal('0');
      const retryAfter = Number(res.headers['X-Rate-Limit-Retry-After']);
      expect(retryAfter).to.be.within(1, 60);

      const body = res.body as {
        error: { code: string; message: string; details: Record<string, unknown> };
        rate_limit: Record<string, number>;
      };
      expect(body.error.code).to.equal('rate_limit_exceeded');
      expect(body.error.message).to.equal('slow down');
      expect(body.error.details).to.include({
        path: '/test',
        method: 'GET',
        retry_after: retryAfter,
      });
      expect(body.error.details.request_id).to.be.a('string');
      expect(body.rate_limit).to.deep.equal({
        limit: 2,
        remaining: 0,
        reset: Number(res.headers['X-Rate-Limit-Reset']),
        retry_after: retryAfter,
      });
    });
  });

  describe('key derivation', () => {
    it('keys an anonymous request by client IP', () => {
      const ip = nextIp();
      call(rateLimit({ maxRequests: 10 }), makeReq(ip));
      expect(getAllRateLimitEntries().map((e) => e.key)).to.deep.equal([`ip:${ip}`]);
    });

    it('keys an authenticated request by user sub, not IP', () => {
      const ip = nextIp();
      call(rateLimit({ maxRequests: 10 }), makeReq(ip, 'wallet-abc'));
      expect(getAllRateLimitEntries().map((e) => e.key)).to.deep.equal(['user:wallet-abc']);
    });

    it('applies keyPrefix to both IP and user keys', () => {
      const ip = nextIp();
      const limiter = rateLimit({ maxRequests: 10, keyPrefix: 'auth-login' });
      call(limiter, makeReq(ip));
      call(limiter, makeReq(ip, 'wallet-abc'));
      expect(getAllRateLimitEntries().map((e) => e.key)).to.have.members([
        `ip:auth-login:${ip}`,
        'user:auth-login:wallet-abc',
      ]);
    });

    it('gives each IP its own bucket', () => {
      const limiter = rateLimit({ maxRequests: 1 });
      const a = makeReq(nextIp());
      const b = makeReq(nextIp());
      expect(call(limiter, a).nextCalled).to.equal(true);
      expect(call(limiter, a).res.statusCode).to.equal(429);
      expect(call(limiter, b).nextCalled).to.equal(true);
    });

    it('one user shares a bucket across IPs', () => {
      const limiter = rateLimit({ maxRequests: 1 });
      expect(call(limiter, makeReq(nextIp(), 'wallet-xyz')).nextCalled).to.equal(true);
      expect(call(limiter, makeReq(nextIp(), 'wallet-xyz')).res.statusCode).to.equal(429);
    });
  });
});
