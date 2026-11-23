// Integration tests for the idempotency middleware.
//
// Requires a live Postgres (migrations 0035 + 0036 applied) — run via
// `pnpm test:integration` against the docker-compose.test.yml fixture.
// These cannot be property-tested in isolation because the middleware's
// correctness hinges on pg advisory locks and partial-unique indexes that
// only exist in the real schema.

import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import request from 'supertest';
import { query } from '../db';
import { createIdempotencyApp, type HarnessState } from './utils/idempotencyHarness';

function freshState(overrides: Partial<HarnessState> = {}): HarnessState {
  return {
    executions: 0,
    responseStatus: 200,
    responseBody: { ok: true, id: randomUUID() },
    ...overrides,
  };
}

async function purge(): Promise<void> {
  await query('DELETE FROM idempotency_records');
}

// The middleware stores the response in a `finish` handler that runs after
// the client has the response, so poll for the completed row.
async function waitForStored(
  key: string,
): Promise<{ response_status: number; user_sub: string }[]> {
  for (let i = 0; i < 50; i++) {
    const rows = await query(
      'SELECT response_status, user_sub FROM idempotency_records WHERE key = $1 AND response_status IS NOT NULL',
      [key],
    );
    if (rows.length > 0) {
      return rows as { response_status: number; user_sub: string }[];
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}

// A handler gate: the first execution blocks until `release()`; `entered`
// resolves once it is inside the handler (its placeholder row is committed).
function gate(): { entered: Promise<void>; hook: () => Promise<void>; release: () => void } {
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  let signalEntered!: () => void;
  const entered = new Promise<void>((r) => {
    signalEntered = r;
  });
  let first = true;
  return {
    entered,
    release,
    hook: async () => {
      if (first) {
        first = false;
        signalEntered();
        await released;
      }
    },
  };
}

describe('idempotency middleware (integration)', function integration() {
  // 10 s per test — most are ~100 ms, but the advisory-lock concurrency
  // test serializes two in-flight requests.
  this.timeout(10_000);

  beforeEach(async () => {
    await purge();
  });

  it('stores the response on first call', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);
    const key = randomUUID();

    const res = await request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send({ amount: '1.000000' });

    expect(res.status).to.equal(200);
    expect(state.executions).to.equal(1);

    const rows = await waitForStored(key);
    expect(rows).to.have.lengthOf(1);
    expect(rows[0]?.response_status).to.equal(200);
    expect(rows[0]?.user_sub).to.equal('user-a');
  });

  it('replays the cached response on same key + same body', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);
    const key = randomUUID();
    const body = { amount: '1.500000', target: '0xabc' };

    const first = await request(app).post('/mutation').set('Idempotency-Key', key).send(body);
    const second = await request(app).post('/mutation').set('Idempotency-Key', key).send(body);

    expect(first.status).to.equal(200);
    expect(second.status).to.equal(200);
    expect(second.headers['idempotent-replayed']).to.equal('true');
    expect(second.body).to.deep.equal(first.body);
    // Handler ran exactly once.
    expect(state.executions).to.equal(1);
  });

  it('returns 409 on same key + different body (conflict)', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);
    const key = randomUUID();

    await request(app).post('/mutation').set('Idempotency-Key', key).send({ amount: '1' });
    const second = await request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send({ amount: '2' });

    expect(second.status).to.equal(409);
    expect(second.body.error.code).to.equal('idempotency_key_conflict');
    expect(state.executions).to.equal(1);
  });

  it('canonicalizes body key order (same logical body = cache hit)', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);
    const key = randomUUID();

    await request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send({ amount: '1', target: '0xabc' });
    const second = await request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send({ target: '0xabc', amount: '1' });

    expect(second.status).to.equal(200);
    expect(second.headers['idempotent-replayed']).to.equal('true');
    expect(state.executions).to.equal(1);
  });

  it('scopes cache to user_sub — different user same key = cache miss', async () => {
    const state = freshState();
    const appA = createIdempotencyApp(state, { sub: 'user-a' });
    const appB = createIdempotencyApp(state, { sub: 'user-b' });
    const key = randomUUID();
    const body = { amount: '1' };

    await request(appA).post('/mutation').set('Idempotency-Key', key).send(body);
    await request(appB).post('/mutation').set('Idempotency-Key', key).send(body);

    // Each user executed once; no cross-tenant leak.
    expect(state.executions).to.equal(2);
    const rows = await query(
      'SELECT user_sub FROM idempotency_records WHERE key = $1 ORDER BY user_sub',
      [key],
    );
    expect(rows).to.have.lengthOf(2);
    expect(rows.map((r: { user_sub: string }) => r.user_sub)).to.deep.equal(['user-a', 'user-b']);
  });

  it('does not cache 4xx responses — client can retry with corrected body', async () => {
    const state = freshState({ responseStatus: 400, responseBody: { error: 'bad_input' } });
    const app = createIdempotencyApp(state);
    const key = randomUUID();

    const first = await request(app).post('/mutation').set('Idempotency-Key', key).send({ x: 1 });
    expect(first.status).to.equal(400);

    // Same key, SAME body — would be a 409 if the 400 were cached. Handler
    // runs again and still returns 400 because the state is fixed, but the
    // point is we don't conflate 400 with a committed response.
    const second = await request(app).post('/mutation').set('Idempotency-Key', key).send({ x: 1 });
    expect(second.status).to.equal(400);
    expect(second.headers['idempotent-replayed']).to.be.undefined;
    expect(state.executions).to.equal(2);
  });

  it('caches a 2xx response with an undefined body (stored as JSON null)', async () => {
    const state = freshState({ responseBody: undefined });
    const app = createIdempotencyApp(state);
    const key = randomUUID();

    await request(app).post('/mutation').set('Idempotency-Key', key).send({ a: 1 });
    const rows = await waitForStored(key);
    expect(rows).to.have.lengthOf(1);

    const second = await request(app).post('/mutation').set('Idempotency-Key', key).send({ a: 1 });
    expect(second.status).to.equal(200);
    expect(second.headers['idempotent-replayed']).to.equal('true');
    expect(state.executions).to.equal(1);
  });

  it('rejects malformed UUID keys with 400', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);

    const res = await request(app).post('/mutation').set('Idempotency-Key', 'not-a-uuid').send({});

    expect(res.status).to.equal(400);
    expect(res.body.error.code).to.equal('invalid_idempotency_key');
    expect(state.executions).to.equal(0);
  });

  it('is case-insensitive on the key value (lowercases before storage)', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);
    const key = randomUUID();
    const body = { amount: '1' };

    await request(app).post('/mutation').set('Idempotency-Key', key.toUpperCase()).send(body);
    const second = await request(app)
      .post('/mutation')
      .set('Idempotency-Key', key.toLowerCase())
      .send(body);

    expect(second.headers['idempotent-replayed']).to.equal('true');
    expect(state.executions).to.equal(1);
  });

  it('serializes concurrent same-key requests via the pending placeholder', async () => {
    // Simulate two concurrent first-time requests with the same key. Without
    // the placeholder, both would see a cache miss and both would execute.
    // With it, exactly one executes and the other waits, then replays.
    let releaseFirst!: () => void;
    const firstInFlight = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted = false;
    let signalFirstEntered!: () => void;
    const firstEntered = new Promise<void>((r) => {
      signalFirstEntered = r;
    });

    const state: HarnessState = {
      executions: 0,
      responseStatus: 200,
      responseBody: { ok: true },
      beforeResponse: async () => {
        if (!firstStarted) {
          firstStarted = true;
          // Signal that the first request has entered the handler body —
          // the idempotency middleware has already committed its pending
          // placeholder at this point. The test uses this event (not a blind
          // setTimeout) to know when it's safe to dispatch the second
          // request, keeping the test deterministic on slow CI runners.
          signalFirstEntered();
          await firstInFlight;
        }
      },
    };
    const app = createIdempotencyApp(state);
    const key = randomUUID();
    const body = { amount: '1' };

    // supertest sends only once the request is awaited or `.then`-ed, so
    // start it eagerly — otherwise awaiting `firstEntered` would deadlock.
    const req1 = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .then((r) => r);

    // Wait for the event, not a fixed duration.
    await firstEntered;

    const req2Promise = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .then((r) => r);

    // Small settle delay so req2 has a chance to enter the middleware and
    // find the pending placeholder before we release req1. 50ms is enough
    // for in-process Express + pg on any realistic runner. If this is
    // ever flaky, increase — but do NOT remove; a non-zero settle time
    // is what lets the test assert serialization vs. racing.
    await new Promise((r) => setTimeout(r, 50));

    // Let req1 finish. req2 should now see the stored response and replay.
    releaseFirst();

    const [res1, res2] = await Promise.all([req1, req2Promise]);
    expect(res1.status).to.equal(200);
    expect(res2.status).to.equal(200);
    // Exactly one execution despite concurrent requests.
    expect(state.executions).to.equal(1);
    // res2 is the replayed one.
    expect(res2.headers['idempotent-replayed']).to.equal('true');
  });

  it('returns 409 in_progress when the first request outlasts the wait budget', async () => {
    const g = gate();
    const state = freshState({ beforeResponse: g.hook });
    const app = createIdempotencyApp(state, { sub: 'user-a' }, { inProgressWaitMs: 200 });
    const key = randomUUID();
    const body = { amount: '1' };

    const req1 = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .then((r) => r);
    await g.entered;

    const res2 = await request(app).post('/mutation').set('Idempotency-Key', key).send(body);
    expect(res2.status).to.equal(409);
    expect(res2.body.error.code).to.equal('idempotency_request_in_progress');
    expect(res2.headers['retry-after']).to.equal('1');

    g.release();
    const res1 = await req1;
    expect(res1.status).to.equal(200);
    expect(state.executions).to.equal(1);
  });

  it('returns 409 conflict at once when a pending request has a different body', async () => {
    const g = gate();
    const state = freshState({ beforeResponse: g.hook });
    const app = createIdempotencyApp(state);
    const key = randomUUID();

    const req1 = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send({ amount: '1' })
      .then((r) => r);
    await g.entered;

    const res2 = await request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send({ amount: '2' });
    expect(res2.status).to.equal(409);
    expect(res2.body.error.code).to.equal('idempotency_key_conflict');

    g.release();
    await req1;
    expect(state.executions).to.equal(1);
  });

  it('lets a waiting request execute when the first one fails with 4xx', async () => {
    const g = gate();
    const state = freshState({
      responseStatus: 400,
      responseBody: { error: 'bad_input' },
      beforeResponse: g.hook,
    });
    const app = createIdempotencyApp(state);
    const key = randomUUID();
    const body = { amount: '1' };

    const req1 = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .then((r) => r);
    await g.entered;
    const req2 = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));

    g.release();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.status).to.equal(400);
    // The 4xx dropped the placeholder, so req2 claimed the key and ran.
    expect(res2.status).to.equal(400);
    expect(res2.headers['idempotent-replayed']).to.be.undefined;
    expect(state.executions).to.equal(2);
  });

  it('stores the response when the client disconnects mid-handler', async () => {
    const g = gate();
    const state = freshState({ beforeResponse: g.hook });
    const app = createIdempotencyApp(state);
    const key = randomUUID();
    const body = { amount: '1' };

    // supertest's timeout aborts the socket while the handler is gated.
    const aborted = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .timeout(100)
      .then(
        () => 'responded',
        () => 'aborted',
      );
    await g.entered;
    expect(await aborted).to.equal('aborted');

    g.release();
    const rows = await waitForStored(key);
    expect(rows).to.have.lengthOf(1);
    expect(rows[0]?.response_status).to.equal(200);

    const retry = await request(app).post('/mutation').set('Idempotency-Key', key).send(body);
    expect(retry.headers['idempotent-replayed']).to.equal('true');
    expect(state.executions).to.equal(1);
  });

  it('a waiter whose client disconnects never runs the handler', async () => {
    const g = gate();
    const state = freshState({
      responseStatus: 400,
      responseBody: { error: 'bad_input' },
      beforeResponse: g.hook,
    });
    const app = createIdempotencyApp(state);
    const key = randomUUID();
    const body = { amount: '1' };

    const req1 = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .then((r) => r);
    await g.entered;
    const waiter = request(app)
      .post('/mutation')
      .set('Idempotency-Key', key)
      .send(body)
      .timeout(100)
      .then(
        () => 'responded',
        () => 'aborted',
      );
    expect(await waiter).to.equal('aborted');

    // The 400 releases the placeholder; a live waiter would now claim it.
    g.release();
    await req1;
    await new Promise((r) => setTimeout(r, 300));
    expect(state.executions).to.equal(1);
  });

  it('reclaims a key whose placeholder expired (orphaned by a crash)', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);
    const key = randomUUID();
    const body = { amount: '1' };

    await query(
      `INSERT INTO idempotency_records (key, user_sub, route, request_hash, expires_at)
       VALUES ($1, 'user-a', '/mutation', 'stale', NOW() - INTERVAL '1 second')`,
      [key],
    );

    const res = await request(app).post('/mutation').set('Idempotency-Key', key).send(body);
    expect(res.status).to.equal(200);
    expect(state.executions).to.equal(1);
    const rows = await waitForStored(key);
    expect(rows).to.have.lengthOf(1);
    expect(rows[0]?.response_status).to.equal(200);
  });

  it('passes through when no Idempotency-Key header is sent (permissive mode)', async () => {
    const state = freshState();
    const app = createIdempotencyApp(state);

    const res = await request(app).post('/mutation').send({ x: 1 });
    expect(res.status).to.equal(200);
    expect(state.executions).to.equal(1);

    const rows = await query('SELECT key FROM idempotency_records');
    expect(rows).to.have.lengthOf(0);
  });
});
