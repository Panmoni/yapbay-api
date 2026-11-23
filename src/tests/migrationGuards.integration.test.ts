// One describe per migration that installs a trigger or constraint. Each
// asserts the path the guard allows and the path it rejects, so a guard that
// silently stops working fails here.
//
// The reference is the canonical schema CI builds: schema.sql plus the
// migrations after it. Each describe is labelled with the migration that
// introduced its guard. Where replaying the raw migrations in numeric order
// gives a different result, schema.sql follows production (checked read-only
// in PAN-530): the deadline trigger keeps 0006's release exception although
// 0014 re-creates it without one, and contract_events and escrows enforce
// 0012/0020's global uniques beside 0005/0007's network-scoped ones.
// transactions has only the network-scoped uniques.
//
// Requires a live Postgres with schema.sql + migrations applied — run via
// `pnpm test:integration`. Every test runs in a rolled-back transaction
// (src/tests/utils/migrationHarness.ts).
//
// The status history migration (20261123-132523) is covered by
// statusHistory.integration.test.ts on the same harness, and the admin audit
// log migration (20261123-135856) by adminAudit.integration.test.ts.

import { expect } from 'chai';
import {
  insertAccount,
  insertEscrow,
  insertTrade,
  insertTransaction,
  networkId,
} from './utils/dbFixtures';
import {
  expectAccepted,
  expectRejected,
  SQLSTATE,
  useRollbackClient,
} from './utils/migrationHarness';

const HOUR_MS = 3_600_000;

describe('migration triggers and constraints (integration)', function migrationGuards() {
  this.timeout(10_000);

  const db = useRollbackClient();
  let devnet: number;
  let mainnet: number;

  before(async () => {
    devnet = await networkId(db(), 'solana-devnet');
    mainnet = await networkId(db(), 'solana-mainnet');
  });

  describe('0000/0001/0002 network_family CHECK on networks, escrows, transactions', () => {
    for (const table of ['networks', 'escrows', 'transactions']) {
      it(`${table}.network_family accepts evm/solana and rejects anything else`, async () => {
        const tradeId = await insertTrade(db(), { networkId: devnet });
        const escrowId = await insertEscrow(db(), { tradeId, networkId: devnet });
        const txId = await insertTransaction(db(), { networkId: devnet, hash: 'nf-hash' });
        const id = { networks: devnet, escrows: escrowId, transactions: txId }[table];

        expect(
          await expectAccepted(
            db(),
            `UPDATE ${table} SET network_family = 'solana' WHERE id = $1`,
            [id],
          ),
        ).to.equal(1);
        for (const bad of ['ethereum', 'EVM', '']) {
          await expectRejected(
            db(),
            `UPDATE ${table} SET network_family = $2 WHERE id = $1`,
            [id, bad],
            { code: SQLSTATE.checkViolation },
          );
        }
      });
    }
  });

  describe('0005/0007/0012 network-scoped unique indexes', () => {
    it('transactions: one hash per network, the same hash on another network is allowed', async () => {
      await insertTransaction(db(), { networkId: devnet, hash: 'dup-hash' });
      await insertTransaction(db(), { networkId: mainnet, hash: 'dup-hash' });
      await expectRejected(
        db(),
        `INSERT INTO transactions (network_id, transaction_hash, type) VALUES ($1, 'dup-hash', 'OTHER')`,
        [devnet],
        { code: SQLSTATE.uniqueViolation },
      );
    });

    it('transactions: one signature per network', async () => {
      const insert = `INSERT INTO transactions (network_id, signature, type) VALUES ($1, 'dup-sig', 'OTHER')`;
      await expectAccepted(db(), insert, [devnet]);
      await expectAccepted(db(), insert, [mainnet]);
      await expectRejected(db(), insert, [devnet], { code: SQLSTATE.uniqueViolation });
    });

    it('contract_events: one (transaction_hash, log_index) on any network (0012 global unique)', async () => {
      const insert = `INSERT INTO contract_events
        (network_id, event_name, block_number, transaction_hash, log_index, args)
        VALUES ($1, 'EscrowCreated', 1, 'evt-hash', $2, '{}'::jsonb)`;
      await expectAccepted(db(), insert, [devnet, 0]);
      await expectAccepted(db(), insert, [devnet, 1]);
      await expectRejected(db(), insert, [devnet, 0], { code: SQLSTATE.uniqueViolation });
      await expectRejected(db(), insert, [mainnet, 0], { code: SQLSTATE.uniqueViolation });
    });
  });

  describe('0006/0014 enforce_trade_deadlines trigger', () => {
    const past = () => new Date(Date.now() - HOUR_MS);
    const future = () => new Date(Date.now() + HOUR_MS);

    it('allows a state change before the escrow deposit deadline', async () => {
      const id = await insertTrade(db(), {
        networkId: devnet,
        leg1EscrowDepositDeadline: future(),
      });
      await expectAccepted(db(), `UPDATE trades SET leg1_state = 'FUNDED' WHERE id = $1`, [id]);
    });

    it('rejects funding after the escrow deposit deadline has passed', async () => {
      const id = await insertTrade(db(), { networkId: devnet, leg1EscrowDepositDeadline: past() });
      await expectRejected(db(), `UPDATE trades SET leg1_state = 'FUNDED' WHERE id = $1`, [id], {
        code: SQLSTATE.raiseException,
        message: /Leg1 escrow deposit deadline/,
      });
    });

    it('rejects marking fiat paid after the fiat payment deadline has passed', async () => {
      const id = await insertTrade(db(), {
        networkId: devnet,
        leg1State: 'FUNDED',
        leg1FiatPaymentDeadline: past(),
      });
      await expectRejected(db(), `UPDATE trades SET leg1_state = 'FIAT_PAID' WHERE id = $1`, [id], {
        code: SQLSTATE.raiseException,
        message: /Leg1 fiat payment deadline/,
      });
    });

    it('0006: still allows release and cancellation after a deadline has passed', async () => {
      const released = await insertTrade(db(), {
        networkId: devnet,
        leg1State: 'FIAT_PAID',
        leg1FiatPaymentDeadline: past(),
      });
      await expectAccepted(db(), `UPDATE trades SET leg1_state = 'RELEASED' WHERE id = $1`, [
        released,
      ]);

      const cancelled = await insertTrade(db(), {
        networkId: devnet,
        leg1EscrowDepositDeadline: past(),
      });
      await expectAccepted(
        db(),
        `UPDATE trades SET overall_status = 'CANCELLED', leg1_state = 'CANCELLED' WHERE id = $1`,
        [cancelled],
      );
    });
  });

  describe('0015 accounts_role_check', () => {
    it('accepts user and admin, rejects any other role', async () => {
      await insertAccount(db(), { wallet: 'roleUser', role: 'user' });
      await insertAccount(db(), { wallet: 'roleAdmin', role: 'admin' });
      await expectRejected(
        db(),
        `INSERT INTO accounts (wallet_address, username, email, role)
         VALUES ('roleRoot', 'role_root', 'root@example.test', 'root')`,
        [],
        { code: SQLSTATE.checkViolation },
      );
    });
  });

  describe('0017 contract_events.transaction_id foreign key', () => {
    const insert = `INSERT INTO contract_events
      (network_id, event_name, block_number, transaction_hash, log_index, args, transaction_id)
      VALUES ($1, 'EscrowCreated', 1, 'fk-hash', 0, '{}'::jsonb, $2)`;

    it('accepts an event that points at an existing transaction', async () => {
      const txId = await insertTransaction(db(), { networkId: devnet, hash: 'fk-hash' });
      await expectAccepted(db(), insert, [devnet, txId]);
    });

    it('rejects an event that points at a missing transaction', async () => {
      await expectRejected(db(), insert, [devnet, 2_147_483_000], {
        code: SQLSTATE.foreignKeyViolation,
      });
    });
  });

  describe('0007/0020 one on-chain escrow id per trade', () => {
    const insert = `INSERT INTO escrows (trade_id, network_id, escrow_address, seller_address,
         buyer_address, arbitrator_address, amount, state, sequential, onchain_escrow_id)
       VALUES ($1, $2, 'e', 's', 'b', 'a', '1.000000', 'CREATED', false, '42')`;

    it('rejects a second escrow with the same trade, on-chain id and network', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      await insertEscrow(db(), { tradeId, networkId: devnet, onchainEscrowId: '42' });
      await expectRejected(db(), insert, [tradeId, devnet], { code: SQLSTATE.uniqueViolation });
    });

    it('rejects the same trade and on-chain id on another network (0020 global unique)', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      await insertEscrow(db(), { tradeId, networkId: devnet, onchainEscrowId: '42' });
      await expectRejected(db(), insert, [tradeId, mainnet], { code: SQLSTATE.uniqueViolation });
    });

    it('allows several escrows without an on-chain id yet', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      await insertEscrow(db(), { tradeId, networkId: devnet });
      await insertEscrow(db(), { tradeId, networkId: devnet });
    });
  });

  describe('0008/0013/0019 foreign keys from transactions, trade_cancellations, escrow_id_mapping', () => {
    const missing = 2_147_483_000;

    it('0008: transactions.related_trade_id and related_escrow_db_id must exist', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      const escrowId = await insertEscrow(db(), { tradeId, networkId: devnet });
      const insert = `INSERT INTO transactions
        (network_id, transaction_hash, type, related_trade_id, related_escrow_db_id)
        VALUES ($1, $2, 'OTHER', $3, $4)`;
      await expectAccepted(db(), insert, [devnet, 'fk-ok', tradeId, escrowId]);
      await expectRejected(db(), insert, [devnet, 'fk-trade', missing, null], {
        code: SQLSTATE.foreignKeyViolation,
      });
      await expectRejected(db(), insert, [devnet, 'fk-escrow', null, missing], {
        code: SQLSTATE.foreignKeyViolation,
      });
    });

    it('0013: trade_cancellations.trade_id must exist', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      const insert = `INSERT INTO trade_cancellations (trade_id, network_id, actor, deadline_field)
        VALUES ($1, $2, 'system', 'leg1_escrow_deposit_deadline')`;
      await expectAccepted(db(), insert, [tradeId, devnet]);
      await expectRejected(db(), insert, [missing, devnet], {
        code: SQLSTATE.foreignKeyViolation,
      });
    });

    it('0019: escrow_id_mapping needs an existing escrow and one blockchain id per network', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      const escrowId = await insertEscrow(db(), { tradeId, networkId: devnet });
      const insert = `INSERT INTO escrow_id_mapping (blockchain_id, database_id, network_id)
        VALUES ('chain-7', $1, $2)`;
      await expectAccepted(db(), insert, [escrowId, devnet]);
      await expectAccepted(db(), insert, [escrowId, mainnet]);
      await expectRejected(db(), insert, [escrowId, devnet], { code: SQLSTATE.uniqueViolation });
      await expectRejected(
        db(),
        `INSERT INTO escrow_id_mapping (blockchain_id, database_id, network_id)
         VALUES ('chain-8', $1, $2)`,
        [missing, devnet],
        { code: SQLSTATE.foreignKeyViolation },
      );
    });
  });

  describe('0034 cloudflare_ip_bans one row per IP', () => {
    it('accepts distinct IPs and rejects a duplicate', async () => {
      const insert = `INSERT INTO cloudflare_ip_bans (ip_address, ban_reason, pattern_matched, expires_at)
        VALUES ($1, 'test', 'test', NOW() + INTERVAL '1 hour')`;
      await expectAccepted(db(), insert, ['192.0.2.1']);
      await expectAccepted(db(), insert, ['192.0.2.2']);
      await expectRejected(db(), insert, ['192.0.2.1'], { code: SQLSTATE.uniqueViolation });
    });
  });

  describe('0026 contract_auto_cancellations status CHECK', () => {
    const insert = `INSERT INTO contract_auto_cancellations (escrow_id, network_id, status)
      VALUES (1, $1, $2)`;

    it('accepts SUCCESS, FAILED and PENDING', async () => {
      for (const status of ['SUCCESS', 'FAILED', 'PENDING']) {
        await expectAccepted(db(), insert, [devnet, status]);
      }
    });

    it('rejects any other status', async () => {
      await expectRejected(db(), insert, [devnet, 'DONE'], { code: SQLSTATE.checkViolation });
    });
  });

  describe('0027 divvi_referrals unique (transaction_hash, chain_id)', () => {
    before(async function divviPresent() {
      const res = await db().query(`SELECT to_regclass('public.divvi_referrals') AS t`);
      if (res.rows[0].t === null) {
        // schema.sql does not create divvi_referrals, so a database built from
        // schema.sql lacks it until schema.sql is synced with 0027.
        console.warn('[migrationGuards] divvi_referrals missing; skipping 0027 tests');
        this.skip();
      }
    });

    const insert = `INSERT INTO divvi_referrals (wallet_address, transaction_hash, chain_id)
      VALUES ('0xabc', 'divvi-hash', $1)`;

    it('allows the same transaction hash on different chains, rejects a duplicate', async () => {
      await expectAccepted(db(), insert, [101]);
      await expectAccepted(db(), insert, [102]);
      await expectRejected(db(), insert, [101], { code: SQLSTATE.uniqueViolation });
    });
  });

  describe('0035/0036 idempotency keys unique per user, and per anonymous caller', () => {
    const insert = `INSERT INTO idempotency_records
      (key, user_sub, route, request_hash, response_status, response_body)
      VALUES ($1, $2, 'POST /x', 'h', 200, '{}'::jsonb)`;

    it('lets two users reuse one key', async () => {
      await expectAccepted(db(), insert, ['shared-key', 'user-a']);
      await expectAccepted(db(), insert, ['shared-key', 'user-b']);
      await expectAccepted(db(), insert, ['shared-key', null]);
    });

    it('rejects the same key twice for one user', async () => {
      await expectAccepted(db(), insert, ['user-key', 'user-a']);
      await expectRejected(db(), insert, ['user-key', 'user-a'], {
        code: SQLSTATE.uniqueViolation,
      });
    });

    it('rejects the same key twice for anonymous callers', async () => {
      await expectAccepted(db(), insert, ['anon-key', null]);
      await expectRejected(db(), insert, ['anon-key', null], { code: SQLSTATE.uniqueViolation });
    });
  });

  describe('20261122-182320 idempotency_records_pending_consistent CHECK', () => {
    const insert = `INSERT INTO idempotency_records
      (key, user_sub, route, request_hash, response_status, response_body)
      VALUES ($1, 'user-a', 'POST /x', 'h', $2, $3::jsonb)`;

    it('accepts a pending placeholder and a completed record', async () => {
      await expectAccepted(db(), insert, ['pending', null, null]);
      await expectAccepted(db(), insert, ['complete', 201, '{"ok":true}']);
    });

    it('rejects a status without a body, and a body without a status', async () => {
      await expectRejected(db(), insert, ['no-body', 201, null], {
        code: SQLSTATE.checkViolation,
      });
      await expectRejected(db(), insert, ['no-status', null, '{}'], {
        code: SQLSTATE.checkViolation,
      });
    });
  });

  describe('0037/0038 finalized escrows are immutable', () => {
    it('allows changes while the escrow is not terminal', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      const id = await insertEscrow(db(), { tradeId, networkId: devnet, state: 'FUNDED' });
      await expectAccepted(db(), `UPDATE escrows SET state = 'RELEASED' WHERE id = $1`, [id]);
    });

    for (const state of ['RELEASED', 'CANCELLED', 'AUTO_CANCELLED', 'RESOLVED']) {
      it(`rejects UPDATE and DELETE of a ${state} escrow`, async () => {
        const tradeId = await insertTrade(db(), { networkId: devnet });
        const id = await insertEscrow(db(), { tradeId, networkId: devnet, state });
        await expectRejected(db(), 'UPDATE escrows SET fiat_paid = true WHERE id = $1', [id], {
          code: SQLSTATE.finalizedRow,
          message: /finalized/,
        });
        await expectRejected(db(), 'DELETE FROM escrows WHERE id = $1', [id], {
          code: SQLSTATE.finalizedRow,
        });
      });
    }

    it('0038: rejects a terminal-to-terminal flip (RELEASED -> RESOLVED)', async () => {
      const tradeId = await insertTrade(db(), { networkId: devnet });
      const id = await insertEscrow(db(), { tradeId, networkId: devnet, state: 'RELEASED' });
      await expectRejected(db(), `UPDATE escrows SET state = 'RESOLVED' WHERE id = $1`, [id], {
        code: SQLSTATE.finalizedRow,
      });
    });
  });

  describe('0037/0038 finalized trades are immutable', () => {
    it('allows changes while the trade is in progress', async () => {
      const id = await insertTrade(db(), { networkId: devnet });
      await expectAccepted(db(), `UPDATE trades SET overall_status = 'COMPLETED' WHERE id = $1`, [
        id,
      ]);
    });

    for (const status of ['COMPLETED', 'CANCELLED']) {
      it(`rejects UPDATE and DELETE of a ${status} trade`, async () => {
        const id = await insertTrade(db(), { networkId: devnet, overallStatus: status });
        await expectRejected(
          db(),
          `UPDATE trades SET overall_status = 'IN_PROGRESS' WHERE id = $1`,
          [id],
          { code: SQLSTATE.finalizedRow, message: /finalized/ },
        );
        await expectRejected(db(), 'DELETE FROM trades WHERE id = $1', [id], {
          code: SQLSTATE.finalizedRow,
        });
      });
    }
  });

  describe('0037/0038 transactions are append-only', () => {
    it('allows the listener backfill: PENDING -> SUCCESS plus non-financial columns', async () => {
      const id = await insertTransaction(db(), { networkId: devnet, hash: 'tx-ok' });
      await expectAccepted(
        db(),
        `UPDATE transactions SET status = 'SUCCESS', block_number = 7, error_message = NULL
         WHERE id = $1`,
        [id],
      );
    });

    it('rejects DELETE', async () => {
      const id = await insertTransaction(db(), { networkId: devnet, hash: 'tx-del' });
      await expectRejected(db(), 'DELETE FROM transactions WHERE id = $1', [id], {
        code: SQLSTATE.finalizedRow,
        message: /append-only/,
      });
    });

    it('rejects a change to a financial column', async () => {
      const id = await insertTransaction(db(), { networkId: devnet, hash: 'tx-fin' });
      await expectRejected(
        db(),
        `UPDATE transactions SET transaction_hash = 'tx-forged' WHERE id = $1`,
        [id],
        { code: SQLSTATE.finalizedRow, message: /financial columns/ },
      );
    });

    it('0038: rejects leaving a terminal status (SUCCESS -> PENDING)', async () => {
      const id = await insertTransaction(db(), {
        networkId: devnet,
        hash: 'tx-term',
        status: 'SUCCESS',
      });
      await expectRejected(db(), `UPDATE transactions SET status = 'PENDING' WHERE id = $1`, [id], {
        code: SQLSTATE.finalizedRow,
        message: /terminal/,
      });
    });
  });
});
