// Must stay the first import: refuses to run against a non-test database
// before src/db or any service is loaded.
import './lib/requireTestDb';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { utils as anchorUtils, BN, BorshCoder, type Idl } from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import idlJson from '../src/contracts/solana/idl.json';
import pool from '../src/db';
import {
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
 * Starts a throwaway solana-test-validator (RPC on 127.0.0.1) running the
 * real escrow program, preloaded with escrow accounts whose deadlines are
 * already past, seeds matching rows in the test database, and runs the
 * monitor's Solana auto-cancel against that validator: runSolanaAutoCancel,
 * which EscrowMonitoringService.monitorSolanaEscrows calls on each tick
 * (src/services/escrowMonitoringService.ts). It then checks, on-chain and in
 * the DB, that expired escrows were cancelled and refunded, the cancellation
 * was recorded, a not-yet-eligible escrow was left alone, and a second run
 * sends nothing.
 *
 * No transaction leaves this machine: the only cluster is the local validator
 * this script spawns, and the arbitrator is a keypair generated per run.
 *
 * Prerequisites: solana-test-validator on PATH, and the compiled program
 * (yapbay-solana `anchor build` output). The default path assumes the main
 * checkout sits next to yapbay-solana; from a worktree, set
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
    // An empty or relative entry would resolve against the cwd.
    if (!path.isAbsolute(dir)) {
      continue;
    }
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

/** True when nothing listens on 127.0.0.1:port. */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

/** A base port whose RPC, websocket, faucet and gossip ports are all free. */
async function pickBasePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const base = 42_000 + Math.floor(Math.random() * 400) * 50;
    let free = true;
    for (let p = base; p < base + 4 && free; p++) {
      free = await portFree(p);
    }
    if (free) {
      return base;
    }
  }
  throw new Error('no free port range for solana-test-validator after 20 tries');
}

interface Validator {
  child: ChildProcess;
  /** Spawn failure, if any (binary not executable, systemd-run refused). */
  error: () => Error | null;
  /** Last output of the validator, for error messages. */
  output: () => string;
  rpcUrl: string;
  /** systemd user unit running the validator, when wrapped. */
  unit: string | null;
}

/**
 * Agave 3 unpacks the genesis archive through io_uring. Observed with Agave
 * 3.0.13: under the common 8 MB RLIMIT_MEMLOCK, which only root can raise, it
 * fails with "Cannot allocate memory (os error 12)". On Linux with systemd,
 * run the validator as a transient user unit whose seccomp filter answers
 * io_uring_setup with ENOSYS; Agave then falls back to plain I/O.
 * RuntimeMaxSec stops it even if this script dies without cleaning up.
 */
async function startValidator(
  programSo: string,
  ledgerDir: string,
  accountFiles: { pubkey: PublicKey; file: string }[],
): Promise<Validator> {
  const binary = which('solana-test-validator');
  if (!binary) {
    throw new Error('solana-test-validator is not on PATH; install the Solana CLI');
  }
  const base = await pickBasePort();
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
  let spawnError: Error | null = null;
  child.on('error', (e) => {
    spawnError = e;
  });
  // --quiet keeps stdout nearly empty; the cause of a failed start is usually
  // at the end of the ledger's validator.log.
  const logTail = () => {
    try {
      return fs.readFileSync(path.join(ledgerDir, 'validator.log'), 'utf8').slice(-4000);
    } catch {
      return '';
    }
  };
  return {
    child,
    error: () => spawnError,
    output: () => `${out}\n--- validator.log tail ---\n${logTail()}`,
    rpcUrl: `http://127.0.0.1:${base}`,
    unit,
  };
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function stopValidator(v: Validator): Promise<void> {
  const { child, unit } = v;
  const systemctl = (args: string[]) =>
    spawnSync('systemctl', ['--user', ...args], { stdio: 'ignore', timeout: 15_000 }).status;
  if (unit) {
    // The child is only the systemd-run client and may already be gone (a
    // Ctrl-C reaches it too), so stop the unit itself and confirm it stopped.
    systemctl(['stop', unit]);
    if (systemctl(['is-active', '--quiet', unit]) === 0) {
      systemctl(['kill', '--signal=SIGKILL', unit]);
      if (systemctl(['is-active', '--quiet', unit]) === 0) {
        throw new Error(`validator unit ${unit} is still active`);
      }
    }
    return;
  }
  if (exited(child) || v.error()) {
    return;
  }
  const done = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000));
  if ((await Promise.race([done, timeout])) === 'timeout') {
    child.kill('SIGKILL');
    await done;
  }
}

/** Wait until the validator has a finalized slot with a readable block time. */
async function waitForFinalizedTime(connection: Connection, v: Validator): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const spawnError = v.error();
    if (spawnError) {
      throw new Error(`could not start solana-test-validator: ${spawnError.message}`);
    }
    if (exited(v.child)) {
      throw new Error(
        `solana-test-validator exited (${v.child.exitCode ?? v.child.signalCode}): ${v.output()}`,
      );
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

  // Each step is guarded and logged, never thrown, so one failure cannot skip
  // the rest or mask the test's own error. Runs once, from finally or a signal.
  let cleaning: Promise<void> | undefined;
  const cleanup = () => {
    cleaning ??= (async () => {
      const step = async (what: string, fn: () => unknown) => {
        try {
          await fn();
        } catch (error) {
          console.error(`Cleanup failed (${what}):`, error);
          // A run that passed but could not clean up still exits non-zero.
          process.exitCode = 1;
        }
      };
      let stopped = true;
      await step('stop validator', async () => {
        if (validator) {
          stopped = false;
          await stopValidator(validator);
          stopped = true;
        }
      });
      if (stopped) {
        await step('remove temp dir', () => fs.rmSync(tmp, { recursive: true, force: true }));
      } else {
        console.error(`Validator may still be running; left its ledger at ${tmp}`);
      }
      // The finalized-row triggers (migrations 0037/0038) forbid deleting an
      // AUTO_CANCELLED escrow or a CANCELLED trade, so those rows, and the
      // offers and accounts they reference, stay behind. Delete the rest.
      await step('delete attempt rows', () =>
        pool.query(
          'DELETE FROM contract_auto_cancellations WHERE network_id = $1 AND escrow_id = ANY($2)',
          [networkId, created.onchainIds],
        ),
      );
      await step('delete open escrows', () =>
        pool.query(
          `DELETE FROM escrows WHERE id = ANY($1)
             AND state NOT IN ('RELEASED', 'CANCELLED', 'AUTO_CANCELLED', 'RESOLVED')`,
          [created.escrows],
        ),
      );
      // trade_cancellations rows go with their trade (ON DELETE CASCADE).
      await step('delete open trades', () =>
        pool.query(
          `DELETE FROM trades t WHERE t.id = ANY($1) AND t.overall_status = 'IN_PROGRESS'
             AND NOT EXISTS (SELECT 1 FROM escrows e WHERE e.trade_id = t.id)`,
          [created.trades],
        ),
      );
      for (const [table, ids] of [
        ['offers', created.offers],
        ['accounts', created.accounts],
      ] as const) {
        for (const id of ids) {
          await step(`delete ${table} ${id}`, async () => {
            try {
              await pool.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
            } catch (error) {
              // Still referenced by a finalized trade that has to stay.
              if ((error as { code?: string }).code !== '23503') {
                throw error;
              }
            }
          });
        }
      }
      await step('close DB pool', () => pool.end());
    })();
    return cleaning;
  };
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.once(signal, () => {
      console.error(`${signal} received; cleaning up`);
      cleanup().finally(() => process.exit(code));
    });
  }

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
           escrow_pda, escrow_onchain_id, trade_onchain_id, current_balance)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 10, $8, false, 'solana', $9, $3, $4, $10, $11)
         RETURNING id`,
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
          // Non-zero for funded rows, so the post-cancel 0 proves the service wrote it.
          spec.state === 'Funded' ? 10 : 0,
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
        // Derived here rather than with the service's helper: the program does
        // not check this account, so a wrong derivation must fail the test.
        sellerAta: PublicKey.findProgramAddressSync(
          [seller.publicKey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), usdcMint.toBuffer()],
          new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
        )[0],
      });
    }

    // 2. Preload the matching on-chain state.
    const accountFiles: { pubkey: PublicKey; file: string }[] = [];
    const add = (pubkey: PublicKey, owner: PublicKey, data: Buffer, lamports?: number) =>
      accountFiles.push({ pubkey, file: writeAccountFile(tmp, pubkey, owner, data, lamports) });

    add(arbitrator.publicKey, SystemProgram.programId, Buffer.alloc(0), 10e9);
    add(usdcMint, TOKEN_PROGRAM_ID, encodeMint(arbitrator.publicKey));
    // Lamports the seller should receive when the program closes its accounts.
    const expectedRent = new Map<SeededEscrow, number>();
    for (const e of seeded) {
      const escrowData = await encodeEscrow(e, arbitrator.publicKey);
      add(e.pda, PROGRAM_ID, escrowData);
      expectedRent.set(
        e,
        rentExempt(escrowData.length) + (e.state === 'Funded' ? rentExempt(TOKEN_ACCOUNT_SIZE) : 0),
      );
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
    const soHash = createHash('sha256').update(fs.readFileSync(programSo)).digest('hex');
    console.log(`Starting solana-test-validator with ${programSo} (sha256 ${soHash})`);
    validator = await startValidator(programSo, path.join(tmp, 'ledger'), accountFiles);
    const connection = new Connection(validator.rpcUrl, 'confirmed');
    await waitForFinalizedTime(connection, validator);
    console.log(`Validator ready at ${validator.rpcUrl}`);

    // Audit trail: the service must record its PENDING row before a cancel
    // leaves the process, so a crash between send and confirm keeps the signature.
    const sendRaw = connection.sendRawTransaction.bind(connection);
    connection.sendRawTransaction = async (raw, opts) => {
      const tx = Transaction.from(raw as Buffer);
      const signature = anchorUtils.bytes.bs58.encode(tx.signature as Buffer);
      const { rows: pending } = await pool.query(
        "SELECT 1 FROM contract_auto_cancellations WHERE transaction_hash = $1 AND status = 'PENDING'",
        [signature],
      );
      assert.equal(pending.length, 1, `no PENDING row before sending ${signature}`);
      return sendRaw(raw, opts);
    };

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
        // The seller account did not exist before, so its balance is exactly the refunded rent.
        assert.equal(
          sellerAcct?.lamports,
          expectedRent.get(e),
          `${e.label}: seller should get the escrow${e.state === 'Funded' ? ' and vault' : ''} rent back`,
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
    const arbLamportsBefore = await connection.getBalance(arbitrator.publicKey);
    const second = await run();
    console.log('Second run:', JSON.stringify(second));
    // It really ran (no lock skip, no thrown batch) and saw our open control escrow.
    assert.equal(second.skippedLocked, false, 'second run skipped on the network lock');
    assert.equal(second.batchErrors, 0);
    assert.ok(second.candidates >= 1, 'second run should still see the control escrow');
    assert.equal(second.cancelled, 0, 'second run should cancel nothing');
    assert.equal(second.failed, 0);
    // Every transaction costs the arbitrator a fee, so an unchanged balance means none was sent.
    assert.equal(
      await connection.getBalance(arbitrator.publicKey),
      arbLamportsBefore,
      'second run should send no transaction',
    );
    const { rows: count } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM contract_auto_cancellations WHERE network_id = $1 AND escrow_id = ANY($2)',
      [networkId, seeded.map((e) => e.escrowId.toString())],
    );
    // PENDING + SUCCESS per cancelled escrow, none for the one left alone.
    const expectedRows = 2 * seeded.filter((e) => e.expectCancel).length;
    assert.equal(count[0].n, expectedRows, 'second run should record no new attempts');
    console.log('  ✅ second run sent and recorded nothing');

    console.log('\n🎉 Escrow auto-cancel end-to-end test passed');
  } finally {
    await cleanup();
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (error) => {
    console.error('❌ Escrow auto-cancel end-to-end test failed:', error);
    process.exit(1);
  },
);
