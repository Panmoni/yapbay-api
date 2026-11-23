import { BN, BorshCoder, type Idl, utils } from '@coral-xyz/anchor';
import {
  type AccountInfo,
  type Connection,
  Keypair,
  PublicKey,
  Transaction,
} from '@solana/web3.js';
import { expect } from 'chai';
import idlJson from '../contracts/solana/idl.json';
import pool from '../db';
import {
  buildAutoCancelInstruction,
  decideAutoCancel,
  decodeEscrowAccount,
  deriveAssociatedTokenAddress,
  deriveEscrowPda,
  deriveEscrowTokenPda,
  type OnchainEscrow,
  runSolanaAutoCancel,
} from '../services/solanaAutoCancel';
import { AdvisoryLockNamespace, tryAcquireSessionLock } from '../utils/advisoryLock';
import { createTestAccount, createTestOffer, createTestTrade } from './utils/solanaTestUtils';

// No test here talks to a real cluster: the Connection is a stub that records
// what would have been sent.

const coder = new BorshCoder(idlJson as Idl);
const programId = Keypair.generate().publicKey;
const usdcMint = Keypair.generate().publicKey;
const HOUR = 3600;
const NOW_MS = Date.UTC(2026, 10, 12, 12, 0, 0);
const CLUSTER_NOW_SEC = NOW_MS / 1000;

function escrowFixture(overrides: Partial<OnchainEscrow> = {}): OnchainEscrow {
  return {
    escrowId: 7000n,
    tradeId: 7n,
    seller: Keypair.generate().publicKey,
    arbitrator: Keypair.generate().publicKey,
    depositDeadline: 1_000_000,
    fiatDeadline: 0,
    fiatPaid: false,
    state: 'Created',
    ...overrides,
  };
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

describe('Solana auto-cancel: eligibility', () => {
  const arb = Keypair.generate().publicKey;
  const now = 2_000_000;

  it('cancels a Created escrow once the deposit deadline plus delay has passed', () => {
    const e = escrowFixture({ arbitrator: arb, depositDeadline: now - HOUR - 1 });
    expect(decideAutoCancel(e, arb, now, HOUR, now)).to.deep.equal({
      eligible: true,
      state: 'Created',
    });
  });

  it('waits until strictly past deadline plus delay, like the program', () => {
    const e = escrowFixture({ arbitrator: arb, depositDeadline: now - HOUR });
    expect(decideAutoCancel(e, arb, now, HOUR, now).eligible).to.equal(false);
    expect(decideAutoCancel({ ...e, depositDeadline: now }, arb, now, 0, now).eligible).to.equal(
      false,
    );
  });

  it('cancels a Funded escrow past the fiat deadline plus delay when fiat is unpaid', () => {
    const e = escrowFixture({ arbitrator: arb, state: 'Funded', fiatDeadline: now - 2 * HOUR });
    expect(decideAutoCancel(e, arb, now, HOUR, now)).to.deep.equal({
      eligible: true,
      state: 'Funded',
    });
  });

  it('never cancels a Funded escrow whose fiat is marked paid', () => {
    const e = escrowFixture({
      arbitrator: arb,
      state: 'Funded',
      fiatDeadline: now - 2 * HOUR,
      fiatPaid: true,
    });
    expect(decideAutoCancel(e, arb, now, HOUR, now).eligible).to.equal(false);
  });

  it('never cancels a Disputed escrow, which the program would close without refunding', () => {
    const e = escrowFixture({ arbitrator: arb, state: 'Disputed', depositDeadline: 1 });
    expect(decideAutoCancel(e, arb, now, HOUR, now).eligible).to.equal(false);
  });

  it('waits for finalized cluster time to pass the deadline, whatever the local clock says', () => {
    const e = escrowFixture({ arbitrator: arb, state: 'Funded', fiatDeadline: now - 5 * HOUR });
    expect(decideAutoCancel(e, arb, now, HOUR, e.fiatDeadline).eligible).to.equal(false);
    expect(decideAutoCancel(e, arb, now, HOUR, e.fiatDeadline + 1).eligible).to.equal(true);
  });

  it('skips an escrow whose arbitrator is not this service', () => {
    const e = escrowFixture({ depositDeadline: 1 });
    expect(decideAutoCancel(e, arb, now, HOUR, now).eligible).to.equal(false);
  });
});

describe('Solana auto-cancel: instruction building', () => {
  const arb = Keypair.generate().publicKey;

  it('derives the seller refund account under the SPL associated token program', () => {
    // Independent of the service's constants: the program does not check this
    // account, so a wrong derivation only shows up as a failed refund.
    const owner = Keypair.generate().publicKey;
    const expected = PublicKey.findProgramAddressSync(
      [
        owner.toBuffer(),
        new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA').toBuffer(),
        usdcMint.toBuffer(),
      ],
      new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
    )[0];
    expect(deriveAssociatedTokenAddress(owner, usdcMint).equals(expected)).to.equal(true);
  });

  it('passes no vault or seller token account for a Created escrow', () => {
    const e = escrowFixture({ arbitrator: arb });
    const pda = deriveEscrowPda(programId, e.escrowId, e.tradeId);
    const ix = buildAutoCancelInstruction({
      arbitrator: arb,
      coder,
      escrow: e,
      escrowPda: pda,
      programId,
      state: 'Created',
      usdcMint,
    });
    const keys = ix.keys.map((k) => k.pubkey.toBase58());
    expect(keys).to.deep.equal([
      arb.toBase58(),
      e.seller.toBase58(),
      pda.toBase58(),
      programId.toBase58(),
      programId.toBase58(),
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    ]);
    expect([...ix.data]).to.deep.equal([83, 161, 99, 154, 167, 3, 133, 159]);
  });

  it("refunds a Funded escrow to the on-chain seller's USDC token account", () => {
    const e = escrowFixture({ arbitrator: arb, state: 'Funded' });
    const pda = deriveEscrowPda(programId, e.escrowId, e.tradeId);
    const ix = buildAutoCancelInstruction({
      arbitrator: arb,
      coder,
      escrow: e,
      escrowPda: pda,
      programId,
      state: 'Funded',
      usdcMint,
    });
    const sellerAta = deriveAssociatedTokenAddress(e.seller, usdcMint);
    const cancel = ix.keys;
    expect(cancel[1]?.pubkey.equals(e.seller)).to.equal(true);
    expect(cancel[3]?.pubkey.equals(deriveEscrowTokenPda(programId, pda))).to.equal(true);
    expect(cancel[4]?.pubkey.equals(sellerAta)).to.equal(true);
  });

  it('decodes a padded on-chain escrow account', async () => {
    const e = escrowFixture({ state: 'Funded', fiatDeadline: 123, fiatPaid: true });
    const decoded = decodeEscrowAccount(coder, await encodeEscrow(e));
    expect(decoded).to.deep.include({
      escrowId: 7000n,
      tradeId: 7n,
      state: 'Funded',
      fiatDeadline: 123,
      fiatPaid: true,
    });
    expect(decoded.seller.equals(e.seller)).to.equal(true);
  });
});

/**
 * Stub cluster: holds escrow accounts by address, and on a sent auto-cancel
 * closes the escrow account the way the program does.
 */
class StubConnection {
  accounts = new Map<string, AccountInfo<Buffer>>();
  sent: Transaction[] = [];
  landed = new Set<string>();
  statusRpcDown = false;

  async getSignatureStatuses(sigs: string[]) {
    if (this.statusRpcDown) {
      throw new Error('status RPC unavailable');
    }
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

  clusterTime: number | null = CLUSTER_NOW_SEC;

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

describe('Solana auto-cancel: monitor run against the DB', () => {
  const arbitrator = Keypair.generate();
  const nowSec = NOW_MS / 1000;
  let networkId: number;
  const createdEscrowIds: number[] = [];
  const tradeIds: number[] = [];

  before(async () => {
    const { rows } = await pool.query("SELECT id FROM networks WHERE name = 'solana-devnet'");
    networkId = rows[0].id;
  });

  after(async () => {
    if (createdEscrowIds.length > 0) {
      await pool.query('DELETE FROM contract_auto_cancellations WHERE network_id = $1', [
        networkId,
      ]);
      await pool.query('DELETE FROM escrows WHERE id = ANY($1)', [createdEscrowIds]);
    }
    if (tradeIds.length > 0) {
      await pool.query('DELETE FROM trades WHERE id = ANY($1)', [tradeIds]);
    }
  });

  async function seedEscrow(
    conn: StubConnection,
    onchain: Partial<OnchainEscrow>,
    dbState = 'CREATED',
    tradeOpen = false,
  ): Promise<{ dbId: number; escrow: OnchainEscrow; pda: PublicKey; tradeId: number }> {
    const seller = await createTestAccount(pool);
    const buyer = await createTestAccount(pool);
    const offer = await createTestOffer(pool, {
      creator_account_id: seller.id,
      network_id: networkId,
    });
    const trade = await createTestTrade(pool, {
      leg1_offer_id: offer.id,
      network_id: networkId,
      leg1_seller_account_id: seller.id,
      leg1_buyer_account_id: buyer.id,
      // By default the deadline job has already flipped the trade; funds are
      // still locked on-chain.
      overall_status: tradeOpen ? 'IN_PROGRESS' : 'CANCELLED',
      leg1_state: tradeOpen ? 'FIAT_PAID' : 'CANCELLED',
    });
    tradeIds.push(trade.id);
    await pool.query('UPDATE trades SET leg1_escrow_onchain_id = $1 WHERE id = $2', [
      String(trade.id * 1000),
      trade.id,
    ]);

    const escrow = escrowFixture({
      escrowId: BigInt(trade.id * 1000),
      tradeId: BigInt(trade.id),
      seller: Keypair.generate().publicKey,
      arbitrator: arbitrator.publicKey,
      ...onchain,
    });
    const pda = deriveEscrowPda(programId, escrow.escrowId, escrow.tradeId);
    const { rows } = await pool.query(
      `INSERT INTO escrows (trade_id, network_id, escrow_address, onchain_escrow_id, seller_address,
         buyer_address, arbitrator_address, amount, state, sequential, network_family, program_id,
         escrow_pda, escrow_onchain_id, trade_onchain_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 10, $8, false, 'solana', $9, $3, $4, $10) RETURNING id`,
      [
        trade.id,
        networkId,
        pda.toBase58(),
        escrow.escrowId.toString(),
        escrow.seller.toBase58(),
        Keypair.generate().publicKey.toBase58(),
        arbitrator.publicKey.toBase58(),
        dbState,
        programId.toBase58(),
        escrow.tradeId.toString(),
      ],
    );
    createdEscrowIds.push(rows[0].id);
    conn.accounts.set(pda.toBase58(), {
      data: await encodeEscrow(escrow),
      executable: false,
      lamports: 1,
      owner: programId,
    });
    return { dbId: rows[0].id, escrow, pda, tradeId: trade.id };
  }

  function run(conn: StubConnection) {
    return runSolanaAutoCancel({
      networkId,
      connection: conn as unknown as Connection,
      arbitrator,
      programId,
      usdcMint,
      delayHours: 1,
      batchSize: 50,
      now: () => NOW_MS,
    });
  }

  it('cancels an expired escrow once, records it, and sends nothing on the second run', async () => {
    const conn = new StubConnection();
    const expired = await seedEscrow(conn, {
      state: 'Funded',
      depositDeadline: nowSec - 3 * HOUR,
      fiatDeadline: nowSec - 2 * HOUR,
    });
    const fresh = await seedEscrow(conn, { depositDeadline: nowSec - HOUR / 2 });
    const paid = await seedEscrow(
      conn,
      { state: 'Funded', fiatDeadline: nowSec - 2 * HOUR, fiatPaid: true },
      'FUNDED',
    );

    const first = await run(conn);
    expect(first).to.include({ cancelled: 1, failed: 0 });
    expect(conn.sent).to.have.length(1);
    const sentTx = conn.sent[0];
    expect(sentTx?.signatures[0]?.publicKey.equals(arbitrator.publicKey)).to.equal(true);
    expect(sentTx?.verifySignatures()).to.equal(true);
    const cancelIx = sentTx?.instructions.at(-1);
    expect(cancelIx?.keys[2]?.pubkey.equals(expired.pda)).to.equal(true);

    const { rows: attempts } = await pool.query(
      `SELECT status, transaction_hash, network_id FROM contract_auto_cancellations
        WHERE escrow_id = $1 ORDER BY id`,
      [expired.escrow.escrowId.toString()],
    );
    expect(attempts.map((r) => r.status)).to.deep.equal(['PENDING', 'SUCCESS']);
    expect(attempts[0].transaction_hash).to.equal(attempts[1].transaction_hash);
    expect(attempts[1].network_id).to.equal(networkId);

    // recordSuccess names itself in the status history (PAN-526).
    const { rows: history } = await pool.query(
      `SELECT actor, source FROM escrow_status_history
        WHERE escrow_id = $1 AND new_state = 'AUTO_CANCELLED'`,
      [expired.dbId],
    );
    expect(history).to.deep.equal([{ actor: null, source: 'solana_auto_cancel' }]);

    const { rows: esc } = await pool.query(
      'SELECT id, state, current_balance FROM escrows WHERE id = ANY($1) ORDER BY id',
      [[expired.dbId, fresh.dbId, paid.dbId]],
    );
    expect(esc.map((r) => r.state)).to.deep.equal(['AUTO_CANCELLED', 'CREATED', 'FUNDED']);
    expect(Number(esc[0].current_balance)).to.equal(0);

    const second = await run(conn);
    expect(second).to.include({ cancelled: 0, failed: 0 });
    expect(conn.sent).to.have.length(1);
  });

  it('sends nothing when the on-chain account is already closed', async () => {
    const conn = new StubConnection();
    const { pda } = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    conn.accounts.delete(pda.toBase58());
    await run(conn);
    expect(conn.sent).to.have.length(0);
  });

  it('refuses to cancel when the on-chain seller differs from the DB seller', async () => {
    const conn = new StubConnection();
    const { dbId } = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    await pool.query('UPDATE escrows SET seller_address = $1 WHERE id = $2', [
      Keypair.generate().publicKey.toBase58(),
      dbId,
    ]);
    await run(conn);
    expect(conn.sent).to.have.length(0);
  });

  it('records a FAILED attempt and leaves the escrow open when the send is rejected', async () => {
    const conn = new StubConnection();
    const { dbId, escrow } = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    conn.sendRawTransaction = async () => {
      throw new Error('preflight rejected');
    };
    const summary = await run(conn);
    expect(summary).to.include({ cancelled: 0, failed: 1 });
    const { rows } = await pool.query(
      'SELECT status, error_message FROM contract_auto_cancellations WHERE escrow_id = $1 ORDER BY id',
      [escrow.escrowId.toString()],
    );
    expect(rows.map((r) => r.status)).to.deep.equal(['PENDING', 'FAILED']);
    expect(rows[1].error_message).to.contain('preflight rejected');
    const { rows: esc } = await pool.query('SELECT state FROM escrows WHERE id = $1', [dbId]);
    expect(esc[0].state).to.equal('CREATED');

    // Hourly backoff: the next tick does not retry it.
    const again = await run(conn);
    expect(again).to.include({ cancelled: 0, failed: 0 });
  });

  it('records SUCCESS when confirmation errors but the transaction landed', async () => {
    const conn = new StubConnection();
    const { dbId, escrow } = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    conn.confirmTransaction = async () => {
      throw new Error('block height exceeded');
    };
    const summary = await run(conn);
    expect(summary).to.include({ cancelled: 1, failed: 0 });
    const { rows } = await pool.query(
      'SELECT status FROM contract_auto_cancellations WHERE escrow_id = $1 ORDER BY id',
      [escrow.escrowId.toString()],
    );
    expect(rows.map((r) => r.status)).to.deep.equal(['PENDING', 'SUCCESS']);
    const { rows: esc } = await pool.query('SELECT state FROM escrows WHERE id = $1', [dbId]);
    expect(esc[0].state).to.equal('AUTO_CANCELLED');
  });

  it('reconciles a landed cancel that a previous run could not confirm', async () => {
    const conn = new StubConnection();
    const { dbId, escrow } = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    conn.confirmTransaction = async () => {
      throw new Error('block height exceeded');
    };
    conn.statusRpcDown = true;
    const first = await run(conn);
    expect(first).to.include({ cancelled: 0, failed: 1 });

    conn.statusRpcDown = false;
    const second = await run(conn);
    expect(second).to.include({ cancelled: 0, reconciled: 1 });
    expect(conn.sent).to.have.length(1);
    const { rows } = await pool.query(
      'SELECT status FROM contract_auto_cancellations WHERE escrow_id = $1 ORDER BY id',
      [escrow.escrowId.toString()],
    );
    expect(rows.map((r) => r.status)).to.deep.equal(['PENDING', 'FAILED', 'SUCCESS']);
    const { rows: esc } = await pool.query('SELECT state FROM escrows WHERE id = $1', [dbId]);
    expect(esc[0].state).to.equal('AUTO_CANCELLED');
  });

  it('skips a row with an out-of-range on-chain id without aborting the run', async () => {
    const conn = new StubConnection();
    const bad = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    await pool.query(
      `UPDATE escrows SET escrow_onchain_id = '18446744073709551616', escrow_pda = NULL
        WHERE id = $1`,
      [bad.dbId],
    );
    const good = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    const summary = await run(conn);
    expect(summary).to.include({ cancelled: 1 });
    expect(conn.sent).to.have.length(1);
    expect(conn.sent[0]?.instructions[0]?.keys[2]?.pubkey.equals(good.pda)).to.equal(true);
  });

  it('sends nothing while finalized cluster time lags behind the deadline', async () => {
    const conn = new StubConnection();
    const { escrow } = await seedEscrow(conn, {
      state: 'Funded',
      fiatDeadline: nowSec - 5 * HOUR,
    });
    conn.clusterTime = escrow.fiatDeadline;
    await run(conn);
    expect(conn.sent).to.have.length(0);
    conn.clusterTime = null;
    const summary = await run(conn);
    expect(summary.batchErrors).to.be.greaterThan(0);
    expect(conn.sent).to.have.length(0);
  });

  it('cancels the still-open trade leg in the same transaction', async () => {
    const conn = new StubConnection();
    const { tradeId } = await seedEscrow(
      conn,
      { state: 'Funded', fiatDeadline: nowSec - 2 * HOUR },
      'FUNDED',
      true,
    );
    await run(conn);
    const { rows } = await pool.query(
      'SELECT overall_status, leg1_state, cancelled FROM trades WHERE id = $1',
      [tradeId],
    );
    expect(rows[0]).to.deep.equal({
      overall_status: 'CANCELLED',
      leg1_state: 'CANCELLED',
      cancelled: true,
    });
    const { rows: audit } = await pool.query(
      'SELECT actor, deadline_field FROM trade_cancellations WHERE trade_id = $1',
      [tradeId],
    );
    expect(audit).to.deep.equal([{ actor: 'system', deadline_field: 'onchain_auto_cancel' }]);
  });

  it('cancels leg 1 of an open trade whose escrow link the listener never set', async () => {
    const conn = new StubConnection();
    const { tradeId } = await seedEscrow(
      conn,
      { state: 'Funded', fiatDeadline: nowSec - 2 * HOUR },
      'FUNDED',
      true,
    );
    await pool.query('UPDATE trades SET leg1_escrow_onchain_id = NULL WHERE id = $1', [tradeId]);
    await run(conn);
    const { rows } = await pool.query(
      'SELECT overall_status, leg1_state FROM trades WHERE id = $1',
      [tradeId],
    );
    expect(rows[0]).to.deep.equal({ overall_status: 'CANCELLED', leg1_state: 'CANCELLED' });
  });

  it('leaves an unlinked trade open while another of its escrows is still open', async () => {
    const conn = new StubConnection();
    const { tradeId } = await seedEscrow(
      conn,
      { state: 'Funded', fiatDeadline: nowSec - 2 * HOUR },
      'FUNDED',
      true,
    );
    await pool.query('UPDATE trades SET leg1_escrow_onchain_id = NULL WHERE id = $1', [tradeId]);
    const { rows: sibling } = await pool.query(
      `INSERT INTO escrows (trade_id, network_id, escrow_address, seller_address, buyer_address,
         arbitrator_address, amount, state, sequential, network_family)
       SELECT trade_id, network_id, escrow_address, seller_address, buyer_address,
              arbitrator_address, amount, 'FUNDED', false, 'solana'
         FROM escrows WHERE trade_id = $1 RETURNING id`,
      [tradeId],
    );
    createdEscrowIds.push(sibling[0].id);
    await run(conn);
    const { rows } = await pool.query('SELECT overall_status FROM trades WHERE id = $1', [tradeId]);
    expect(rows[0].overall_status).to.equal('IN_PROGRESS');
  });

  it('reconciles a landed signature that is not the newest attempt', async () => {
    const conn = new StubConnection();
    const { dbId, escrow, pda } = await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    conn.accounts.delete(pda.toBase58());
    const landedSig = 'L'.repeat(87);
    conn.landed.add(landedSig);
    for (const [status, sig] of [
      ['PENDING', landedSig],
      ['PENDING', 'F'.repeat(87)],
      ['FAILED', 'F'.repeat(87)],
    ]) {
      await pool.query(
        `INSERT INTO contract_auto_cancellations (escrow_id, network_id, transaction_hash, status)
         VALUES ($1, $2, $3, $4)`,
        [escrow.escrowId.toString(), networkId, sig, status],
      );
    }
    const summary = await run(conn);
    expect(summary.reconciled).to.equal(1);
    const { rows } = await pool.query(
      `SELECT transaction_hash FROM contract_auto_cancellations
        WHERE escrow_id = $1 AND status = 'SUCCESS'`,
      [escrow.escrowId.toString()],
    );
    expect(rows.map((r) => r.transaction_hash)).to.deep.equal([landedSig]);
    const { rows: esc } = await pool.query('SELECT state FROM escrows WHERE id = $1', [dbId]);
    expect(esc[0].state).to.equal('AUTO_CANCELLED');
  });

  it('skips the run while another holds the network lock', async () => {
    const conn = new StubConnection();
    await seedEscrow(conn, { depositDeadline: nowSec - 5 * HOUR });
    const holder = await pool.connect();
    try {
      expect(
        await tryAcquireSessionLock(holder, AdvisoryLockNamespace.SolanaAutoCancel, networkId),
      ).to.equal(true);
      const summary = await run(conn);
      expect(summary.skippedLocked).to.equal(true);
      expect(conn.sent).to.have.length(0);
    } finally {
      // Destroying the session frees its lock; no unlock call needed.
      holder.release(true);
    }
  });
});
