import { utils as anchorUtils, BN, BorshCoder, type Idl } from '@coral-xyz/anchor';
import {
  type Connection,
  type Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import type { PoolClient } from 'pg';
import { applyAuditSettings } from '../auditContext';
import idlJson from '../contracts/solana/idl.json';
import pool from '../db';
import {
  AdvisoryLockNamespace,
  releaseSessionLock,
  tryAcquireSessionLock,
} from '../utils/advisoryLock';

/**
 * Solana escrow auto-cancel: finds expired escrows on one Solana network and
 * sends the program's `auto_cancel` instruction, signed by the arbitrator
 * keypair (SolanaService.getArbitratorKeypair, as PAN-334 specifies).
 *
 * The on-chain escrow account is the source of truth. The DB only supplies
 * candidates; every decision re-reads the account. `auto_cancel` closes the
 * escrow account, so a cancelled escrow reads back as missing and a second run
 * sends nothing.
 *
 * The program does NOT check the `seller` or `seller_token_account` accounts it
 * is given: `seller` is an unchecked AccountInfo and `seller_token_account` is
 * only `mut` (`struct AutoCancel`, src/contracts/solana/lib.rs:1853-1880). The
 * refund goes wherever this code points it, so both are derived from the
 * on-chain `escrow.seller`, never from the DB.
 *
 * The program would also accept a Disputed escrow and close it without moving
 * the vault funds (it rejects only terminal states, lib.rs:1341-1347; the
 * refund runs only for Funded, lib.rs:1363). A dispute needs fiat marked paid
 * (lib.rs:661-664), and marking paid needs cluster time <= fiat deadline
 * (lib.rs:324). So an escrow is only eligible once FINALIZED CLUSTER time is
 * past its deadline, with the account snapshot read at or after that finalized
 * slot: no later transaction can move it to Disputed, so the state read here
 * cannot change underneath the send.
 *
 * Known limit: candidates come from escrows.state, which client-reported
 * transactions can move to a terminal value. Such an escrow drops out of
 * auto-cancel; the seller can still call `cancel_escrow` themselves.
 */

// From Anchor rather than hand-typed: a wrong associated token program id
// derives a seller token account that does not exist, and every Funded refund
// then fails preflight with AccountNotInitialized (PAN-41).
export const TOKEN_PROGRAM_ID = anchorUtils.token.TOKEN_PROGRAM_ID;
export const ASSOCIATED_TOKEN_PROGRAM_ID = anchorUtils.token.ASSOCIATED_PROGRAM_ID;

/** getMultipleAccountsInfo accepts at most 100 keys per call. */
const MAX_ACCOUNTS_PER_RPC = 100;

const U64_MAX = 2n ** 64n - 1n;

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
  | { anomalous: boolean; eligible: false; reason: string };

export interface SolanaAutoCancelCandidate {
  /** escrows.id */
  dbId: number;
  escrowOnchainId: string;
  escrowPda: string | null;
  sellerAddress: string;
  /** escrows.trade_id (trades.id) */
  tradeDbId: number;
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
  /** Escrows skipped for a reason that means misconfiguration or bad data. */
  anomalies: number;
  batchErrors: number;
  cancelled: number;
  candidates: number;
  failed: number;
  /** Escrow accounts already closed on-chain. */
  missing: number;
  /** Earlier landed cancels whose SUCCESS was recorded on this run. */
  reconciled: number;
  skippedLocked: boolean;
}

type LandedStatus = 'landed' | 'not_landed' | 'unknown';

interface AttemptHistory {
  /** Newest attempt is PENDING and under two minutes old: a send may be in flight. */
  inFlight: boolean;
  /** Newest attempt is FAILED and under an hour old: wait before retrying. */
  recentFailure: boolean;
  /** Every signature recorded for this escrow, when none has a SUCCESS row. */
  unsettledSignatures: string[];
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
  if (stateKey === undefined) {
    throw new Error('Escrow account has no state variant');
  }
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
 * The program's `auto_cancel` preconditions (lib.rs:1333-1360: arbitrator,
 * Created past deposit deadline, Funded past fiat deadline with fiat unpaid),
 * plus stricter rules of our own:
 * - Only Created and Funded are eligible (see the file header on Disputed).
 * - Finalized cluster time must be past the deadline, not just local time.
 * - Local time must be past deadline plus the configured delay.
 * - A zero deadline is never eligible.
 * Comparisons are strict, like the program's `current_time > deadline`.
 */
export function decideAutoCancel(
  escrow: OnchainEscrow,
  arbitrator: PublicKey,
  nowSec: number,
  delaySec: number,
  clusterSec: number,
): AutoCancelDecision {
  const skip = (reason: string, anomalous = false): AutoCancelDecision => ({
    eligible: false,
    reason,
    anomalous,
  });
  if (!escrow.arbitrator.equals(arbitrator)) {
    return skip(`escrow arbitrator ${escrow.arbitrator.toBase58()} is not this service`, true);
  }
  let deadline: number;
  if (escrow.state === 'Created') {
    deadline = escrow.depositDeadline;
  } else if (escrow.state === 'Funded') {
    if (escrow.fiatPaid) {
      return skip('fiat marked paid');
    }
    deadline = escrow.fiatDeadline;
  } else {
    return skip(`state ${escrow.state} is not auto-cancellable`);
  }
  if (deadline <= 0) {
    return skip(`${escrow.state} escrow has no deadline`, true);
  }
  if (!(clusterSec > deadline)) {
    return skip('finalized cluster time not past deadline');
  }
  if (!(nowSec - deadline > delaySec)) {
    return skip('deadline plus delay not reached');
  }
  return { eligible: true, state: escrow.state };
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

/**
 * Build the `auto_cancel` instruction. A Funded escrow refunds amount + fee to
 * the seller's USDC associated token account. This code does not create that
 * account: if the seller closed it, preflight rejects the send (no fee) and the
 * hourly retry succeeds once it exists again. Creating it here would let a
 * seller make the arbitrator pay rent the seller then reclaims. A Created
 * escrow has no vault; Anchor reads an optional account passed as the program
 * id as "None".
 */
export function buildAutoCancelInstruction(params: {
  arbitrator: PublicKey;
  coder: BorshCoder;
  escrow: OnchainEscrow;
  escrowPda: PublicKey;
  programId: PublicKey;
  state: 'Created' | 'Funded';
  usdcMint: PublicKey;
}): TransactionInstruction {
  const { arbitrator, coder, escrow, escrowPda, programId, state, usdcMint } = params;
  const none = { pubkey: programId, isSigner: false, isWritable: false };
  const funded = state === 'Funded';
  const vault = funded
    ? { pubkey: deriveEscrowTokenPda(programId, escrowPda), isSigner: false, isWritable: true }
    : none;
  const sellerToken = funded
    ? {
        pubkey: deriveAssociatedTokenAddress(escrow.seller, usdcMint),
        isSigner: false,
        isWritable: true,
      }
    : none;

  return new TransactionInstruction({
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
  });
}

/**
 * Solana escrows the DB still holds as open. Deliberately not filtered on
 * trades.overall_status: the deadline job marks the trade CANCELLED as soon as
 * the deadline passes, well before the auto-cancel delay elapses, but the
 * funds stay locked on-chain until this service acts.
 */
async function getCandidates(networkId: number): Promise<SolanaAutoCancelCandidate[]> {
  const { rows } = await pool.query(
    `SELECT id, trade_id, escrow_onchain_id, trade_onchain_id, escrow_pda, seller_address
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
    tradeDbId: r.trade_id,
    escrowOnchainId: r.escrow_onchain_id,
    tradeOnchainId: r.trade_onchain_id,
    escrowPda: r.escrow_pda,
    sellerAddress: r.seller_address,
  }));
}

/**
 * Attempt history per escrow on this network, keyed by on-chain escrow id.
 * Drives the in-flight guard, the hourly retry backoff, and the reconcile of
 * landed signatures this service never recorded as SUCCESS.
 */
async function getAttemptHistory(networkId: number): Promise<Map<string, AttemptHistory>> {
  const { rows } = await pool.query(
    `WITH ranked AS (
       SELECT escrow_id, status, transaction_hash, created_at,
              ROW_NUMBER() OVER (PARTITION BY escrow_id ORDER BY id DESC) AS rn
         FROM contract_auto_cancellations
        WHERE network_id = $1
     )
     SELECT escrow_id,
            bool_or(rn = 1 AND status = 'PENDING'
                    AND created_at > NOW() - INTERVAL '2 minutes') AS in_flight,
            bool_or(rn = 1 AND status = 'FAILED'
                    AND created_at > NOW() - INTERVAL '1 hour') AS recent_failure,
            bool_or(status = 'SUCCESS') AS settled,
            array_agg(DISTINCT transaction_hash)
              FILTER (WHERE transaction_hash IS NOT NULL) AS signatures
       FROM ranked
      GROUP BY escrow_id`,
    [networkId],
  );
  return new Map(
    rows.map((r) => [
      String(r.escrow_id),
      {
        inFlight: r.in_flight,
        recentFailure: r.recent_failure,
        unsettledSignatures: r.settled ? [] : (r.signatures ?? []),
      },
    ]),
  );
}

/** Cluster status of a signature. 'unknown' when the status RPC itself failed. */
async function landedStatus(connection: Connection, signatures: string[]): Promise<LandedStatus[]> {
  const out: LandedStatus[] = [];
  // getSignatureStatuses accepts at most 256 signatures per call.
  for (let i = 0; i < signatures.length; i += 256) {
    const chunk = signatures.slice(i, i + 256);
    try {
      const { value } = await connection.getSignatureStatuses(chunk, {
        searchTransactionHistory: true,
      });
      for (const s of value) {
        out.push(
          s !== null &&
            s.err === null &&
            (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')
            ? 'landed'
            : 'not_landed',
        );
      }
    } catch (error) {
      console.error(`[EscrowMonitor] Could not read status of ${chunk.join(', ')}:`, error);
      out.push(...chunk.map((): LandedStatus => 'unknown'));
    }
  }
  return out;
}

/** Finalized slot, and its block time in unix seconds (null when unreadable). */
async function finalizedClusterTime(
  connection: Connection,
): Promise<{ slot: number; time: number | null }> {
  const slot = await connection.getSlot('finalized');
  try {
    return { slot, time: await connection.getBlockTime(slot) };
  } catch (error) {
    console.error(`[EscrowMonitor] Could not read block time of finalized slot ${slot}:`, error);
    return { slot, time: null };
  }
}

async function insertAttempt(
  networkId: number,
  escrowId: bigint,
  status: 'PENDING' | 'FAILED',
  signature: string,
  errorMessage: string | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO contract_auto_cancellations
       (escrow_id, network_id, transaction_hash, status, error_message)
     VALUES ($1, $2, $3, $4, $5)`,
    [escrowId.toString(), networkId, signature, status, errorMessage],
  );
}

/**
 * Cancel the trade leg funded by this escrow, if the trade is still open. The
 * leg is found by its escrow link; the Solana listener sets that link
 * (solanaEvents.ts:499) but can miss it, so a trade with neither leg linked is
 * taken to be leg 1, which is the only leg the Solana flow funds today.
 */
async function cancelTradeLeg(
  client: PoolClient,
  networkId: number,
  candidate: SolanaAutoCancelCandidate,
): Promise<void> {
  // The unlinked fallback applies only when no other escrow of the trade is
  // still open: /escrows/record allows several escrow rows per trade.
  const legMatch = {
    leg1: `(leg1_escrow_onchain_id = $3
            OR (leg1_escrow_onchain_id IS NULL AND leg2_escrow_onchain_id IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM escrows e
                   WHERE e.trade_id = trades.id AND e.network_id = $2 AND e.id <> $4
                     AND e.state IN ('CREATED', 'FUNDED', 'DISPUTED'))))`,
    leg2: 'leg2_escrow_onchain_id = $3',
  };
  for (const leg of ['leg1', 'leg2'] as const) {
    const params: unknown[] = [candidate.tradeDbId, networkId, candidate.escrowOnchainId];
    if (leg === 'leg1') {
      params.push(candidate.dbId);
    }
    const { rowCount } = await client.query(
      `UPDATE trades
          SET ${leg}_state = 'CANCELLED', ${leg}_cancelled_at = NOW(),
              overall_status = 'CANCELLED', cancelled = TRUE, updated_at = NOW()
        WHERE id = $1 AND network_id = $2 AND overall_status = 'IN_PROGRESS'
          AND ${legMatch[leg]}
          AND ${leg}_state NOT IN ('RELEASED', 'CANCELLED', 'RESOLVED')`,
      params,
    );
    if (rowCount) {
      await client.query(
        `INSERT INTO trade_cancellations (trade_id, network_id, actor, deadline_field)
         VALUES ($1, $2, 'system', 'onchain_auto_cancel')`,
        [candidate.tradeDbId, networkId],
      );
      return;
    }
  }
  const { rows } = await client.query('SELECT overall_status FROM trades WHERE id = $1', [
    candidate.tradeDbId,
  ]);
  if (rows[0]?.overall_status === 'IN_PROGRESS') {
    console.error(
      `[EscrowMonitor] Trade ${candidate.tradeDbId} is still IN_PROGRESS after its escrow ${candidate.escrowOnchainId} was auto-cancelled; no leg matched`,
    );
  }
}

/**
 * SUCCESS row, the escrow's terminal state and the trade cancel land together
 * or not at all. The trade update mirrors the EVM listener's EscrowCancelled
 * handling (src/listener/events.ts:561); it covers trades the deadline job did
 * not cancel (job not scheduled, or leg FIAT_PAID in the DB but not on-chain).
 */
async function recordSuccess(
  networkId: number,
  candidate: SolanaAutoCancelCandidate,
  escrowId: bigint,
  signature: string,
): Promise<void> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await applyAuditSettings(client, { source: 'solana_auto_cancel' });
    await client.query(
      `INSERT INTO contract_auto_cancellations
         (escrow_id, network_id, transaction_hash, status)
       VALUES ($1, $2, $3, 'SUCCESS')`,
      [escrowId.toString(), networkId, signature],
    );
    // Trades before escrows: the same lock order as src/routes/transactions/record.ts.
    await cancelTradeLeg(client, networkId, candidate);
    const { rowCount } = await client.query(
      `UPDATE escrows
          SET state = 'AUTO_CANCELLED', current_balance = 0,
              completed_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND state IN ('CREATED', 'FUNDED')`,
      [candidate.dbId],
    );
    if (!rowCount) {
      console.warn(
        `[EscrowMonitor] Escrow row ${candidate.dbId} (on-chain ${escrowId}) was no longer open when recording ${signature}`,
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      broken = true;
      console.error('[EscrowMonitor] ROLLBACK failed:', rollbackError);
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

/** Strict u64 parse: digits only, 0 < v <= u64 max. These ids come from API request bodies. */
function parseU64(s: string): bigint | null {
  if (!/^[1-9]\d{0,19}$/.test(s)) {
    return null;
  }
  const v = BigInt(s);
  return v <= U64_MAX ? v : null;
}

/** Resolve each candidate's PDA and check it against the DB copy. */
function resolvePda(
  programId: PublicKey,
  c: SolanaAutoCancelCandidate,
): { escrowId: bigint; pda: PublicKey; tradeId: bigint } | { error: string } {
  const escrowId = parseU64(c.escrowOnchainId);
  const tradeId = parseU64(c.tradeOnchainId);
  if (escrowId === null || tradeId === null) {
    return { error: 'escrow_onchain_id or trade_onchain_id is not a valid u64' };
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
    buildAutoCancelInstruction({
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
    // A send or confirm error does not prove the transaction did not land
    // (confirm timeout, RPC blip). Ask the cluster before calling it FAILED.
    const [status] = await landedStatus(connection, [signature]);
    if (status !== 'landed') {
      const original = error instanceof Error ? error.message : String(error);
      const message =
        status === 'unknown' ? `outcome unknown (status check failed): ${original}` : original;
      console.error(
        `[EscrowMonitor] Solana auto-cancel failed for escrow ${escrow.escrowId} (${signature}): ${message}`,
      );
      await insertAttempt(networkId, escrow.escrowId, 'FAILED', signature, message);
      return false;
    }
    console.warn(
      `[EscrowMonitor] Solana auto-cancel for escrow ${escrow.escrowId} errored but landed (${signature})`,
    );
  }

  try {
    await recordSuccess(networkId, candidate, escrow.escrowId, signature);
  } catch (error) {
    console.error(
      `[EscrowMonitor] Solana auto-cancel LANDED for escrow ${escrow.escrowId} (${signature}) but the DB record failed; the next run reconciles it:`,
      error,
    );
    throw error;
  }
  console.log(
    `[EscrowMonitor] Auto-cancelled Solana escrow ${escrow.escrowId} (${state}) on network ${networkId}: ${signature}`,
  );
  return true;
}

/** The account is gone. If one of our own unsettled signatures landed, record it. */
async function reconcileClosed(
  cfg: SolanaAutoCancelConfig,
  c: SolanaAutoCancelCandidate,
  escrowId: bigint,
  history: AttemptHistory | undefined,
  summary: SolanaAutoCancelSummary,
): Promise<void> {
  const signatures = history?.unsettledSignatures ?? [];
  if (signatures.length === 0) {
    return;
  }
  const statuses = await landedStatus(cfg.connection, signatures);
  const landed = signatures.find((_, i) => statuses[i] === 'landed');
  if (!landed) {
    return;
  }
  try {
    await recordSuccess(cfg.networkId, c, escrowId, landed);
    summary.reconciled++;
    console.log(
      `[EscrowMonitor] Reconciled landed Solana auto-cancel for escrow ${escrowId}: ${landed}`,
    );
  } catch (error) {
    console.error(
      `[EscrowMonitor] Could not record landed auto-cancel ${landed} for escrow ${escrowId}:`,
      error,
    );
  }
}

async function processBatch(
  cfg: SolanaAutoCancelConfig,
  coder: BorshCoder,
  batch: SolanaAutoCancelCandidate[],
  history: Map<string, AttemptHistory>,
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
      summary.anomalies++;
      console.error(`[EscrowMonitor] Skipping Solana escrow row ${c.dbId}: ${r.error}`);
      continue;
    }
    resolved.push({ c, ...r });
  }
  if (resolved.length === 0) {
    return;
  }

  // Finalized slot first, then accounts read at or after it: the cluster time
  // is then a floor on the time of the account snapshot.
  const finalized = await finalizedClusterTime(cfg.connection);
  const { context, value: infos } = await cfg.connection.getMultipleAccountsInfoAndContext(
    resolved.map((r) => r.pda),
    { commitment: 'confirmed', minContextSlot: finalized.slot },
  );
  if (context.slot < finalized.slot) {
    throw new Error(
      `account snapshot slot ${context.slot} is behind finalized slot ${finalized.slot}`,
    );
  }
  const clusterSec = finalized.time;
  if (clusterSec === null) {
    // Fail closed for sends; closed-escrow reconciles below still run.
    summary.batchErrors++;
    console.error(
      `[EscrowMonitor] No block time for finalized slot ${finalized.slot} on network ${cfg.networkId}; not sending this batch`,
    );
  }
  const nowSec = Math.floor((cfg.now ? cfg.now() : Date.now()) / 1000);
  const delaySec = cfg.delayHours * 3600;

  const missingBefore = summary.missing;
  for (const [i, { c, escrowId, pda, tradeId }] of resolved.entries()) {
    const info = infos[i];
    const past = history.get(escrowId.toString());
    // Missing account: already cancelled, released or resolved on-chain.
    if (!info) {
      summary.missing++;
      await reconcileClosed(cfg, c, escrowId, past, summary);
      continue;
    }
    if (clusterSec === null || past?.inFlight || past?.recentFailure) {
      continue;
    }
    if (!info.owner.equals(cfg.programId)) {
      summary.anomalies++;
      console.error(`[EscrowMonitor] Solana escrow ${pda.toBase58()} is not owned by the program`);
      continue;
    }

    let escrow: OnchainEscrow;
    try {
      escrow = decodeEscrowAccount(coder, info.data);
    } catch (error) {
      summary.anomalies++;
      console.error(`[EscrowMonitor] Could not decode Solana escrow ${pda.toBase58()}:`, error);
      continue;
    }
    if (escrow.escrowId !== escrowId || escrow.tradeId !== tradeId) {
      summary.anomalies++;
      console.error(
        `[EscrowMonitor] Solana escrow ${pda.toBase58()} ids do not match DB row ${c.dbId}`,
      );
      continue;
    }
    if (escrow.seller.toBase58() !== c.sellerAddress) {
      summary.anomalies++;
      console.error(
        `[EscrowMonitor] Solana escrow ${escrowId} seller ${escrow.seller.toBase58()} does not match DB seller ${c.sellerAddress}; not cancelling`,
      );
      continue;
    }

    const decision = decideAutoCancel(
      escrow,
      cfg.arbitrator.publicKey,
      nowSec,
      delaySec,
      clusterSec,
    );
    if (!decision.eligible) {
      if (decision.anomalous) {
        summary.anomalies++;
        console.error(
          `[EscrowMonitor] Solana escrow ${escrowId} (${pda.toBase58()}) cannot be auto-cancelled: ${decision.reason}`,
        );
      }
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
      // failure. The next run re-reads the chain; a landed signature left
      // unsettled is reconciled by reconcileClosed.
      summary.failed++;
      console.error(`[EscrowMonitor] Solana auto-cancel error for escrow ${escrowId}:`, error);
    }
  }

  if (summary.missing - missingBefore === resolved.length) {
    console.error(
      `[EscrowMonitor] Every escrow account in a batch of ${resolved.length} is missing on network ${cfg.networkId}; check the RPC URL (SOLANA_RPC_URL_DEVNET, else networks.rpc_url) and program_id ${cfg.programId.toBase58()}`,
    );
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
    anomalies: 0,
    batchErrors: 0,
    cancelled: 0,
    candidates: 0,
    failed: 0,
    missing: 0,
    reconciled: 0,
    skippedLocked: false,
  };
  const lockClient = await pool.connect();
  // A checked-out client has no pool error listener; without one, a dropped
  // session would crash the process mid-run.
  const onError = (error: Error) =>
    console.error(`[EscrowMonitor] Lock session error on network ${cfg.networkId}:`, error);
  lockClient.on('error', onError);
  let lockSessionBad = false;
  try {
    let locked: boolean;
    try {
      locked = await tryAcquireSessionLock(
        lockClient,
        AdvisoryLockNamespace.SolanaAutoCancel,
        cfg.networkId,
      );
    } catch (error) {
      // The server may have granted the lock before the reply was lost.
      lockSessionBad = true;
      throw error;
    }
    if (!locked) {
      summary.skippedLocked = true;
      console.log(
        `[EscrowMonitor] Solana auto-cancel already running for network ${cfg.networkId}; skipping`,
      );
      return summary;
    }
    try {
      const candidates = await getCandidates(cfg.networkId);
      summary.candidates = candidates.length;
      const history = await getAttemptHistory(cfg.networkId);
      const coder = coderFor(cfg.programId);
      const size = Math.max(1, Math.min(cfg.batchSize, MAX_ACCOUNTS_PER_RPC));
      for (let i = 0; i < candidates.length; i += size) {
        try {
          await processBatch(cfg, coder, candidates.slice(i, i + size), history, summary);
        } catch (error) {
          summary.batchErrors++;
          console.error(
            `[EscrowMonitor] Solana auto-cancel batch ${i}-${i + size - 1} failed on network ${cfg.networkId}:`,
            error,
          );
        }
      }
    } finally {
      try {
        const unlocked = await releaseSessionLock(
          lockClient,
          AdvisoryLockNamespace.SolanaAutoCancel,
          cfg.networkId,
        );
        if (!unlocked) {
          lockSessionBad = true;
          console.error(
            `[EscrowMonitor] Advisory lock for network ${cfg.networkId} was not held at unlock`,
          );
        }
      } catch (error) {
        lockSessionBad = true;
        console.error(
          `[EscrowMonitor] Advisory unlock failed for network ${cfg.networkId}:`,
          error,
        );
      }
    }
  } finally {
    lockClient.off('error', onError);
    // A session that may still hold the lock must not go back to the pool.
    lockClient.release(lockSessionBad);
  }
  return summary;
}
