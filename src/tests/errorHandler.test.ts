/// <reference path="../express.d.ts" />
// Unit tests for the AppError → response mapping in errorHandler.ts.
// Pure: fake req/res objects, no DB, no network.

import { expect } from 'chai';
import type { NextFunction, Request, Response } from 'express';
import { globalErrorHandler, withErrorHandling } from '../middleware/errorHandler';
import { AppError } from '../utils/appError';

interface Captured {
  body: unknown;
  status: number | undefined;
}

function fakeReq(): Request {
  return {
    method: 'GET',
    originalUrl: '/trades/42',
    path: '/trades/42',
    requestId: 'req_test',
  } as unknown as Request;
}

function fakeRes(): { captured: Captured; res: Response } {
  const captured: Captured = { status: undefined, body: undefined };
  const res = {
    headersSent: false,
    setHeader() {
      return res;
    },
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(body: unknown) {
      captured.body = body;
      return res;
    },
  } as unknown as Response;
  return { captured, res };
}

const noopNext = (() => undefined) as NextFunction;

interface ErrorBody {
  error: { code: string; message: string; details: Record<string, unknown> };
}

describe('globalErrorHandler', () => {
  it('maps an AppError to its status, code, message, and extra details', () => {
    const { captured, res } = fakeRes();
    const err = new AppError(404, 'not_found', 'Trade not found', { reason: 'no trade 42' });

    globalErrorHandler(err, fakeReq(), res, noopNext);

    expect(captured.status).to.equal(404);
    const body = captured.body as ErrorBody;
    expect(body.error.code).to.equal('not_found');
    expect(body.error.message).to.equal('Trade not found');
    expect(body.error.details.reason).to.equal('no trade 42');
    expect(body.error.details.request_id).to.equal('req_test');
    expect(body.error.details.path).to.equal('/trades/42');
  });

  it('never lets AppError details overwrite the standard detail keys', () => {
    const { captured, res } = fakeRes();
    const err = new AppError(400, 'invalid_value', 'Bad', { request_id: 'spoofed', path: '/x' });

    globalErrorHandler(err, fakeReq(), res, noopNext);

    const body = captured.body as ErrorBody;
    expect(body.error.details.request_id).to.equal('req_test');
    expect(body.error.details.path).to.equal('/trades/42');
  });

  it('maps an unknown error to a generic 500 internal_error without leaking its message', () => {
    const { captured, res } = fakeRes();
    const err = new Error('relation "secret_table" does not exist at /app/src/db.ts:12');

    globalErrorHandler(err, fakeReq(), res, noopNext);

    expect(captured.status).to.equal(500);
    const body = captured.body as ErrorBody;
    expect(body.error.code).to.equal('internal_error');
    expect(body.error.message).to.equal('Internal server error');
    expect(JSON.stringify(body)).to.not.include('secret_table');
  });

  it('maps a thrown non-Error value to a generic 500', () => {
    const { captured, res } = fakeRes();

    globalErrorHandler('boom', fakeReq(), res, noopNext);

    expect(captured.status).to.equal(500);
    expect((captured.body as ErrorBody).error.code).to.equal('internal_error');
  });
});

describe('withErrorHandling', () => {
  it('maps a thrown AppError to its response', async () => {
    const { captured, res } = fakeRes();
    const wrapped = withErrorHandling(async () => {
      throw new AppError(403, 'forbidden', 'Not your trade');
    });

    await wrapped(fakeReq(), res);

    expect(captured.status).to.equal(403);
    const body = captured.body as ErrorBody;
    expect(body.error.code).to.equal('forbidden');
    expect(body.error.message).to.equal('Not your trade');
  });

  it('maps an unknown thrown error to a generic 500 without leaking its message', async () => {
    const { captured, res } = fakeRes();
    const wrapped = withErrorHandling(async () => {
      throw new Error('ECONNREFUSED 10.0.0.5:5432');
    });

    await wrapped(fakeReq(), res);

    expect(captured.status).to.equal(500);
    const body = captured.body as ErrorBody;
    expect(body.error.code).to.equal('internal_error');
    expect(body.error.message).to.equal('Internal server error');
    expect(JSON.stringify(body)).to.not.include('10.0.0.5');
  });

  it('still maps a PostgreSQL unique violation to 409 conflict', async () => {
    const { captured, res } = fakeRes();
    const wrapped = withErrorHandling(async () => {
      throw Object.assign(new Error('duplicate key'), {
        code: '23505',
        detail: 'Key (email)=(a@b.com) already exists.',
      });
    });

    await wrapped(fakeReq(), res);

    expect(captured.status).to.equal(409);
    expect((captured.body as ErrorBody).error.code).to.equal('conflict');
  });
});
