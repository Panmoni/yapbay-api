import { expect } from 'chai';
import { healthLiveResponseSchema, healthReadyResponseSchema } from '../../schemas/health';

describe('Health: healthLiveResponseSchema', () => {
  it('accepts the liveness body', () => {
    const body = { status: 'ok', timestamp: new Date().toISOString() };
    expect(healthLiveResponseSchema.safeParse(body).success).to.be.true;
  });

  it('rejects an extra key', () => {
    const body = { status: 'ok', timestamp: new Date().toISOString(), extra: 1 };
    expect(healthLiveResponseSchema.safeParse(body).success).to.be.false;
  });
});

describe('Health: healthReadyResponseSchema', () => {
  const ready = {
    checks: {
      db: { status: 'ok', latencyMs: 3 },
      listener: { status: 'ok', detail: 'listenerCount=1' },
      rpc: { status: 'degraded', detail: 'no active Solana network' },
    },
    status: 'degraded',
    timestamp: new Date().toISOString(),
  };

  it('accepts an ok readiness report', () => {
    const ok = {
      checks: {
        db: { status: 'ok', latencyMs: 3 },
        listener: { status: 'ok', detail: 'listenerCount=1' },
        rpc: { status: 'ok', latencyMs: 87 },
      },
      status: 'ok',
      timestamp: new Date().toISOString(),
    };
    expect(healthReadyResponseSchema.safeParse(ok).success).to.be.true;
  });

  it('accepts a degraded readiness report', () => {
    expect(healthReadyResponseSchema.safeParse(ready).success).to.be.true;
  });

  it('accepts a negative latency from a wall-clock step', () => {
    const body = { ...ready, checks: { ...ready.checks, db: { status: 'ok', latencyMs: -2 } } };
    expect(healthReadyResponseSchema.safeParse(body).success).to.be.true;
  });

  it('rejects the legacy { ok } sub-check shape', () => {
    const body = { ...ready, checks: { ...ready.checks, db: { ok: true } } };
    expect(healthReadyResponseSchema.safeParse(body).success).to.be.false;
  });

  it('rejects a missing rpc check', () => {
    const { rpc: _rpc, ...checks } = ready.checks;
    expect(healthReadyResponseSchema.safeParse({ ...ready, checks }).success).to.be.false;
  });
});
