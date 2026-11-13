// Must stay the first import: refuses to run against a non-test database
// before src/db or any service is loaded.
import './lib/requireTestDb';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BN, BorshCoder, type Idl } from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import idlJson from '../src/contracts/solana/idl.json';
import pool from '../src/db';
import {
  deriveAssociatedTokenAddress,
  deriveEscrowPda,
  deriveEscrowTokenPda,
  runSolanaAutoCancel,
  TOKEN_PROGRAM_ID,
} from '../src/services/solanaAutoCancel';
import {
  createTestAccount,
  createTestOffer,
  createTestTrade,
} from '../src/tests/utils/solanaTestUtils';

/**
 * End-to-end check of escrow auto-cancel and refund (PAN-41).
 *
 * Starts a throwaway solana-test-validator on 127.0.0.1 running the real
 * escrow program, preloaded with escrow accounts whose deadlines are already
 * past, seeds matching rows in the test database, and runs the monitor's
 * Solana auto-cancel (runSolanaAutoCancel, what EscrowMonitoringService calls
 * on each tick) against that validator. It then checks, on-chain and in the
 * DB, that expired escrows were cancelled and refunded, the cancellation was
 * recorded, a not-yet-eligible escrow was left alone, and a second run sends
 * nothing.
 *
 * Nothing leaves this machine: the only cluster is the local validator this
 * script spawns, and the arbitrator is a keypair generated per run.
 *
 * Prerequisites: solana-test-validator on PATH, and the compiled program
 * (yapbay-solana `anchor build` output). Override its path with
 * YAPBAY_SOLANA_PROGRAM_SO.
 */

const DEFAULT_PROGRAM_SO = path.resolve(
  __dirname,
  '../../yapbay-solana/target/deploy/localsolana_contracts.so',
);
const PROGRAM_ID = new PublicKey((idlJson as { address: string }).address);
const coder = new BorshCoder(idlJson as Idl);

const HOUR = 3600;
const DELAY_HOURS = 1;
const ESCROW_AMOUNT = 10_000_000n; // 10 USDC, 6 decimals
const ESCROW_FEE = 100_000n; // 1%
const TOKEN_ACCOUNT_SIZE = 165;
const MINT_SIZE = 82;

/** Lamports that make an account of this size rent-exempt (default rent). */
function rentExempt(size: number): number {
  return (128 + size) * 3480 * 2;
}

function u64le(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

/** SPL Token mint, initialized, no freeze authority. */
function encodeMint(authority: PublicKey): Buffer {
  const b = Buffer.alloc(MINT_SIZE);
  b.writeUInt32LE(1, 0);
  authority.toBuffer().copy(b, 4);
  // supply (36..44) left 0; nothing reads it here.
  b.writeUInt8(6, 44); // decimals
  b.writeUInt8(1, 45); // is_initialized
  return b;
}

/** SPL Token account, initialized, no delegate or close authority. */
function encodeTokenAccount(mint: PublicKey, owner: PublicKey, amount: bigint): Buffer {
  const b = Buffer.alloc(TOKEN_ACCOUNT_SIZE);
  mint.toBuffer().copy(b, 0);
  owner.toBuffer().copy(b, 32);
  u64le(amount).copy(b, 64);
  b.writeUInt8(1, 108); // state = Initialized
  return b;
}

function readTokenAmount(data: Buffer): bigint {
  return data.readBigUInt64LE(64);
}

interface EscrowSpec {
  depositDeadline: number;
  expectCancel: boolean;
  fiatDeadline: number;
  label: string;
  state: 'Created' | 'Funded';
}

interface SeededEscrow extends EscrowSpec {
  escrowDbId: number;
  escrowId: bigint;
  pda: PublicKey;
  seller: Keypair;
  sellerAta: PublicKey;
  tradeDbId: number;
  vault: PublicKey;
}

async function encodeEscrow(e: SeededEscrow, arbitrator: PublicKey): Promise<Buffer> {
  const funded = e.state === 'Funded';
  const buf = await coder.accounts.encode('Escrow', {
    escrow_id: new BN(e.escrowId.toString()),
    trade_id: new BN(e.tradeDbId),
    seller: e.seller.publicKey,
    buyer: Keypair.generate().publicKey,
    arbitrator,
    amount: new BN(ESCROW_AMOUNT.toString()),
    fee: new BN(ESCROW_FEE.toString()),
    deposit_deadline: new BN(e.depositDeadline),
    fiat_deadline: new BN(e.fiatDeadline),
    state: { [e.state]: {} },
    sequential: false,
    sequential_escrow_address: null,
    fiat_paid: false,
    counter: new BN(funded ? 1 : 0),
    dispute_initiator: null,
    dispute_initiated_time: null,
    dispute_evidence_hash_buyer: null,
    dispute_evidence_hash_seller: null,
    dispute_resolution_hash: null,
    tracked_balance: new BN(funded ? (ESCROW_AMOUNT + ESCROW_FEE).toString() : 0),
  });
  // The program allocates 8 + size_of::<Escrow>(), which is larger than the
  // borsh encoding with every Option unset.
  return Buffer.concat([buf, Buffer.alloc(128)]);
}

function writeAccountFile(
  dir: string,
  pubkey: PublicKey,
  owner: PublicKey,
  data: Buffer,
  lamports = rentExempt(data.length),
): string {
  const file = path.join(dir, `${pubkey.toBase58()}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      pubkey: pubkey.toBase58(),
      account: {
        lamports,
        data: [data.toString('base64'), 'base64'],
        owner: owner.toBase58(),
        executable: false,
        rentEpoch: 0,
        space: data.length,
      },
    }),
  );
  return file;
}

/** Absolute path of an executable on PATH, or null. */
function which(cmd: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return null;
}

interface Validator {
  child: ChildProcess;
  /** Last output of the validator, for error messages. */
  output: () => string;
  rpcUrl: string;
  /** systemd user unit running the validator, when wrapped. */
  unit: string | null;
}

/**
 * Agave 3 unpacks the genesis archive through io_uring and fails with ENOMEM
 * under the common 8 MB RLIMIT_MEMLOCK, which only root can raise. On Linux
 * with systemd, run the validator as a transient user unit whose seccomp
 * filter answers io_uring_setup with ENOSYS; Agave then falls back to plain
 * I/O. RuntimeMaxSec stops it even if this script dies without cleaning up.
 */
function startValidator(
  programSo: string,
  ledgerDir: string,
  accountFiles: { pubkey: PublicKey; file: string }[],
): Validator {
  const binary = which('solana-test-validator');
  if (!binary) {
    throw new Error('solana-test-validator is not on PATH; install the Solana CLI');
  }
  const base = 42_000 + Math.floor(Math.random() * 400) * 50;
  const args = [
    '--ledger',
    ledgerDir,
    '--reset',
    '--quiet',
    '--bind-address',
    '127.0.0.1',
    '--rpc-port',
    String(base),
    // base + 1 is the validator's websocket port, where web3.js looks for it.
    '--faucet-port',
    String(base + 2),
    '--gossip-port',
    String(base + 3),
    '--dynamic-port-range',
    `${base + 4}-${base + 49}`,
    '--bpf-program',
    PROGRAM_ID.toBase58(),
    programSo,
  ];
  for (const a of accountFiles) {
    args.push('--account', a.pubkey.toBase58(), a.file);
  }
  const systemdRun = process.platform === 'linux' ? which('systemd-run') : null;
  const unit = systemdRun ? `yapbay-escrow-monitor-test-${process.pid}-${base}` : null;
  const child = systemdRun
    ? spawn(
        systemdRun,
        [
          '--user',
          '--wait',
          '--collect',
          '--quiet',
          '--pipe',
          `--unit=${unit}`,
          '-p',
          'SystemCallFilter=~io_uring_setup',
          '-p',
          'SystemCallErrorNumber=ENOSYS',
          '-p',
          'LimitNOFILE=1000000',
          '-p',
          'RuntimeMaxSec=600',
          binary,
          ...args,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
    : spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const keep = (d: Buffer) => {
    out = (out + d.toString()).slice(-4000);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  return { child, output: () => out, rpcUrl: `http://127.0.0.1:${base}`, unit };
}

async function stopValidator(v: Validator): Promise<void> {
  const { child } = v;
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  if (v.unit) {
    spawnSync('systemctl', ['--user', 'stop', v.unit], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
  const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000));
  if ((await Promise.race([exited, timeout])) === 'timeout') {
    if (v.unit) {
      spawnSync('systemctl', ['--user', 'kill', '--signal=SIGKILL', v.unit], { stdio: 'ignore' });
    }
    child.kill('SIGKILL');
    await exited;
  }
}

/** Wait until the validator has a finalized slot with a readable block time. */
async function waitForFinalizedTime(connection: Connection, v: Validator): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (v.child.exitCode !== null) {
      throw new Error(`solana-test-validator exited with ${v.child.exitCode}: ${v.output()}`);
    }
    try {
      const slot = await connection.getSlot('finalized');
      if (slot > 0 && (await connection.getBlockTime(slot)) !== null) {
        return;
      }
    } catch {
      // RPC not up yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`solana-test-validator had no finalized block time after 120s: ${v.output()}`);
}

async function main(): Promise<void> {
  const programSo = path.resolve(process.env.YAPBAY_SOLANA_PROGRAM_SO || DEFAULT_PROGRAM_SO);
  if (!fs.existsSync(programSo)) {
    throw new Error(
      `Escrow program not found at ${programSo}. Build it with \`anchor build\` in yapbay-solana, or set YAPBAY_SOLANA_PROGRAM_SO.`,
    );
  }

  const { rows: net } = await pool.query("SELECT id FROM networks WHERE name = 'solana-devnet'");
  assert.ok(net[0], 'test DB has no solana-devnet network row; load schema.sql first');
  const networkId: number = net[0].id;

  const now = Math.floor(Date.now() / 1000);
  const specs: EscrowSpec[] = [
    {
      label: 'funded, fiat deadline 2h past',
      state: 'Funded',
      depositDeadline: now - 3 * HOUR,
      fiatDeadline: now - 2 * HOUR,
      expectCancel: true,
    },
    {
      label: 'created, deposit deadline 2h past',
      state: 'Created',
      depositDeadline: now - 2 * HOUR,
      fiatDeadline: 0,
      expectCancel: true,
    },
    {
      // Past the on-chain deadline but inside AUTO_CANCEL_DELAY_HOURS.
      label: 'funded, fiat deadline 10m past (inside delay)',
      state: 'Funded',
      depositDeadline: now - HOUR,
      fiatDeadline: now - 600,
      expectCancel: false,
    },
  ];

  const arbitrator = Keypair.generate();
  const usdcMint = Keypair.generate().publicKey;

  const seeded: SeededEscrow[] = [];
  // Every row this run inserts, recorded as soon as it exists, for cleanup.
  const created = {
    accounts: [] as number[],
    escrows: [] as number[],
    onchainIds: [] as string[],
    offers: [] as number[],
    trades: [] as number[],
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-escrow-monitor-'));
  let validator: Validator | undefined;

  try {
    // 1. Seed the test DB.
    for (const spec of specs) {
      const seller = Keypair.generate();
      const sellerRow = await createTestAccount(pool, {
        wallet_address: seller.publicKey.toBase58(),
      });
      const buyerRow = await createTestAccount(pool);
      created.accounts.push(sellerRow.id, buyerRow.id);
      const offer = await createTestOffer(pool, {
        creator_account_id: sellerRow.id,
        network_id: networkId,
      });
      created.offers.push(offer.id);
      const trade = await createTestTrade(pool, {
        leg1_offer_id: offer.id,
        network_id: networkId,
        leg1_seller_account_id: sellerRow.id,
        leg1_buyer_account_id: buyerRow.id,
        overall_status: 'IN_PROGRESS',
        leg1_state: spec.state === 'Funded' ? 'FUNDED' : 'CREATED',
      });
      created.trades.push(trade.id);
      // The frontend's scheme (generateEscrowId): trade id * 1000 + sequence.
      // Trade ids are serial, so no earlier run's attempt rows can match.
      const escrowId = BigInt(trade.id) * 1000n;
      created.onchainIds.push(escrowId.toString());
      await pool.query('UPDATE trades SET leg1_escrow_onchain_id = $1 WHERE id = $2', [
        escrowId.toString(),
        trade.id,
      ]);
      const pda = deriveEscrowPda(PROGRAM_ID, escrowId, BigInt(trade.id));
      const { rows } = await pool.query(
        `INSERT INTO escrows (trade_id, network_id, escrow_address, onchain_escrow_id, seller_address,
           buyer_address, arbitrator_address, amount, state, sequential, network_family, program_id,
           escrow_pda, escrow_onchain_id, trade_onchain_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 10, $8, false, 'solana', $9, $3, $4, $10) RETURNING id`,
        [
          trade.id,
          networkId,
          pda.toBase58(),
          escrowId.toString(),
          seller.publicKey.toBase58(),
          Keypair.generate().publicKey.toBase58(),
          arbitrator.publicKey.toBase58(),
          spec.state === 'Funded' ? 'FUNDED' : 'CREATED',
          PROGRAM_ID.toBase58(),
          String(trade.id),
        ],
      );
      created.escrows.push(rows[0].id);
      seeded.push({
        ...spec,
        seller,
        escrowId,
        tradeDbId: trade.id,
        escrowDbId: rows[0].id,
        pda,
        vault: deriveEscrowTokenPda(PROGRAM_ID, pda),
        sellerAta: deriveAssociatedTokenAddress(seller.publicKey, usdcMint),
      });
    }

    // 2. Preload the matching on-chain state.
    const accountFiles: { pubkey: PublicKey; file: string }[] = [];
    const add = (pubkey: PublicKey, owner: PublicKey, data: Buffer, lamports?: number) =>
      accountFiles.push({ pubkey, file: writeAccountFile(tmp, pubkey, owner, data, lamports) });

    add(
      arbitrator.publicKey,
      new PublicKey('11111111111111111111111111111111'),
      Buffer.alloc(0),
      10e9,
    );
    add(usdcMint, TOKEN_PROGRAM_ID, encodeMint(arbitrator.publicKey));
    for (const e of seeded) {
      add(e.pda, PROGRAM_ID, await encodeEscrow(e, arbitrator.publicKey));
      if (e.state === 'Funded') {
        // The vault is its own token authority (token::authority = escrow_token_account).
        add(
          e.vault,
          TOKEN_PROGRAM_ID,
          encodeTokenAccount(usdcMint, e.vault, ESCROW_AMOUNT + ESCROW_FEE),
        );
        add(e.sellerAta, TOKEN_PROGRAM_ID, encodeTokenAccount(usdcMint, e.seller.publicKey, 0n));
      }
    }

    // 3. Start the local validator.
    console.log(`Starting solana-test-validator with ${programSo}`);
    validator = startValidator(programSo, path.join(tmp, 'ledger'), accountFiles);
    const connection = new Connection(validator.rpcUrl, 'confirmed');
    await waitForFinalizedTime(connection, validator);
    console.log(`Validator ready at ${validator.rpcUrl}`);

    const run = () =>
      runSolanaAutoCancel({
        networkId,
        connection,
        arbitrator,
        programId: PROGRAM_ID,
        usdcMint,
        delayHours: DELAY_HOURS,
        batchSize: 50,
      });

    // 4. First monitor run: cancels and refunds the two expired escrows.
    const first = await run();
    console.log('First run:', JSON.stringify(first));
    assert.equal(
      first.skippedLocked,
      false,
      'another auto-cancel run holds the network lock; rerun',
    );
    assert.equal(first.cancelled, 2, 'first run should cancel exactly the two expired escrows');
    assert.equal(first.failed, 0);
    assert.equal(first.batchErrors, 0);

    for (const e of seeded) {
      const [escrowAcct, vaultAcct, ataAcct, sellerAcct] = await connection.getMultipleAccountsInfo(
        [e.pda, e.vault, e.sellerAta, e.seller.publicKey],
      );
      const { rows: attempts } = await pool.query(
        `SELECT status, transaction_hash FROM contract_auto_cancellations
          WHERE network_id = $1 AND escrow_id = $2 ORDER BY id`,
        [networkId, e.escrowId.toString()],
      );
      const { rows: esc } = await pool.query(
        'SELECT state, current_balance FROM escrows WHERE id = $1',
        [e.escrowDbId],
      );
      const { rows: trade } = await pool.query(
        'SELECT overall_status, leg1_state FROM trades WHERE id = $1',
        [e.tradeDbId],
      );
      const { rows: tc } = await pool.query(
        "SELECT 1 FROM trade_cancellations WHERE trade_id = $1 AND deadline_field = 'onchain_auto_cancel'",
        [e.tradeDbId],
      );

      if (e.expectCancel) {
        assert.equal(escrowAcct, null, `${e.label}: escrow account should be closed`);
        if (e.state === 'Funded') {
          assert.equal(vaultAcct, null, `${e.label}: vault should be closed`);
          assert.ok(ataAcct, `${e.label}: seller token account missing`);
          assert.equal(
            readTokenAmount(ataAcct.data),
            ESCROW_AMOUNT + ESCROW_FEE,
            `${e.label}: seller should get amount + fee back`,
          );
        }
        assert.ok(
          sellerAcct && sellerAcct.lamports > 0,
          `${e.label}: seller should get the rent back`,
        );

        assert.deepEqual(
          attempts.map((r) => r.status),
          ['PENDING', 'SUCCESS'],
          `${e.label}: attempt rows`,
        );
        const signature: string = attempts[1].transaction_hash;
        assert.equal(attempts[0].transaction_hash, signature);
        const { value } = await connection.getSignatureStatuses([signature], {
          searchTransactionHistory: true,
        });
        assert.ok(
          value[0] && value[0].err === null,
          `${e.label}: ${signature} did not land cleanly`,
        );

        assert.equal(esc[0].state, 'AUTO_CANCELLED', `${e.label}: escrow row state`);
        assert.equal(Number(esc[0].current_balance), 0, `${e.label}: escrow row balance`);
        assert.deepEqual(
          trade[0],
          { overall_status: 'CANCELLED', leg1_state: 'CANCELLED' },
          `${e.label}: trade row`,
        );
        assert.equal(tc.length, 1, `${e.label}: trade_cancellations row`);
        console.log(
          `  ✅ ${e.label}: cancelled and refunded on-chain, recorded in DB (${signature})`,
        );
      } else {
        assert.ok(escrowAcct, `${e.label}: escrow account should still be open`);
        assert.ok(vaultAcct, `${e.label}: vault should still be open`);
        assert.equal(readTokenAmount(vaultAcct.data), ESCROW_AMOUNT + ESCROW_FEE);
        assert.equal(attempts.length, 0, `${e.label}: no attempt should be recorded`);
        assert.equal(esc[0].state, 'FUNDED', `${e.label}: escrow row state`);
        assert.equal(trade[0].overall_status, 'IN_PROGRESS', `${e.label}: trade row`);
        assert.equal(tc.length, 0, `${e.label}: no trade_cancellations row`);
        console.log(`  ✅ ${e.label}: left alone`);
      }
    }

    // 5. Second run: nothing left to cancel, nothing sent, nothing recorded.
    const second = await run();
    console.log('Second run:', JSON.stringify(second));
    assert.equal(second.cancelled, 0, 'second run should cancel nothing');
    assert.equal(second.failed, 0);
    const { rows: count } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM contract_auto_cancellations WHERE network_id = $1 AND escrow_id = ANY($2)',
      [networkId, seeded.map((e) => e.escrowId.toString())],
    );
    assert.equal(count[0].n, 4, 'second run should record no new attempts');
    console.log('  ✅ second run sent and recorded nothing');

    console.log('\n🎉 Escrow auto-cancel end-to-end test passed');
  } finally {
    if (validator) {
      await stopValidator(validator);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    // A cleanup error is logged, never thrown, so it cannot mask the test's own error.
    try {
      await pool.query(
        'DELETE FROM contract_auto_cancellations WHERE network_id = $1 AND escrow_id = ANY($2)',
        [networkId, created.onchainIds],
      );
      await pool.query('DELETE FROM escrows WHERE id = ANY($1)', [created.escrows]);
      // trade_cancellations rows go with their trade (ON DELETE CASCADE).
      await pool.query('DELETE FROM trades WHERE id = ANY($1)', [created.trades]);
      await pool.query('DELETE FROM offers WHERE id = ANY($1)', [created.offers]);
      await pool.query('DELETE FROM accounts WHERE id = ANY($1)', [created.accounts]);
    } catch (error) {
      console.error('Cleanup of seeded test rows failed:', error);
    }
    await pool.end();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error('❌ Escrow auto-cancel end-to-end test failed:', error);
    process.exit(1);
  },
);
