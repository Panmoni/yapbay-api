// GET /health is public. Feeds the handler one active network whose RPC URLs
// carry a canary "key" and point at an unreachable port, then proves the
// response leaks neither URL nor the provider's raw error text, withholds the
// table counts, and still carries the public network fields.
//
// NetworkService.getAllNetworks is stubbed, so the test writes nothing to the
// database. It is an integration test only because the handler's `SELECT 1`
// runs, and setup.ts holds that to a *_test database.

// Registers the zod .openapi() extension the route schemas need at import.
import '../openapi';
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import routes from '../routes';
import { HEALTH_RPC_CHECK_FAILED } from '../schemas/health';
import { NetworkService } from '../services/networkService';
import { type NetworkConfig, NetworkFamily, NetworkType } from '../types/networks';

const CANARY = 'leak-canary-pan521';

// Port 9 (discard) refuses the connection, so the RPC check fails fast.
const network: NetworkConfig = {
  arbitratorAddress: 'ArbPan521111111111111111111111111111111111',
  chainId: 103,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  id: 9521,
  isActive: true,
  isTestnet: true,
  name: NetworkType.SOLANA_DEVNET,
  networkFamily: NetworkFamily.SOLANA,
  programId: 'ProgPan52111111111111111111111111111111111',
  rpcUrl: `http://127.0.0.1:9/?api-key=${CANARY}`,
  updatedAt: new Date('2026-01-02T00:00:00Z'),
  usdcMint: 'UsdcPan52111111111111111111111111111111111',
  wsUrl: `ws://127.0.0.1:9/?api-key=${CANARY}`,
};

describe('GET /health (public)', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', routes);

  const realGetAllNetworks = NetworkService.getAllNetworks;

  before(() => {
    NetworkService.getAllNetworks = async () => [network];
  });

  after(() => {
    NetworkService.getAllNetworks = realGetAllNetworks;
  });

  it('sends no RPC URL, raw RPC error or table count', async () => {
    const res = await request(app).get('/api/health').expect(200);

    expect(res.text).to.not.include(CANARY);
    expect(res.text).to.not.include('127.0.0.1:9');

    expect(res.body.networks).to.have.length(1);
    const [reported] = res.body.networks;
    expect(reported).to.not.have.property('rpcUrl');
    expect(reported).to.not.have.property('wsUrl');
    expect(reported.status).to.equal('Error');
    expect(reported.error).to.equal(HEALTH_RPC_CHECK_FAILED);

    expect(res.body.database.counts).to.deep.equal({
      accounts: null,
      escrows: null,
      offers: null,
      trades: null,
      transactions: null,
    });
    expect(res.body.database).to.not.have.property('summary');
  });

  it('keeps the public network fields', async () => {
    const res = await request(app).get('/api/health').expect(200);
    const [reported] = res.body.networks;

    expect(reported).to.include({
      arbitratorAddress: network.arbitratorAddress,
      chainId: network.chainId,
      id: network.id,
      isActive: true,
      isTestnet: true,
      name: network.name,
      networkFamily: network.networkFamily,
      programId: network.programId,
      usdcMint: network.usdcMint,
      createdAt: network.createdAt.toISOString(),
      updatedAt: network.updatedAt.toISOString(),
    });
    expect(res.body.summary).to.include({ totalNetworks: 1, errorNetworks: 1, solanaNetworks: 1 });
  });
});
