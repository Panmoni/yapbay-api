// Integration tests for status history attribution (PAN-526): every write path
// sets yapbay.actor / yapbay.source, so history rows name who wrote them
// (src/auditContext.ts, migrations/20261123-132523-add-status-history-tables.sql).
//
// Requires a live Postgres with schema.sql + migrations applied — run via
// `pnpm test:integration`. These tests commit (the paths under test open their
// own transactions), so each finds its own rows by the ids it created. History
// rows are append-only and outlive the cleanup.

// Registers the zod .openapi() extension the route schemas need at import.
import '../openapi';
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { apiAuditContext, runWithAuditContext, withAuditContext } from '../auditContext';
import pool, { query, syncEscrowBalance, withTransaction } from '../db';
import routes from '../routes';
import { expireDeadlinesForNetwork } from '../services/deadlineService';
import { EscrowMonitoringService } from '../services/escrowMonitoringService';
import { signJwt } from '../utils/jwtUtils';
import {
  createTestAccount,
  createTestEscrow,
  createTestOffer,
  createTestTrade,
  generateSolanaAddress,
} from './utils/solanaTestUtils';

interface HistoryRow {
  actor: string | null;
  source: string | null;
}

async function latest(table: string, key: string, id: number): Promise<HistoryRow> {
  const rows = await query(
    `SELECT actor, source FROM ${table} WHERE ${key} = $1 ORDER BY id DESC LIMIT 1`,
    [id],
  );
  if (!rows[0]) {
    throw new Error(`no ${table} row for ${key} ${id}`);
  }
  return rows[0] as HistoryRow;
}

describe('status history attribution (integration)', function attribution() {
  this.timeout(10_000);

  let networkId: number;
  const tradeIds: number[] = [];
  const escrowIds: number[] = [];
  const offerIds: number[] = [];

  async function seedTrade(overrides: { leg1_state?: string } = {}) {
    const seller = await createTestAccount(pool);
    const buyer = await createTestAccount(pool);
    const offer = await createTestOffer(pool, {
      creator_account_id: seller.id,
      network_id: networkId,
    });
    offerIds.push(offer.id);
    const trade = await createTestTrade(pool, {
      leg1_offer_id: offer.id,
      network_id: networkId,
      leg1_seller_account_id: seller.id,
      leg1_buyer_account_id: buyer.id,
      ...overrides,
    });
    tradeIds.push(trade.id);
    return { buyer, offer, seller, trade };
  }

  /** A FUNDED escrow with an on-chain id (createTestEscrow leaves it NULL). */
  async function seedFundedEscrow(): Promise<{ id: number; onchainId: string }> {
    const { buyer, seller, trade } = await seedTrade();
    const escrow = await createTestEscrow(pool, {
      trade_id: trade.id,
      network_id: networkId,
      seller_address: seller.wallet_address,
      buyer_address: buyer.wallet_address,
      state: 'FUNDED',
    });
    escrowIds.push(escrow.id);
    const onchainId = String(900_000_000 + escrow.id);
    await pool.query('UPDATE escrows SET onchain_escrow_id = $1 WHERE id = $2', [
      onchainId,
      escrow.id,
    ]);
    return { id: escrow.id, onchainId };
  }

  before(async () => {
    const res = await query(`SELECT id FROM networks WHERE name = 'solana-devnet'`);
    networkId = res[0].id;
  });

  after(async () => {
    // Best effort: finalized rows cannot be deleted, and history rows stay.
    await pool.query('DELETE FROM escrows WHERE id = ANY($1)', [escrowIds]).catch(() => undefined);
    await pool.query('DELETE FROM trades WHERE id = ANY($1)', [tradeIds]).catch(() => undefined);
    await pool.query('DELETE FROM offers WHERE id = ANY($1)', [offerIds]).catch(() => undefined);
  });

  describe('API', () => {
    const app = express();
    app.use(express.json());
    app.use(apiAuditContext);
    app.use('/api', routes);

    it('a route write records the caller wallet as actor and source api', async () => {
      const wallet = generateSolanaAddress();
      const owner = await createTestAccount(pool, { wallet_address: wallet });
      const offer = await createTestOffer(pool, {
        creator_account_id: owner.id,
        network_id: networkId,
      });
      offerIds.push(offer.id);
      const token = signJwt({
        sub: `test-${owner.id}`,
        verified_credentials: [{ format: 'blockchain', address: wallet }],
      });

      const res = await request(app)
        .put(`/api/offers/${offer.id}`)
        .set('Authorization', `Bearer ${token}`)
        .set('X-Network-Name', 'solana-devnet')
        .send({ terms: 'attribution test' });

      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await latest('offer_status_history', 'offer_id', offer.id)).to.deep.equal({
        actor: wallet,
        source: 'api',
      });
    });

    it('withTransaction applies the request context to its transaction', async () => {
      const { trade } = await seedTrade();
      await runWithAuditContext({ actor: 'wallet-abc', source: 'api' }, () =>
        withTransaction((client) =>
          client.query(`UPDATE trades SET leg1_state = 'FUNDED' WHERE id = $1`, [trade.id]),
        ),
      );
      expect(await latest('trade_status_history', 'trade_id', trade.id)).to.deep.equal({
        actor: 'wallet-abc',
        source: 'api',
      });
    });

    it('a write outside any context still records NULL actor and source', async () => {
      const { trade } = await seedTrade();
      await query(`UPDATE trades SET leg1_state = 'FUNDED' WHERE id = $1`, [trade.id]);
      expect(await latest('trade_status_history', 'trade_id', trade.id)).to.deep.equal({
        actor: null,
        source: null,
      });
    });

    it('a failed write under a context rolls back and frees its client', async () => {
      const { trade } = await seedTrade();
      const historyCount = async () =>
        (
          await query('SELECT count(*)::int AS n FROM trade_status_history WHERE trade_id = $1', [
            trade.id,
          ])
        )[0].n as number;
      const before = await historyCount();
      let failed = false;
      try {
        await runWithAuditContext({ source: 'api' }, () =>
          query(`UPDATE trades SET leg1_state = 'NOT_A_STATE' WHERE id = $1`, [trade.id]),
        );
      } catch {
        failed = true;
      }
      expect(failed).to.equal(true);
      expect(await historyCount()).to.equal(before);
      const rows = await query('SELECT leg1_state FROM trades WHERE id = $1', [trade.id]);
      expect(rows[0].leg1_state).to.equal('CREATED');
      // Every client is back in the pool, none left inside a transaction:
      // check out all of them at once and run a statement on each. A client
      // left in an aborted transaction would reject it (25P02).
      expect(pool.totalCount - pool.idleCount).to.equal(0);
      const clients = await Promise.all(
        Array.from({ length: pool.totalCount }, () => pool.connect()),
      );
      try {
        for (const c of clients) {
          const { rows: tx } = await c.query(
            `SELECT now() = statement_timestamp() AS idle, current_setting('yapbay.source', true) AS s`,
          );
          expect(tx[0].idle).to.equal(true);
          expect(tx[0].s ?? '').to.equal('');
        }
      } finally {
        for (const c of clients) {
          c.release();
        }
      }
    });
  });

  it('the deadline job records source deadline', async () => {
    // Inserted already expired: the deadline trigger rejects an UPDATE of a
    // trade whose deadline has passed.
    const inserted = await query(
      `INSERT INTO trades (overall_status, from_fiat_currency, destination_fiat_currency,
         leg1_state, leg1_crypto_amount, leg1_fiat_currency,
         leg1_escrow_deposit_deadline, network_id)
       VALUES ('IN_PROGRESS', 'USD', 'USD', 'CREATED', 1.0, 'USD',
         NOW() - INTERVAL '1 hour', $1) RETURNING id`,
      [networkId],
    );
    const tradeId: number = inserted[0].id;
    tradeIds.push(tradeId);
    await expireDeadlinesForNetwork(networkId);
    const rows = await query('SELECT leg1_state FROM trades WHERE id = $1', [tradeId]);
    expect(rows[0].leg1_state).to.equal('CANCELLED');
    expect(await latest('trade_status_history', 'trade_id', tradeId)).to.deep.equal({
      actor: null,
      source: 'deadline',
    });
  });

  it('the escrow monitor records source escrow_monitor', async () => {
    const escrow = await seedFundedEscrow();
    await pool.query('UPDATE escrows SET current_balance = 0 WHERE id = $1', [escrow.id]);

    // The balance check needs an EVM contract; stub just what it reads.
    const monitor = Object.create(EscrowMonitoringService.prototype) as {
      contract: unknown;
      getActiveEscrowsFromDatabase: () => Promise<number[]>;
      networkId: number;
      validateAllEscrowBalances: () => Promise<void>;
    };
    monitor.networkId = networkId;
    monitor.contract = {
      getCalculatedEscrowBalance: async () => 5_000_000n,
      getStoredEscrowBalance: async () => 5_000_000n,
    };
    monitor.getActiveEscrowsFromDatabase = async () => [Number(escrow.onchainId)];
    await monitor.validateAllEscrowBalances();

    const rows = await query('SELECT current_balance FROM escrows WHERE id = $1', [escrow.id]);
    expect(Number(rows[0].current_balance)).to.equal(5);
    expect(await latest('escrow_status_history', 'escrow_id', escrow.id)).to.deep.equal({
      actor: null,
      source: 'escrow_monitor',
    });
  });

  it('a listener callback runs each write in a transaction with source listener', async () => {
    const escrow = await seedFundedEscrow();

    // The listeners register their handlers through withAuditContext
    // (src/listener/events.ts, src/listener/solanaEvents.ts).
    const handler = withAuditContext({ source: 'listener' }, (onchainId: string) =>
      syncEscrowBalance(onchainId, '7', 'listener test'),
    );
    await handler(escrow.onchainId);

    expect(await latest('escrow_status_history', 'escrow_id', escrow.id)).to.deep.equal({
      actor: null,
      source: 'listener',
    });
  });
});
