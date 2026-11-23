import { expect } from 'chai';
import {
  HEALTH_RPC_CHECK_FAILED,
  healthLiveResponseSchema,
  healthReadyResponseSchema,
  healthResponseSchema,
} from '../../schemas/health';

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

// GET /health is public. validateResponse() 500s any body this schema rejects,
// so these cases pin what the public endpoint can never send.

const network = {
  arbitratorAddress: 'Arb1111111111111111111111111111111111111111',
  chainId: 103,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  error: null,
  id: 1,
  isActive: true,
  isTestnet: true,
  name: 'solana-devnet',
  networkFamily: 'solana',
  status: 'Connected',
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

const nullCounts = {
  accounts: null,
  escrows: null,
  offers: null,
  trades: null,
  transactions: null,
};

const body = {
  apiVersion: {
    buildDate: '2026-01-01T00:00:00Z',
    gitBranch: 'main',
    gitCommitDate: '2026-01-01T00:00:00Z',
    gitCommitHash: 'abc123',
    isDirty: false,
    version: '1.0.0',
  },
  contractVersion: 'unknown',
  database: { counts: nullCounts, status: 'Connected' },
  dbStatus: 'Connected',
  eventListeners: { activeCount: 1, healthy: true },
  networks: [network],
  status: 'OK',
  summary: {
    activeNetworks: 1,
    connectedNetworks: 1,
    errorNetworks: 0,
    evmNetworks: 0,
    solanaNetworks: 1,
    totalNetworks: 1,
  },
  timestamp: '2026-01-01T00:00:00.000Z',
  userWallet: 'Not Found',
};

const withNetwork = (extra: Record<string, unknown>) => ({
  ...body,
  networks: [{ ...network, ...extra }],
});

describe('Health: healthResponseSchema (public endpoint)', () => {
  it('accepts the public shape', () => {
    expect(healthResponseSchema.safeParse(body).success).to.be.true;
  });

  it('accepts the fixed RPC failure text', () => {
    const result = healthResponseSchema.safeParse(
      withNetwork({ error: HEALTH_RPC_CHECK_FAILED, status: 'Error' }),
    );
    expect(result.success).to.be.true;
  });

  it('rejects an RPC URL on a network', () => {
    const result = healthResponseSchema.safeParse(
      withNetwork({ rpcUrl: 'https://rpc.example.com/?api-key=secret' }),
    );
    expect(result.success).to.be.false;
  });

  it('rejects a websocket URL on a network', () => {
    const result = healthResponseSchema.safeParse(
      withNetwork({ wsUrl: 'wss://rpc.example.com/?api-key=secret' }),
    );
    expect(result.success).to.be.false;
  });

  it('rejects raw upstream error text', () => {
    const result = healthResponseSchema.safeParse(
      withNetwork({
        error: 'fetch failed: https://rpc.example.com/?api-key=secret',
        status: 'Error',
      }),
    );
    expect(result.success).to.be.false;
  });

  it('rejects a numeric table count', () => {
    const result = healthResponseSchema.safeParse({
      ...body,
      database: { counts: { ...nullCounts, escrows: 42 }, status: 'Connected' },
    });
    expect(result.success).to.be.false;
  });

  it('rejects the old database summary block', () => {
    const result = healthResponseSchema.safeParse({
      ...body,
      database: { ...body.database, summary: { totalRecords: 0 } },
    });
    expect(result.success).to.be.false;
  });
});
