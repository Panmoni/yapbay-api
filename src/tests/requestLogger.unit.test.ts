import { Writable } from 'node:stream';
import { expect } from 'chai';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { createRequestLogger, redactOptions } from '../logger';
import { requestIdMiddleware } from '../middleware/requestId';

/** Build an app whose request logs go to an in-memory buffer. */
function buildApp(logBody = false) {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(...chunk.toString().split('\n').filter(Boolean));
      cb();
    },
  });
  const app = express();
  app.use(requestIdMiddleware);
  app.use(createRequestLogger(pino({ level: 'info', redact: redactOptions }, sink), logBody));
  app.use(express.json());
  app.post('/echo', (_req, res) => {
    res.cookie('session', 'cookie-secret-value');
    res.status(201).json({ ok: true });
  });
  app.get('/hang', () => {
    // Never responds; the client aborts.
  });
  app.get('/boom', (_req, res) => {
    res.status(503).end();
  });
  return { app, lines };
}

describe('requestLogger (pino-http)', () => {
  it('logs one JSON line with method, path, status, latency and request id', async () => {
    const { app, lines } = buildApp();
    await request(app)
      .post('/echo?token=query-secret')
      .set('X-Request-Id', 'req-abc-123')
      .send({})
      .expect(201);

    expect(lines).to.have.length(1);
    const entry = JSON.parse(lines[0] ?? '');
    expect(entry.req).to.deep.equal({ id: 'req-abc-123', method: 'POST', path: '/echo' });
    expect(entry.res).to.deep.equal({ statusCode: 201 });
    expect(lines[0]).to.not.include('query-secret');
    expect(entry.responseTime).to.be.a('number');
    expect(entry.level).to.equal(30);
  });

  it('never logs headers, cookies, client IP or secret body fields', async () => {
    const { app, lines } = buildApp(true);
    await request(app)
      .post('/echo')
      .set('Authorization', 'Bearer super-secret-jwt')
      .set('Cookie', 'session=cookie-secret-in')
      .set('X-Api-Key', 'api-key-secret')
      .set('User-Agent', 'ua-pii-value')
      .send({ password: 'pw-secret', privateKey: 'pk-secret', amount: '5' })
      .expect(201);

    const raw = lines.join('\n');
    for (const secret of [
      'super-secret-jwt',
      'cookie-secret-in',
      'cookie-secret-value',
      'api-key-secret',
      'ua-pii-value',
      'pw-secret',
      'pk-secret',
    ]) {
      expect(raw).to.not.include(secret);
    }
    expect(raw).to.not.include('remoteAddress');
    // Each key appears once even though customProps binds again on finish.
    expect(raw.match(/"body"/g)).to.have.length(1);
    const entry = JSON.parse(lines[0] ?? '');
    expect(entry.req).to.not.have.property('headers');
    expect(entry.body.password).to.equal('***REDACTED***');
    expect(entry.body.privateKey).to.equal('***REDACTED***');
    expect(entry.body.amount).to.equal('5');
  });

  it('logs 5xx responses at error level', async () => {
    const { app, lines } = buildApp();
    await request(app).get('/boom').expect(503);
    expect(JSON.parse(lines[0] ?? '').level).to.equal(50);
  });

  it('logs an aborted request at warn level, not info', async () => {
    const { app, lines } = buildApp();
    let aborted = false;
    try {
      await request(app).get('/hang').timeout(100);
    } catch {
      aborted = true;
    }
    expect(aborted).to.equal(true);
    for (let i = 0; i < 50 && lines.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const entry = JSON.parse(lines[0] ?? '');
    expect(entry.msg).to.equal('request aborted');
    expect(entry.level).to.equal(40);
  });
});
