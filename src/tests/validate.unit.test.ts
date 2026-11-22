/// <reference path="../express.d.ts" />
// Unit tests for the validate() request middleware: declared schemas parse
// their target, undeclared params/query/body default to strict-empty, and
// headers are never defaulted. Pure: fake req/res objects, no DB.

import { expect } from 'chai';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { type SchemaFactory, type SchemaMap, validate } from '../middleware/validate';

interface Outcome {
  body: unknown;
  nextCalled: boolean;
  req: Request;
  status: number | undefined;
}

function run(
  schemas: SchemaMap | SchemaFactory,
  input: { body?: unknown; headers?: object; params?: object; query?: object },
): Outcome {
  const req = {
    body: input.body ?? {},
    headers: input.headers ?? {},
    method: 'GET',
    originalUrl: '/x',
    params: input.params ?? {},
    path: '/x',
    query: input.query ?? {},
    requestId: 'req_test',
  } as unknown as Request;
  const outcome: Outcome = { body: undefined, nextCalled: false, req, status: undefined };
  const res = {
    json(b: unknown) {
      outcome.body = b;
      return res;
    },
    status(code: number) {
      outcome.status = code;
      return res;
    },
  } as unknown as Response;
  const next: NextFunction = () => {
    outcome.nextCalled = true;
  };
  validate(schemas)(req, res, next);
  return outcome;
}

function errorOf(o: Outcome): { code: string; message: string } {
  return (o.body as { error: { code: string; message: string } }).error;
}

describe('validate() middleware', () => {
  it('passes a request with no input when the route declares nothing', () => {
    const o = run({}, {});
    expect(o.nextCalled).to.equal(true);
    expect(o.status).to.equal(undefined);
  });

  it('rejects an undeclared query parameter with 400 validation_error', () => {
    const o = run({}, { query: { foo: '1' } });
    expect(o.nextCalled).to.equal(false);
    expect(o.status).to.equal(400);
    expect(errorOf(o).code).to.equal('validation_error');
    expect(errorOf(o).message).to.equal('Invalid request query');
  });

  it('rejects a body on a route that declares none', () => {
    const o = run({}, { body: { amount: '1' } });
    expect(o.status).to.equal(400);
    expect(errorOf(o).message).to.equal('Invalid request body');
  });

  it('rejects an undeclared path param', () => {
    const o = run({}, { params: { id: '7' } });
    expect(o.status).to.equal(400);
    expect(errorOf(o).message).to.equal('Invalid request params');
  });

  it('uses a declared schema instead of the strict-empty default', () => {
    const o = run(
      { query: z.strictObject({ limit: z.coerce.number() }) },
      { query: { limit: '5' } },
    );
    expect(o.nextCalled).to.equal(true);
    expect(o.req.query).to.deep.equal({ limit: 5 });
  });

  it('still defaults the other targets when one is declared', () => {
    const o = run(
      { body: z.strictObject({ name: z.string() }) },
      { body: { name: 'a' }, query: { extra: 'x' } },
    );
    expect(o.status).to.equal(400);
    expect(errorOf(o).message).to.equal('Invalid request query');
  });

  it('applies the default to a factory that omits targets', () => {
    const o = run(() => ({ body: z.strictObject({}) }), { query: { extra: 'x' } });
    expect(o.status).to.equal(400);
  });

  it('never defaults headers: arbitrary headers pass when none are declared', () => {
    const o = run(
      {},
      { headers: { authorization: 'Bearer t', 'x-network-name': 'solana-devnet' } },
    );
    expect(o.nextCalled).to.equal(true);
  });
});
