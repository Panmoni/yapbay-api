// Integration tests for the append-only status history tables
// (migrations/20261123-132523-add-status-history-tables.sql).
//
// Requires a live Postgres with schema.sql + migrations applied — run via
// `pnpm test:integration`. Every test runs inside a transaction that is rolled
// back: history rows are append-only, so rollback is the only way to leave the
// test DB clean.

import { expect } from 'chai';
import type { PoolClient } from 'pg';
import pool from '../db';
import { VALID_LEG_TRANSITIONS, VALID_OVERALL_TRANSITIONS } from '../utils/stateTransitions';

// Leg states allowed by the trades.leg{1,2}_state CHECK constraints.
// VALID_LEG_TRANSITIONS also lists COMPLETED as a leg target, which the
// constraint rejects; those transitions cannot happen in the database.
const LEG_STATES_IN_DB = [
  'CREATED',
  'FUNDED',
  'FIAT_PAID',
  'RELEASED',
  'CANCELLED',
  'DISPUTED',
  'RESOLVED',
];

// Escrow transitions are not in stateTransitions.ts. This set is the test's own:
// it reaches every state the escrows CHECK allows, from each non-terminal state.
const ESCROW_TRANSITIONS: Record<string, string[]> = {
  CREATED: ['FUNDED', 'CANCELLED', 'AUTO_CANCELLED'],
  FUNDED: ['RELEASED', 'CANCELLED', 'AUTO_CANCELLED', 'DISPUTED'],
  DISPUTED: ['RESOLVED', 'RELEASED', 'CANCELLED'],
};

function pairs(map: Record<string, string[]>): [string, string][] {
  return Object.entries(map).flatMap(([from, tos]) =>
    tos.map((to) => [from, to] as [string, string]),
  );
}

interface PgErr {
  code?: string;
}

describe('status history tables (integration)', function statusHistory() {
  this.timeout(10_000);

  let client: PoolClient;
  let networkId: number;

  before(async () => {
    client = await pool.connect();
    const res = await client.query(`SELECT id FROM networks WHERE name = 'solana-devnet'`);
    networkId = res.rows[0].id;
  });

  beforeEach(async () => {
    await client.query('BEGIN');
  });

  afterEach(async () => {
    await client.query('ROLLBACK');
  });

  after(() => {
    client?.release();
  });

  async function insertTrade(fields: {
    overall?: string;
    leg1?: string;
    leg2?: string | null;
  }): Promise<number> {
    const res = await client.query(
      `INSERT INTO trades (
         overall_status, from_fiat_currency, destination_fiat_currency,
         leg1_state, leg1_crypto_amount, leg1_fiat_currency, leg2_state, network_id
       ) VALUES ($1, 'USD', 'USD', $2, 1.0, 'USD', $3, $4) RETURNING id`,
      [fields.overall ?? 'IN_PROGRESS', fields.leg1 ?? 'CREATED', fields.leg2 ?? null, networkId],
    );
    return res.rows[0].id;
  }

  async function insertEscrow(state: string): Promise<number> {
    const tradeId = await insertTrade({});
    const res = await client.query(
      `INSERT INTO escrows (
         trade_id, network_id, escrow_address, seller_address, buyer_address,
         arbitrator_address, amount, state, sequential
       ) VALUES ($1, $2, 'escrowAddr', 'sellerAddr', 'buyerAddr', 'arbAddr', 10.0, $3, false)
       RETURNING id`,
      [tradeId, networkId, state],
    );
    return res.rows[0].id;
  }

  async function insertOffer(): Promise<number> {
    const acct = await client.query(
      `INSERT INTO accounts (wallet_address, username, email)
       VALUES ('histWallet', 'hist_user', 'hist@example.com') RETURNING id`,
    );
    const res = await client.query(
      `INSERT INTO offers (
         creator_account_id, network_id, offer_type, min_amount, max_amount,
         total_available_amount, rate_adjustment
       ) VALUES ($1, $2, 'SELL', 1, 10, 100, 1.0) RETURNING id`,
      [acct.rows[0].id, networkId],
    );
    return res.rows[0].id;
  }

  async function history(table: string, idCol: string, id: number) {
    const res = await client.query(`SELECT * FROM ${table} WHERE ${idCol} = $1 ORDER BY id`, [id]);
    return res.rows;
  }

  // Run a statement that must fail; returns the SQLSTATE and leaves the
  // outer transaction usable.
  async function expectFailure(sql: string, params: unknown[] = []): Promise<string | undefined> {
    await client.query('SAVEPOINT expect_failure');
    try {
      await client.query(sql, params);
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT expect_failure');
      return (err as PgErr).code;
    }
    await client.query('ROLLBACK TO SAVEPOINT expect_failure');
    throw new Error(`expected statement to fail: ${sql}`);
  }

  describe('trade overall_status transitions', () => {
    for (const [from, to] of pairs(VALID_OVERALL_TRANSITIONS)) {
      it(`${from} -> ${to} writes exactly one history row`, async () => {
        const id = await insertTrade({ overall: from });
        await client.query('UPDATE trades SET overall_status = $1 WHERE id = $2', [to, id]);

        const rows = await history('trade_status_history', 'trade_id', id);
        expect(rows.map((r) => r.operation)).to.deep.equal(['INSERT', 'UPDATE']);
        const row = rows[1];
        expect(row.old_overall_status).to.equal(from);
        expect(row.new_overall_status).to.equal(to);
        expect(row.old_leg1_state).to.equal('CREATED');
        expect(row.new_leg1_state).to.equal('CREATED');
        expect(row.changed_fields).to.deep.equal({ overall_status: { old: from, new: to } });
      });
    }
  });

  for (const leg of ['leg1', 'leg2'] as const) {
    describe(`trade ${leg}_state transitions`, () => {
      for (const [from, to] of pairs(VALID_LEG_TRANSITIONS)) {
        if (!LEG_STATES_IN_DB.includes(to)) {
          it(`${from} -> ${to} is rejected by the leg-state CHECK constraint`, async () => {
            const id = await insertTrade({ [leg]: from });
            const code = await expectFailure(`UPDATE trades SET ${leg}_state = $1 WHERE id = $2`, [
              to,
              id,
            ]);
            expect(code).to.equal('23514');
          });
          continue;
        }
        it(`${from} -> ${to} writes exactly one history row`, async () => {
          const id = await insertTrade({ [leg]: from });
          await client.query(`UPDATE trades SET ${leg}_state = $1 WHERE id = $2`, [to, id]);

          const rows = await history('trade_status_history', 'trade_id', id);
          expect(rows.map((r) => r.operation)).to.deep.equal(['INSERT', 'UPDATE']);
          const row = rows[1];
          expect(row[`old_${leg}_state`]).to.equal(from);
          expect(row[`new_${leg}_state`]).to.equal(to);
          expect(row.old_overall_status).to.equal('IN_PROGRESS');
          expect(row.new_overall_status).to.equal('IN_PROGRESS');
          expect(row.changed_fields).to.deep.equal({ [`${leg}_state`]: { old: from, new: to } });
        });
      }
    });
  }

  describe('trade history details', () => {
    it('INSERT row snapshots the new trade', async () => {
      const id = await insertTrade({});
      const [row] = await history('trade_status_history', 'trade_id', id);
      expect(row.operation).to.equal('INSERT');
      expect(row.old_overall_status).to.equal(null);
      expect(row.new_overall_status).to.equal('IN_PROGRESS');
      expect(row.changed_fields.leg1_state).to.deep.equal({ old: null, new: 'CREATED' });
      expect(row.changed_fields).to.not.have.property('updated_at');
      expect(row.changed_fields).to.not.have.property('leg2_state');
    });

    it('an UPDATE to a non-status column writes a row with unchanged statuses', async () => {
      const id = await insertTrade({});
      await client.query('UPDATE trades SET completed = true WHERE id = $1', [id]);
      const rows = await history('trade_status_history', 'trade_id', id);
      expect(rows.map((r) => r.operation)).to.deep.equal(['INSERT', 'UPDATE']);
      expect(rows[1].old_overall_status).to.equal('IN_PROGRESS');
      expect(rows[1].new_overall_status).to.equal('IN_PROGRESS');
      expect(rows[1].changed_fields).to.deep.equal({ completed: { old: false, new: true } });
    });

    it('an UPDATE that changes only updated_at writes nothing', async () => {
      const id = await insertTrade({});
      await client.query('UPDATE trades SET updated_at = NOW() WHERE id = $1', [id]);
      const rows = await history('trade_status_history', 'trade_id', id);
      expect(rows).to.have.lengthOf(1);
    });

    it('records every changed field alongside the status change', async () => {
      const id = await insertTrade({ leg1: 'FUNDED' });
      await client.query(
        `UPDATE trades SET leg1_state = 'FIAT_PAID', leg1_fiat_paid_at = '2026-01-01T00:00:00Z' WHERE id = $1`,
        [id],
      );
      const rows = await history('trade_status_history', 'trade_id', id);
      expect(rows).to.have.lengthOf(2);
      expect(Object.keys(rows[1].changed_fields).sort()).to.deep.equal([
        'leg1_fiat_paid_at',
        'leg1_state',
      ]);
    });

    it('records actor and source from yapbay.actor / yapbay.source', async () => {
      const id = await insertTrade({});
      await client.query(`SET LOCAL yapbay.actor = 'account:42'`);
      await client.query(`SET LOCAL yapbay.source = 'deadline-job'`);
      await client.query(`UPDATE trades SET overall_status = 'CANCELLED' WHERE id = $1`, [id]);
      const rows = await history('trade_status_history', 'trade_id', id);
      expect(rows[1].actor).to.equal('account:42');
      expect(rows[1].source).to.equal('deadline-job');
      expect(rows[0].actor).to.equal(null);
      expect(rows[1].db_user).to.be.a('string').and.not.equal('');
    });

    it('DELETE of a non-final trade writes a DELETE row that outlives the trade', async () => {
      const id = await insertTrade({});
      await client.query('DELETE FROM trades WHERE id = $1', [id]);
      const rows = await history('trade_status_history', 'trade_id', id);
      expect(rows.map((r) => r.operation)).to.deep.equal(['INSERT', 'DELETE']);
      expect(rows[1].old_overall_status).to.equal('IN_PROGRESS');
      expect(rows[1].new_overall_status).to.equal(null);
    });

    it('the finalized-row guard still rejects before history is written', async () => {
      const id = await insertTrade({ overall: 'COMPLETED' });
      const code = await expectFailure(
        `UPDATE trades SET overall_status = 'CANCELLED' WHERE id = $1`,
        [id],
      );
      expect(code).to.equal('YB001');
    });
  });

  describe('escrow state transitions', () => {
    for (const [from, to] of pairs(ESCROW_TRANSITIONS)) {
      it(`${from} -> ${to} writes exactly one history row`, async () => {
        const id = await insertEscrow(from);
        await client.query('UPDATE escrows SET state = $1 WHERE id = $2', [to, id]);

        const rows = await history('escrow_status_history', 'escrow_id', id);
        expect(rows.map((r) => r.operation)).to.deep.equal(['INSERT', 'UPDATE']);
        expect(rows[1].old_state).to.equal(from);
        expect(rows[1].new_state).to.equal(to);
        expect(rows[1].trade_id).to.be.a('number');
        expect(rows[1].changed_fields).to.deep.equal({ state: { old: from, new: to } });
      });
    }

    it('a balance or fiat_paid change without a state change is recorded', async () => {
      const id = await insertEscrow('FUNDED');
      await client.query('UPDATE escrows SET current_balance = 5, fiat_paid = true WHERE id = $1', [
        id,
      ]);
      const rows = await history('escrow_status_history', 'escrow_id', id);
      expect(rows.map((r) => r.operation)).to.deep.equal(['INSERT', 'UPDATE']);
      expect(rows[1].old_state).to.equal('FUNDED');
      expect(rows[1].new_state).to.equal('FUNDED');
      expect(rows[1].changed_fields).to.deep.equal({
        current_balance: { old: null, new: 5 },
        fiat_paid: { old: false, new: true },
      });
    });

    it('still records under the session_replication_role bypass', async () => {
      const id = await insertEscrow('RELEASED');
      // Without the bypass the finalized-row guard blocks the change.
      expect(
        await expectFailure(`UPDATE escrows SET state = 'RESOLVED' WHERE id = $1`, [id]),
      ).to.equal('YB001');
      await client.query(`SET LOCAL session_replication_role = 'replica'`);
      await client.query(`UPDATE escrows SET state = 'RESOLVED' WHERE id = $1`, [id]);
      const rows = await history('escrow_status_history', 'escrow_id', id);
      expect(rows.map((r) => r.new_state)).to.deep.equal(['RELEASED', 'RESOLVED']);
    });
  });

  describe('offer history', () => {
    it('records INSERT, field UPDATE and DELETE; skips updated_at-only UPDATE', async () => {
      const id = await insertOffer();
      await client.query('UPDATE offers SET updated_at = NOW() WHERE id = $1', [id]);
      await client.query('UPDATE offers SET rate_adjustment = 1.05 WHERE id = $1', [id]);
      await client.query('DELETE FROM offers WHERE id = $1', [id]);

      const rows = await history('offer_status_history', 'offer_id', id);
      expect(rows.map((r) => r.operation)).to.deep.equal(['INSERT', 'UPDATE', 'DELETE']);
      expect(rows[1].changed_fields).to.deep.equal({ rate_adjustment: { old: 1.0, new: 1.05 } });
      expect(rows[2].changed_fields.offer_type).to.deep.equal({ old: 'SELL', new: null });
    });
  });

  describe('append-only guards', () => {
    const tables: [string, () => Promise<unknown>][] = [
      ['trade_status_history', () => insertTrade({})],
      ['escrow_status_history', () => insertEscrow('CREATED')],
      ['offer_status_history', () => insertOffer()],
    ];

    for (const [table, seed] of tables) {
      it(`${table}: UPDATE, DELETE and TRUNCATE all fail`, async () => {
        await seed();
        expect(await expectFailure(`UPDATE ${table} SET actor = 'tamper'`)).to.equal('YB002');
        expect(await expectFailure(`DELETE FROM ${table}`)).to.equal('YB002');
        expect(await expectFailure(`TRUNCATE ${table}`)).to.equal('YB002');
      });

      it(`${table}: DELETE still fails under the session_replication_role bypass`, async () => {
        await seed();
        await client.query(`SET LOCAL session_replication_role = 'replica'`);
        expect(await expectFailure(`DELETE FROM ${table}`)).to.equal('YB002');
      });
    }
  });
});
