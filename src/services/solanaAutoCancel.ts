import { utils as anchorUtils, BN, BorshCoder, type Idl } from '@coral-xyz/anchor';
import {
  type AccountInfo,
  type Connection,
  type Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import idlJson from '../contracts/solana/idl.json';
import pool from '../db';

/**
 * Solana escrow auto-cancel: finds expired escrows on one Solana network and
 * sends the program's `auto_cancel` instruction, signed by the arbitrator.
 *
 * The on-chain escrow account is the source of truth. The DB only supplies
 * candidates; every decision re-reads the account. `auto_cancel` closes the
 * escrow account, so a cancelled escrow reads back as missing and a second run
 * sends nothing.
 *
 * The program does NOT check the `seller` or `seller_token_account` accounts it
 * is given (see `AutoCancel` in src/contracts/solana/lib.rs). The refund goes
 * wherever this code points it, so both are derived from the on-chain
 * `escrow.seller`, never from the DB.
 */

export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  'ATokenGPvbdGVxr1b2hvZbsx8BpgfoHVc8JQbFE8kHbM',
);

/** getMultipleAccountsInfo accepts at most 100 keys per call. */
const MAX_ACCOUNTS_PER_RPC = 100;

/** Advisory-lock namespace for the per-network auto-cancel run. */
const AUTO_CANCEL_LOCK_NAMESPACE = 334_001;

export type OnchainEscrowState =
  | 'Created'
  | 'Funded'
  | 'Released'
  | 'Cancelled'
  | 'Disputed'
  | 'Resolved';

export interface OnchainEscrow {
  arbitrator: PublicKey;
  depositDeadline: number;
  escrowId: bigint;
  fiatDeadline: number;
  fiatPaid: boolean;
  seller: PublicKey;
  state: OnchainEscrowState;
  tradeId: bigint;
}

export type AutoCancelDecision =
  | { eligible: true; state: 'Created' | 'Funded' }
  | { eligible: false; reason: string };

export interface SolanaAutoCancelCandidate {
  /** escrows.id */
  dbId: number;
  escrowOnchainId: string;
  escrowPda: string | null;
  sellerAddress: string;
  tradeOnchainId: string;
}

export interface SolanaAutoCancelConfig {
  arbitrator: Keypair;
  /** Max candidates per RPC batch; capped at 100. */
  batchSize: number;
  connection: Connection;
  delayHours: number;
  networkId: number;
  /** Override for tests. */
  now?: () => number;
  programId: PublicKey;
  usdcMint: PublicKey;
}

export interface SolanaAutoCancelSummary {
  cancelled: number;
  candidates: number;
  failed: number;
  skippedLocked: boolean;
}

function coderFor(programId: PublicKey): BorshCoder {
  return new BorshCoder({ ...(idlJson as Idl), address: programId.toBase58() });
}

function toBigInt(v: unknown): bigint {
  if (BN.isBN(v)) {
    return BigInt((v as BN).toString());
  }
  return BigInt(String(v));
}

/** Decode a raw escrow account. Throws if the data is not an Escrow account. */
export function decodeEscrowAccount(coder: BorshCoder, data: Buffer): OnchainEscrow {
  const raw = coder.accounts.decode('Escrow', data);
  const stateKey = Object.keys(raw.state)[0];
  const state = (stateKey.charAt(0).toUpperCase() + stateKey.slice(1)) as OnchainEscrowState;
  return {
    escrowId: toBigInt(raw.escrow_id),
    tradeId: toBigInt(raw.trade_id),
    seller: raw.seller,
    arbitrator: raw.arbitrator,
    depositDeadline: Number(toBigInt(raw.deposit_deadline)),
    fiatDeadline: Number(toBigInt(raw.fiat_deadline)),
    fiatPaid: Boolean(raw.fiat_paid),
    state,
  };
}

/**
 * Mirror of the program's `auto_cancel` preconditions, plus the off-chain
 * delay buffer. Only Created and Funded escrows are ever eligible: the program
 * itself would accept a Disputed escrow and close it without moving the vault
 * funds, so that case must never reach the chain.
 */
export function decideAutoCancel(
  escrow: OnchainEscrow,
  arbitrator: PublicKey,
  nowSec: number,
  delaySec: number,
): AutoCancelDecision {
  if (!escrow.arbitrator.equals(arbitrator)) {
    return { eligible: false, reason: 'escrow arbitrator is not this service keypair' };
  }
  if (escrow.state === 'Created') {
    if (escrow.depositDeadline <= 0) {
      return { eligible: false, reason: 'no deposit deadline' };
    }
    return nowSec - escrow.depositDeadline >= delaySec
      ? { eligible: true, state: 'Created' }
      : { eligible: false, reason: 'deposit deadline plus delay not reached' };
  }
  if (escrow.state === 'Funded') {
    if (escrow.fiatPaid) {
      return { eligible: false, reason: 'fiat marked paid' };
    }
    if (escrow.fiatDeadline <= 0) {
      return { eligible: false, reason: 'no fiat deadline' };
    }
    return nowSec - escrow.fiatDeadline >= delaySec
      ? { eligible: true, state: 'Funded' }
      : { eligible: false, reason: 'fiat deadline plus delay not reached' };
  }
  return { eligible: false, reason: `state ${escrow.state} is not auto-cancellable` };
}

export function deriveEscrowPda(
  programId: PublicKey,
  escrowId: bigint,
  tradeId: bigint,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from('escrow'),
      new BN(escrowId.toString()).toArrayLike(Buffer, 'le', 8),
      new BN(tradeId.toString()).toArrayLike(Buffer, 'le', 8),
    ],
    programId,
  )[0];
}

export function deriveEscrowTokenPda(programId: PublicKey, escrowPda: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('escrow_token'), escrowPda.toBuffer()],
    programId,
  )[0];
}

export function deriveAssociatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

/** Associated Token Account program `CreateIdempotent` (instruction index 1). */
function createAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/**
 * Build the instructions for one auto-cancel. A Funded escrow refunds
 * amount + fee to the seller's USDC associated token account, created first
 * (idempotently) so a seller who closed it still gets the refund. A Created
 * escrow has no vault; Anchor reads an optional account passed as the program
 * id as "None".
 */
export function buildAutoCancelInstructions(params: {
  arbitrator: PublicKey;
  coder: BorshCoder;
  escrow: OnchainEscrow;
  escrowPda: PublicKey;
  programId: PublicKey;
  state: 'Created' | 'Funded';
  usdcMint: PublicKey;
}): TransactionInstruction[] {
  const { arbitrator, coder, escrow, escrowPda, programId, state, usdcMint } = params;
  const none = { pubkey: programId, isSigner: false, isWritable: false };
  const instructions: TransactionInstruction[] = [];

  let vault = none;
  let sellerToken = none;
  if (state === 'Funded') {
    const sellerAta = deriveAssociatedTokenAddress(escrow.seller, usdcMint);
    instructions.push(createAtaIdempotentIx(arbitrator, sellerAta, escrow.seller, usdcMint));
    vault = {
      pubkey: deriveEscrowTokenPda(programId, escrowPda),
      isSigner: false,
      isWritable: true,
    };
    sellerToken = { pubkey: sellerAta, isSigner: false, isWritable: true };
  }

  instructions.push(
    new TransactionInstruction({
      programId,
      keys: [
        { pubkey: arbitrator, isSigner: true, isWritable: true },
        { pubkey: escrow.seller, isSigner: false, isWritable: true },
        { pubkey: escrowPda, isSigner: false, isWritable: true },
        vault,
        sellerToken,
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: coder.instruction.encode('auto_cancel', {}),
    }),
  );
  return instructions;
}

/**
 * Solana escrows the DB still holds as open. Deliberately not filtered on
 * trades.overall_status: the deadline job marks the trade CANCELLED as soon as
 * the deadline passes, well before the auto-cancel delay elapses, but the
 * funds stay locked on-chain until this service acts.
 */
async function getCandidates(networkId: number): Promise<SolanaAutoCancelCandidate[]> {
  const { rows } = await pool.query(
    `SELECT id, escrow_onchain_id, trade_onchain_id, escrow_pda, seller_address
       FROM escrows
      WHERE network_id = $1
        AND network_family = 'solana'
        AND state IN ('CREATED', 'FUNDED')
        AND escrow_onchain_id IS NOT NULL
        AND trade_onchain_id IS NOT NULL
      ORDER BY id`,
    [networkId],
  );
  return rows.map((r) => ({
    dbId: r.id,
    escrowOnchainId: r.escrow_onchain_id,
    tradeOnchainId: r.trade_onchain_id,
    escrowPda: r.escrow_pda,
    sellerAddress: r.seller_address,
  }));
}

async function insertAttempt(
  networkId: number,
  escrowId: bigint,
  status: 'PENDING' | 'SUCCESS' | 'FAILED',
  signature: string | null,
  errorMessage: string | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO contract_auto_cancellations
       (escrow_id, network_id, transaction_hash, status, error_message)
     VALUES ($1, $2, $3, $4, $5)`,
    [escrowId.toString(), networkId, signature, status, errorMessage],
  );
}

/** SUCCESS row and the escrow's terminal state land together or not at all. */
async function recordSuccess(
  networkId: number,
  candidate: SolanaAutoCancelCandidate,
  escrowId: bigint,
  signature: string,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO contract_auto_cancellations
         (escrow_id, network_id, transaction_hash, status)
       VALUES ($1, $2, $3, 'SUCCESS')`,
      [escrowId.toString(), networkId, signature],
    );
    await client.query(
      `UPDATE escrows
          SET state = 'AUTO_CANCELLED', current_balance = 0,
              completed_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND state IN ('CREATED', 'FUNDED')`,
      [candidate.dbId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Resolve each candidate's PDA and check it against the DB copy. */
function resolvePda(
  programId: PublicKey,
  c: SolanaAutoCancelCandidate,
): { escrowId: bigint; pda: PublicKey; tradeId: bigint } | { error: string } {
  let escrowId: bigint;
  let tradeId: bigint;
  try {
    escrowId = BigInt(c.escrowOnchainId);
    tradeId = BigInt(c.tradeOnchainId);
  } catch {
    return { error: 'escrow_onchain_id or trade_onchain_id is not an integer' };
  }
  const pda = deriveEscrowPda(programId, escrowId, tradeId);
  if (c.escrowPda && c.escrowPda !== pda.toBase58()) {
    return { error: `escrow_pda ${c.escrowPda} does not match derived ${pda.toBase58()}` };
  }
  return { escrowId, tradeId, pda };
}

async function cancelOne(
  cfg: SolanaAutoCancelConfig,
  coder: BorshCoder,
  candidate: SolanaAutoCancelCandidate,
  escrow: OnchainEscrow,
  escrowPda: PublicKey,
  state: 'Created' | 'Funded',
): Promise<boolean> {
  const { arbitrator, connection, networkId, programId, usdcMint } = cfg;
  const tx = new Transaction().add(
    ...buildAutoCancelInstructions({
      arbitrator: arbitrator.publicKey,
      coder,
      escrow,
      escrowPda,
      programId,
      state,
      usdcMint,
    }),
  );
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = arbitrator.publicKey;
  tx.sign(arbitrator);
  const signature = anchorUtils.bytes.bs58.encode(tx.signature!);

  // Record intent with the signature before anything leaves this process, so
  // a crash between send and confirm still leaves the signature on file.
  await insertAttempt(networkId, escrow.escrowId, 'PENDING', signature, null);

  try {
    await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' });
    const res = await connection.confirmTransaction(
      { signature, blockhash, lastValidBlockHeight },
      'confirmed',
    );
    if (res.value.err) {
      throw new Error(`transaction failed: ${JSON.stringify(res.value.err)}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[EscrowMonitor] Solana auto-cancel failed for escrow ${escrow.escrowId} (${signature}): ${message}`,
    );
    await insertAttempt(networkId, escrow.escrowId, 'FAILED', signature, message);
    return false;
  }

  await recordSuccess(networkId, candidate, escrow.escrowId, signature);
  console.log(
    `[EscrowMonitor] Auto-cancelled Solana escrow ${escrow.escrowId} (${state}) on network ${networkId}: ${signature}`,
  );
  return true;
}

async function processBatch(
  cfg: SolanaAutoCancelConfig,
  coder: BorshCoder,
  batch: SolanaAutoCancelCandidate[],
  summary: SolanaAutoCancelSummary,
): Promise<void> {
  const resolved: {
    c: SolanaAutoCancelCandidate;
    escrowId: bigint;
    pda: PublicKey;
    tradeId: bigint;
  }[] = [];
  for (const c of batch) {
    const r = resolvePda(cfg.programId, c);
    if ('error' in r) {
      console.error(`[EscrowMonitor] Skipping Solana escrow row ${c.dbId}: ${r.error}`);
      continue;
    }
    resolved.push({ c, ...r });
  }
  if (resolved.length === 0) {
    return;
  }

  const infos: (AccountInfo<Buffer> | null)[] = await cfg.connection.getMultipleAccountsInfo(
    resolved.map((r) => r.pda),
    'confirmed',
  );
  const nowSec = Math.floor((cfg.now ? cfg.now() : Date.now()) / 1000);
  const delaySec = cfg.delayHours * 3600;

  for (let i = 0; i < resolved.length; i++) {
    const { c, escrowId, pda, tradeId } = resolved[i];
    const info = infos[i];
    // Missing account: already cancelled, released or resolved on-chain.
    if (!info) {
      continue;
    }
    if (!info.owner.equals(cfg.programId)) {
      console.error(`[EscrowMonitor] Solana escrow ${pda.toBase58()} is not owned by the program`);
      continue;
    }

    let escrow: OnchainEscrow;
    try {
      escrow = decodeEscrowAccount(coder, info.data);
    } catch (error) {
      console.error(`[EscrowMonitor] Could not decode Solana escrow ${pda.toBase58()}:`, error);
      continue;
    }
    if (escrow.escrowId !== escrowId || escrow.tradeId !== tradeId) {
      console.error(
        `[EscrowMonitor] Solana escrow ${pda.toBase58()} ids do not match DB row ${c.dbId}`,
      );
      continue;
    }
    if (escrow.seller.toBase58() !== c.sellerAddress) {
      console.error(
        `[EscrowMonitor] Solana escrow ${escrowId} seller ${escrow.seller.toBase58()} does not match DB seller ${c.sellerAddress}; not cancelling`,
      );
      continue;
    }

    const decision = decideAutoCancel(escrow, cfg.arbitrator.publicKey, nowSec, delaySec);
    if (!decision.eligible) {
      continue;
    }

    try {
      if (await cancelOne(cfg, coder, c, escrow, pda, decision.state)) {
        summary.cancelled++;
      } else {
        summary.failed++;
      }
    } catch (error) {
      // Pre-send failure (blockhash fetch, PENDING insert) or post-confirm DB
      // failure. Nothing is retried blindly: the next run re-reads the chain.
      summary.failed++;
      console.error(`[EscrowMonitor] Solana auto-cancel error for escrow ${escrowId}:`, error);
    }
  }
}

/**
 * One auto-cancel pass over a Solana network. Runs under a session-level
 * advisory lock per network so overlapping cron ticks never race to cancel the
 * same escrow.
 */
export async function runSolanaAutoCancel(
  cfg: SolanaAutoCancelConfig,
): Promise<SolanaAutoCancelSummary> {
  const summary: SolanaAutoCancelSummary = {
    candidates: 0,
    cancelled: 0,
    failed: 0,
    skippedLocked: false,
  };
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [
      AUTO_CANCEL_LOCK_NAMESPACE,
      cfg.networkId,
    ]);
    if (!rows[0].locked) {
      summary.skippedLocked = true;
      console.log(
        `[EscrowMonitor] Solana auto-cancel already running for network ${cfg.networkId}; skipping`,
      );
      return summary;
    }
    try {
      const candidates = await getCandidates(cfg.networkId);
      summary.candidates = candidates.length;
      const coder = coderFor(cfg.programId);
      const size = Math.max(1, Math.min(cfg.batchSize, MAX_ACCOUNTS_PER_RPC));
      for (let i = 0; i < candidates.length; i += size) {
        await processBatch(cfg, coder, candidates.slice(i, i + size), summary);
      }
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock($1, $2)', [
        AUTO_CANCEL_LOCK_NAMESPACE,
        cfg.networkId,
      ]);
    }
  } finally {
    lockClient.release();
  }
  return summary;
}
