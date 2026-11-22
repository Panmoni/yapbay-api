// ts-node (--no-config) compiles only imported files; pull in the Express
// Request augmentation (requestId, user) that errorResponse.ts relies on.
/// <reference path="../express.d.ts" />
import { expect } from 'chai';
import express, { type Express } from 'express';
import request from 'supertest';
import { createHostAllowlist } from '../middleware/hostAllowlist';

function makeApp(allowedHosts: string | undefined): Express {
  const app = express();
  app.use(createHostAllowlist(allowedHosts));
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/health/ready', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/api/thing', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

/**
 * supertest always sends a Host header, so the missing-host case calls the
 * middleware directly.
 */
function runWithHeaders(
  allowedHosts: string,
  headers: Record<string, string | undefined>,
  path = '/api/thing',
) {
  const middleware = createHostAllowlist(allowedHosts);
  let statusCode: number | undefined;
  let body: unknown;
  let nextCalled = false;
  const req = {
    headers,
    path,
    originalUrl: path,
    method: 'GET',
  } as unknown as express.Request;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(b: unknown) {
      body = b;
      return this;
    },
  } as unknown as express.Response;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { statusCode, body, nextCalled };
}

describe('hostAllowlist middleware', () => {
  const ALLOWED = 'api.yapbay.com, localhost';

  it('allows a listed host, ignoring case and port', async () => {
    const app = makeApp(ALLOWED);
    await request(app).get('/api/thing').set('Host', 'api.yapbay.com').expect(200);
    await request(app).get('/api/thing').set('Host', 'API.YapBay.com:443').expect(200);
    await request(app).get('/api/thing').set('Host', 'localhost:3011').expect(200);
  });

  it('rejects an unlisted host with 400 invalid_host before routing', async () => {
    const res = await request(makeApp(ALLOWED))
      .get('/api/thing')
      .set('Host', 'evil.example.com')
      .expect(400);
    expect(res.body.error.code).to.equal('invalid_host');
  });

  it('rejects a host that only shares a suffix with a listed host', async () => {
    await request(makeApp(ALLOWED))
      .get('/api/thing')
      .set('Host', 'api.yapbay.com.evil.example')
      .expect(400);
  });

  it('rejects a missing Host header with 400', () => {
    const out = runWithHeaders(ALLOWED, {});
    expect(out.nextCalled).to.equal(false);
    expect(out.statusCode).to.equal(400);
    expect((out.body as { error: { code: string } }).error.code).to.equal('invalid_host');
  });

  it('rejects an unlisted X-Forwarded-Host even when Host is allowed', async () => {
    await request(makeApp(ALLOWED))
      .get('/api/thing')
      .set('Host', 'api.yapbay.com')
      .set('X-Forwarded-Host', 'evil.example.com')
      .expect(400);
  });

  it('rejects a comma-separated X-Forwarded-Host if any entry is unlisted', async () => {
    await request(makeApp(ALLOWED))
      .get('/api/thing')
      .set('Host', 'api.yapbay.com')
      .set('X-Forwarded-Host', 'api.yapbay.com, evil.example.com')
      .expect(400);
  });

  it('allows a listed X-Forwarded-Host', async () => {
    await request(makeApp(ALLOWED))
      .get('/api/thing')
      .set('Host', 'localhost')
      .set('X-Forwarded-Host', 'api.yapbay.com')
      .expect(200);
  });

  it('keeps health checks working for any Host, and with none', async () => {
    const app = makeApp(ALLOWED);
    await request(app).get('/health').set('Host', '10.0.0.5:3011').expect(200);
    await request(app).get('/health/ready').set('Host', 'evil.example.com').expect(200);
    expect(runWithHeaders(ALLOWED, {}, '/health').nextCalled).to.equal(true);
  });

  it('accepts the trailing-dot FQDN form of a listed host', async () => {
    await request(makeApp(ALLOWED)).get('/api/thing').set('Host', 'api.yapbay.com.').expect(200);
  });

  it('lets /metrics through for any Host (it has its own bearer check)', () => {
    expect(runWithHeaders(ALLOWED, { host: '10.0.0.5:3011' }, '/metrics').nextCalled).to.equal(
      true,
    );
  });

  it('does not exempt paths that merely start with "health"', async () => {
    await request(makeApp(ALLOWED)).get('/healthz').set('Host', 'evil.example.com').expect(400);
  });

  it('matches bracketed IPv6 literals with a port', () => {
    expect(runWithHeaders('[::1]', { host: '[::1]:3011' }).nextCalled).to.equal(true);
    expect(runWithHeaders('[::1]', { host: '[::2]:3011' }).statusCode).to.equal(400);
  });

  it('is disabled when ALLOWED_HOSTS is unset or empty', async () => {
    await request(makeApp(undefined)).get('/api/thing').set('Host', 'anything.example').expect(200);
    await request(makeApp(' , ')).get('/api/thing').set('Host', 'anything.example').expect(200);
  });
});
