import { BN, BorshCoder, type Idl, utils } from '@coral-xyz/anchor';
import {
  type AccountInfo,
  type Connection,
  Keypair,
  type PublicKey,
  Transaction,
} from '@solana/web3.js';
import { expect } from 'chai';
import type { PoolClient } from 'pg';
import idlJson from '../contracts/solana/idl.json';
import pool from '../db';
import { expireDeadlines, expireDeadlinesForNetwork } from '../services/deadlineService';
import {
  deriveEscrowPda,
  type OnchainEscrow,
  runSolanaAutoCancel,
} from '../services/solanaAutoCancel';

// Deadline processing for Solana trades, end to end across its three layers:
// the enforce_trade_deadlines trigger, the deadline job (deadlineService) and
// the on-chain escrow auto-cancel (solanaAutoCancel). No test talks to a real
// cluster: the Connection is a stub that records what would have been sent.
//
// Rows the deadline job cancels stay behind: the finalized-row triggers
// (migration 0038) forbid deleting a CANCELLED trade or an AUTO_CANCELLED
// escrow. Every assertion is scoped to the ids this file created.

const HOUR_MS = 3_600_000;
const HOUR = 3600;
const coder = new BorshCoder(idlJson as Idl);
const programId = Keypair.generate().publicKey;
const usdcMint = Keypair.generate().publicKey;

type Db = Pick<PoolClient, 'query'>;

interface TradeFields {
  id?: number;
  leg1_escrow_deposit_deadline?: Date;
  leg1_escrow_onchain_id?: string;
  leg1_fiat_payment_deadline?: Date;
  leg1_state?: string;
  leg2_escrow_deposit_deadline?: Date;
  leg2_state?: string;
  network_id: number;
}

async function insertTrade(db: Db, fields: TradeFields): Promise<number> {
  const { rows } = await db.query(
    `INSERT INTO trades (
       overall_status, from_fiat_currency, destination_fiat_currency,
       leg1_state, leg1_crypto_amount, leg1_fiat_currency,
       leg1_escrow_deposit_deadline, leg1_fiat_payment_deadline,
       leg2_state, leg2_escrow_deposit_deadline, network_id, leg1_escrow_onchain_id, id
     ) VALUES ('IN_PROGRESS', 'USD', 'USD', $1, 1.0, 'USD', $2, $3, $4, $5, $6, $7,
               COALESCE($8, nextval(pg_get_serial_sequence('trades', 'id'))))
     RETURNING id`,
    [
      fields.leg1_state ?? 'CREATED',
      fields.leg1_escrow_deposit_deadline ?? null,
      fields.leg1_fiat_payment_deadline ?? null,
      fields.leg2_state ?? null,
      fields.leg2_escrow_deposit_deadline ?? null,
      fields.network_id,
      fields.leg1_escrow_onchain_id ?? null,
      fields.id ?? null,
    ],
  );
  return rows[0].id;
}

async function networkIdByName(name: string): Promise<number> {
  const { rows } = await pool.query('SELECT id FROM networks WHERE name = $1', [name]);
  if (rows.length === 0) {
    throw new Error(`network ${name} missing from the test database`);
  }
  return rows[0].id;
}

async function tradeRow(id: number) {
  const { rows } = await pool.query(
    `SELECT overall_status, leg1_state, leg1_cancelled_at, cancelled
       FROM trades WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function cancellationsFor(id: number) {
  const { rows } = await pool.query(
    `SELECT network_id, actor, deadline_field FROM trade_cancellations
      WHERE trade_id = $1 ORDER BY id`,
    [id],
  );
  return rows;
}

/** Deletes what the finalized-row triggers allow: open trades and their rows. */
async function cleanUp(tradeIds: number[]): Promise<void> {
  if (tradeIds.length === 0) {
    return;
  }
  await pool.query(
    `DELETE FROM escrows
      WHERE trade_id = ANY($1) AND state NOT IN ('RELEASED', 'CANCELLED', 'AUTO_CANCELLED', 'RESOLVED')`,
    [tradeIds],
  );
  await pool.query(
    `DELETE FROM trade_cancellations
      WHERE trade_id IN (SELECT id FROM trades WHERE id = ANY($1) AND overall_status = 'IN_PROGRESS')`,
    [tradeIds],
  );
  await pool.query(
    `DELETE FROM trades t
      WHERE t.id = ANY($1) AND t.overall_status = 'IN_PROGRESS'
        AND NOT EXISTS (SELECT 1 FROM escrows e WHERE e.trade_id = t.id)`,
    [tradeIds],
  );
}

describe('Solana deadline processing: trigger enforcement', () => {
  let client: PoolClient;
  let devnetId: number;
  const past = () => new Date(Date.now() - HOUR_MS);
  const future = () => new Date(Date.now() + HOUR_MS);

  before(async () => {
    devnetId = await networkIdByName('solana-devnet');
    client = await pool.connect();
  });

  // Each test runs in its own transaction and rolls back, so nothing persists.
  beforeEach(() => client.query('BEGIN'));
  afterEach(() => client.query('ROLLBACK'));
  after(() => client.release());

  async function expectBlocked(sql: string, params: unknown[], message: RegExp): Promise<void> {
    let error: Error | undefined;
    try {
      await client.query(sql, params);
    } catch (err) {
      error = err as Error;
    }
    expect(error, 'trigger should have rejected the update').to.be.instanceOf(Error);
    expect(error!.message).to.match(message);
  }

  it('blocks funding a Solana trade once its leg 1 deposit deadline has passed', async () => {
    const id = await insertTrade(client, {
      network_id: devnetId,
      leg1_escrow_deposit_deadline: past(),
    });
    await expectBlocked(
      "UPDATE trades SET leg1_state = 'FUNDED' WHERE id = $1",
      [id],
      /Leg1 escrow deposit deadline/,
    );
  });

  it('blocks marking fiat paid once the leg 1 fiat payment deadline has passed', async () => {
    const id = await insertTrade(client, {
      network_id: devnetId,
      leg1_state: 'FUNDED',
      leg1_fiat_payment_deadline: past(),
    });
    await expectBlocked(
      "UPDATE trades SET leg1_state = 'FIAT_PAID' WHERE id = $1",
      [id],
      /Leg1 fiat payment deadline/,
    );
  });

  it('blocks a leg 2 transition once the leg 2 deposit deadline has passed', async () => {
    const id = await insertTrade(client, {
      network_id: devnetId,
      leg2_state: 'CREATED',
      leg2_escrow_deposit_deadline: past(),
    });
    await expectBlocked(
      "UPDATE trades SET leg2_state = 'FUNDED' WHERE id = $1",
      [id],
      /Leg2 escrow deposit deadline/,
    );
  });

  it('allows the same transition while the deadline is still ahead', async () => {
    const id = await insertTrade(client, {
      network_id: devnetId,
      leg1_escrow_deposit_deadline: future(),
    });
    await client.query("UPDATE trades SET leg1_state = 'FUNDED' WHERE id = $1", [id]);
    const { rows } = await client.query('SELECT leg1_state FROM trades WHERE id = $1', [id]);
    expect(rows[0].leg1_state).to.equal('FUNDED');
  });

  it('allows cancelling an overdue Solana trade', async () => {
    const id = await insertTrade(client, {
      network_id: devnetId,
      leg1_escrow_deposit_deadline: past(),
    });
    await client.query(
      "UPDATE trades SET overall_status = 'CANCELLED', leg1_state = 'CANCELLED' WHERE id = $1",
      [id],
    );
    const { rows } = await client.query('SELECT overall_status FROM trades WHERE id = $1', [id]);
    expect(rows[0].overall_status).to.equal('CANCELLED');
  });
});

describe('Solana deadline processing: network-specific deadline job', () => {
  let devnetId: number;
  let mainnetId: number;
  const tradeIds: number[] = [];
  const past = () => new Date(Date.now() - HOUR_MS);

  async function seed(fields: TradeFields): Promise<number> {
    const id = await insertTrade(pool, fields);
    tradeIds.push(id);
    return id;
  }

  before(async () => {
    devnetId = await networkIdByName('solana-devnet');
    mainnetId = await networkIdByName('solana-mainnet');
    const { rows } = await pool.query('SELECT id, is_active FROM networks WHERE id = ANY($1)', [
      [devnetId, mainnetId],
    ]);
    const active = new Map(rows.map((r) => [r.id, r.is_active]));
    // The isolation tests below rely on devnet active and mainnet inactive,
    // which is how schema.sql seeds the networks.
    expect(active.get(devnetId), 'solana-devnet active').to.equal(true);
    expect(active.get(mainnetId), 'solana-mainnet inactive').to.equal(false);
  });

  after(() => cleanUp(tradeIds));

  it('cancels overdue Solana trades and records the deadline and network', async () => {
    const unfunded = await seed({ network_id: devnetId, leg1_escrow_deposit_deadline: past() });
    const unpaid = await seed({
      network_id: devnetId,
      leg1_state: 'FUNDED',
      leg1_fiat_payment_deadline: past(),
    });

    await expireDeadlinesForNetwork(devnetId);

    for (const id of [unfunded, unpaid]) {
      const row = await tradeRow(id);
      expect(row).to.include({ overall_status: 'CANCELLED', leg1_state: 'CANCELLED' });
      expect(row.cancelled).to.equal(true);
      expect(row.leg1_cancelled_at).to.be.instanceOf(Date);
    }
    expect(await cancellationsFor(unfunded)).to.deep.equal([
      { network_id: devnetId, actor: 'system', deadline_field: 'leg1_escrow_deposit_deadline' },
    ]);
    expect(await cancellationsFor(unpaid)).to.deep.equal([
      { network_id: devnetId, actor: 'system', deadline_field: 'leg1_fiat_payment_deadline' },
    ]);
  });

  it('leaves a fiat-paid trade and a trade with time left alone', async () => {
    const paid = await seed({
      network_id: devnetId,
      leg1_state: 'FIAT_PAID',
      leg1_fiat_payment_deadline: past(),
    });
    const notYet = await seed({
      network_id: devnetId,
      leg1_escrow_deposit_deadline: new Date(Date.now() + HOUR_MS),
    });

    await expireDeadlinesForNetwork(devnetId);

    expect(await tradeRow(paid)).to.include({
      overall_status: 'IN_PROGRESS',
      leg1_state: 'FIAT_PAID',
    });
    expect(await tradeRow(notYet)).to.include({
      overall_status: 'IN_PROGRESS',
      leg1_state: 'CREATED',
    });
    expect(await cancellationsFor(paid)).to.deep.equal([]);
    expect(await cancellationsFor(notYet)).to.deep.equal([]);
  });

  it('only touches trades on the network it is run for', async () => {
    const onDevnet = await seed({ network_id: devnetId, leg1_escrow_deposit_deadline: past() });
    const onMainnet = await seed({ network_id: mainnetId, leg1_escrow_deposit_deadline: past() });

    await expireDeadlinesForNetwork(devnetId);
    expect((await tradeRow(onDevnet)).overall_status).to.equal('CANCELLED');
    expect((await tradeRow(onMainnet)).overall_status).to.equal('IN_PROGRESS');

    // The mainnet trade is cancellable: its own network's run cancels it.
    await expireDeadlinesForNetwork(mainnetId);
    expect((await tradeRow(onMainnet)).overall_status).to.equal('CANCELLED');
    expect(await cancellationsFor(onMainnet)).to.deep.equal([
      { network_id: mainnetId, actor: 'system', deadline_field: 'leg1_escrow_deposit_deadline' },
    ]);
  });

  it('runs every active network and skips inactive ones', async () => {
    const onDevnet = await seed({ network_id: devnetId, leg1_escrow_deposit_deadline: past() });
    const onMainnet = await seed({ network_id: mainnetId, leg1_escrow_deposit_deadline: past() });

    await expireDeadlines();

    expect((await tradeRow(onDevnet)).overall_status).to.equal('CANCELLED');
    expect((await tradeRow(onMainnet)).overall_status).to.equal('IN_PROGRESS');
  });
});

/**
 * Stub cluster: holds escrow accounts by address and, on a sent auto-cancel,
 * closes the escrow account the way the program does.
 */
class StubConnection {
  accounts = new Map<string, AccountInfo<Buffer>>();
  sent: Transaction[] = [];
  landed = new Set<string>();

  constructor(public clusterTime: number) {}

  async getSignatureStatuses(sigs: string[]) {
    return {
      context: { slot: 1 },
      value: sigs.map((s) =>
        this.landed.has(s)
          ? { slot: 1, confirmations: null, err: null, confirmationStatus: 'confirmed' }
          : null,
      ),
    };
  }

  async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
    return {
      context: { slot: 1 },
      value: keys.map((k) => this.accounts.get(k.toBase58()) ?? null),
    };
  }

  async getSlot() {
    return 1;
  }

  async getBlockTime() {
    return this.clusterTime;
  }

  async getLatestBlockhash() {
    return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 };
  }

  async sendRawTransaction(raw: Buffer): Promise<string> {
    const tx = Transaction.from(raw);
    this.sent.push(tx);
    const escrowKey = tx.instructions.at(-1)?.keys[2];
    if (!escrowKey) {
      throw new Error('fake connection: cancel instruction has no escrow account key');
    }
    this.accounts.delete(escrowKey.pubkey.toBase58());
    const sig = utils.bytes.bs58.encode(tx.signature!);
    this.landed.add(sig);
    return sig;
  }

  async confirmTransaction() {
    return { context: { slot: 1 }, value: { err: null } };
  }
}

async function encodeEscrow(e: OnchainEscrow): Promise<Buffer> {
  const buf = await coder.accounts.encode('Escrow', {
    escrow_id: new BN(e.escrowId.toString()),
    trade_id: new BN(e.tradeId.toString()),
    seller: e.seller,
    buyer: Keypair.generate().publicKey,
    arbitrator: e.arbitrator,
    amount: new BN(10_000_000),
    fee: new BN(100_000),
    deposit_deadline: new BN(e.depositDeadline),
    fiat_deadline: new BN(e.fiatDeadline),
    state: { [e.state]: {} },
    sequential: false,
    sequential_escrow_address: null,
    fiat_paid: e.fiatPaid,
    counter: new BN(0),
    dispute_initiator: null,
    dispute_initiated_time: null,
    dispute_evidence_hash_buyer: null,
    dispute_evidence_hash_seller: null,
    dispute_resolution_hash: null,
    tracked_balance: new BN(0),
  });
  // On-chain accounts are allocated with Rust struct padding past the borsh size.
  return Buffer.concat([buf, Buffer.alloc(64)]);
}

describe('Solana deadline processing: expired escrows after the deadline job', () => {
  const arbitrator = Keypair.generate();
  const tradeIds: number[] = [];
  const escrowIds: string[] = [];
  let devnetId: number;
  let mainnetId: number;

  before(async () => {
    devnetId = await networkIdByName('solana-devnet');
    mainnetId = await networkIdByName('solana-mainnet');
  });

  after(async () => {
    if (escrowIds.length > 0) {
      await pool.query('DELETE FROM contract_auto_cancellations WHERE escrow_id = ANY($1)', [
        escrowIds,
      ]);
    }
    await cleanUp(tradeIds);
  });

  /**
   * A Funded Solana escrow whose fiat deadline passed `overdueSec` ago, backing
   * leg 1 of a FUNDED trade whose DB fiat deadline passed at the same moment.
   */
  async function seedOverdue(
    conn: StubConnection,
    networkId: number,
    nowSec: number,
    overdueSec: number,
  ): Promise<{ escrowDbId: number; onchainId: string; tradeId: number }> {
    const deadlineSec = nowSec - overdueSec;
    // The escrow link goes in with the insert: once the fiat deadline has
    // passed, the trigger rejects an UPDATE that sets it on a FUNDED leg. So
    // reserve the trade id first and derive the on-chain ids from it.
    // contract_auto_cancellations.escrow_id is an INTEGER, so keep it small.
    const { rows: reserved } = await pool.query(
      "SELECT nextval(pg_get_serial_sequence('trades', 'id')) AS id",
    );
    const reservedId = Number(reserved[0].id);
    const escrowId = BigInt(reservedId) * 1000n + 49n;
    const onchainId = escrowId.toString();
    escrowIds.push(onchainId);
    const tradeId = await insertTrade(pool, {
      id: reservedId,
      network_id: networkId,
      leg1_state: 'FUNDED',
      leg1_fiat_payment_deadline: new Date(deadlineSec * 1000),
      leg1_escrow_onchain_id: onchainId,
    });
    tradeIds.push(tradeId);
    const escrow: OnchainEscrow = {
      escrowId,
      tradeId: BigInt(reservedId),
      seller: Keypair.generate().publicKey,
      arbitrator: arbitrator.publicKey,
      depositDeadline: deadlineSec - HOUR,
      fiatDeadline: deadlineSec,
      fiatPaid: false,
      state: 'Funded',
    };
    const pda = deriveEscrowPda(programId, escrow.escrowId, escrow.tradeId);
    const { rows } = await pool.query(
      `INSERT INTO escrows (trade_id, network_id, escrow_address, onchain_escrow_id, seller_address,
         buyer_address, arbitrator_address, amount, state, sequential, network_family, program_id,
         escrow_pda, escrow_onchain_id, trade_onchain_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 10, 'FUNDED', false, 'solana', $8, $3, $4, $9)
       RETURNING id`,
      [
        tradeId,
        networkId,
        pda.toBase58(),
        onchainId,
        escrow.seller.toBase58(),
        Keypair.generate().publicKey.toBase58(),
        arbitrator.publicKey.toBase58(),
        programId.toBase58(),
        escrow.tradeId.toString(),
      ],
    );
    conn.accounts.set(pda.toBase58(), {
      data: await encodeEscrow(escrow),
      executable: false,
      lamports: 1,
      owner: programId,
    });
    return { escrowDbId: rows[0].id, onchainId, tradeId };
  }

  function autoCancel(conn: StubConnection, networkId: number, nowMs: number) {
    return runSolanaAutoCancel({
      networkId,
      connection: conn as unknown as Connection,
      arbitrator,
      programId,
      usdcMint,
      delayHours: 1,
      batchSize: 50,
      now: () => nowMs,
    });
  }

  async function escrowState(id: number): Promise<string> {
    const { rows } = await pool.query('SELECT state FROM escrows WHERE id = $1', [id]);
    return rows[0].state;
  }

  async function attempts(onchainId: string): Promise<string[]> {
    const { rows } = await pool.query(
      'SELECT status FROM contract_auto_cancellations WHERE escrow_id = $1 ORDER BY id',
      [onchainId],
    );
    return rows.map((r) => r.status);
  }

  it('refunds the escrow of a trade the deadline job already cancelled', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const conn = new StubConnection(nowSec);
    const seeded = await seedOverdue(conn, devnetId, nowSec, 2 * HOUR);

    // The deadline job runs first and closes the trade in the DB only.
    await expireDeadlinesForNetwork(devnetId);
    expect((await tradeRow(seeded.tradeId)).overall_status).to.equal('CANCELLED');
    expect(await escrowState(seeded.escrowDbId)).to.equal('FUNDED');

    // Funds are still locked on-chain until the monitor sends auto_cancel.
    await autoCancel(conn, devnetId, nowMs);
    expect(conn.sent).to.have.length(1);
    expect(await escrowState(seeded.escrowDbId)).to.equal('AUTO_CANCELLED');
    expect(await attempts(seeded.onchainId)).to.deep.equal(['PENDING', 'SUCCESS']);

    // The finalized trade is left as the deadline job wrote it: one
    // cancellation row, no second one from the monitor.
    expect(await cancellationsFor(seeded.tradeId)).to.deep.equal([
      { network_id: devnetId, actor: 'system', deadline_field: 'leg1_fiat_payment_deadline' },
    ]);

    await autoCancel(conn, devnetId, nowMs);
    expect(conn.sent).to.have.length(1);
  });

  it('holds the refund until the auto-cancel delay has passed, then sends it', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const conn = new StubConnection(nowSec);
    // Overdue by half an hour: past the DB deadline, inside the 1h delay.
    const seeded = await seedOverdue(conn, devnetId, nowSec, HOUR / 2);

    await expireDeadlinesForNetwork(devnetId);
    expect((await tradeRow(seeded.tradeId)).overall_status).to.equal('CANCELLED');

    await autoCancel(conn, devnetId, nowMs);
    expect(conn.sent).to.have.length(0);
    expect(await escrowState(seeded.escrowDbId)).to.equal('FUNDED');

    // A cancelled trade does not strand the funds: once cluster time passes
    // deadline + delay, the escrow is refunded.
    const laterMs = nowMs + HOUR_MS;
    conn.clusterTime = nowSec + HOUR;
    await autoCancel(conn, devnetId, laterMs);
    expect(conn.sent).to.have.length(1);
    expect(await escrowState(seeded.escrowDbId)).to.equal('AUTO_CANCELLED');
  });

  it("does not touch another network's expired escrow", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const conn = new StubConnection(nowSec);
    const onMainnet = await seedOverdue(conn, mainnetId, nowSec, 2 * HOUR);

    const summary = await autoCancel(conn, devnetId, nowMs);
    expect(conn.sent).to.have.length(0);
    expect(await escrowState(onMainnet.escrowDbId)).to.equal('FUNDED');
    expect(await attempts(onMainnet.onchainId)).to.deep.equal([]);
    expect(summary.cancelled).to.equal(0);
  });
});
