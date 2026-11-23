import { type Keypair, PublicKey } from '@solana/web3.js';
import * as dotenv from 'dotenv';
import { ethers } from 'ethers';
import { type AuditContext, applyAuditSettings, runWithAuditContext } from '../auditContext';
import { CeloService } from '../celo';
import pool, { recordBalanceValidation, syncEscrowBalance } from '../db';
import type { YapBayEscrow } from '../types/YapBayEscrow';
import { NetworkService } from './networkService';
import { runSolanaAutoCancel } from './solanaAutoCancel';
import { SolanaService } from './solanaService';

dotenv.config();

// Network detection
const USE_TESTNET = process.env.NODE_ENV === 'development' || process.env.USE_TESTNET === 'true';
const _NETWORK_NAME = USE_TESTNET ? 'Alfajores Testnet' : 'Celo Mainnet';

/**
 * Integer env var with a floor. A missing, non-numeric or below-floor value
 * falls back to the default: a NaN delay or batch size would otherwise turn
 * every eligibility check false and silently stop all auto-cancels.
 */
function envInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (raw && /^\d+$/.test(raw) && Number(raw) >= min) {
    return Number(raw);
  }
  if (raw) {
    console.warn(`[EscrowMonitor] Invalid ${name}=${raw}; using ${fallback}`);
  }
  return fallback;
}

interface EscrowDetails {
  amount: string;
  depositDeadline: number;
  escrowId: number;
  fiatDeadline: number;
  fiatPaid: boolean;
  seller: string;
  state: number;
  tradeId: string;
}

interface AutoCancellationResult {
  errorMessage?: string;
  escrowId: number;
  gasPrice?: string;
  gasUsed?: number;
  success: boolean;
  transactionHash?: string;
}

/**
 * Service to monitor blockchain escrows and automatically cancel expired ones
 */
// Status history source for every write the monitor makes; the Solana
// auto-cancel it drives records its own ('solana_auto_cancel').
const ESCROW_MONITOR: AuditContext = { source: 'escrow_monitor' };

export class EscrowMonitoringService {
  private contract?: YapBayEscrow;
  private arbitratorWallet?: ethers.Wallet;
  private arbitratorKeypair?: Keypair;
  private networkId!: number;
  private networkFamily!: string;

  constructor() {
    // This constructor is deprecated - use createForNetwork instead
    console.warn(
      '⚠️  WARNING: Using deprecated constructor. Use EscrowMonitoringService.createForNetwork() instead.',
    );
  }

  static async createForNetwork(networkId: number): Promise<EscrowMonitoringService> {
    const network = await NetworkService.getNetworkById(networkId);
    if (!network) {
      throw new Error(`Network with ID ${networkId} not found`);
    }

    const service = new EscrowMonitoringService();
    service.networkId = networkId;
    service.networkFamily = network.networkFamily;

    if (network.networkFamily === 'evm') {
      // Handle EVM networks (Celo)
      const arbitratorPrivateKey = process.env.CELO_PRIVATE_KEY;
      if (!arbitratorPrivateKey) {
        throw new Error('CELO_PRIVATE_KEY not set in environment variables');
      }

      const provider = await CeloService.getProviderForNetwork(networkId);
      service.arbitratorWallet = new ethers.Wallet(arbitratorPrivateKey, provider);
      service.contract = await CeloService.getContractForNetwork(
        networkId,
        service.arbitratorWallet,
      );

      console.log(`✅ Created EVM escrow monitoring service for ${network.name}`);
      return service;
    }
    if (network.networkFamily === 'solana') {
      // Handle Solana networks
      try {
        service.arbitratorKeypair = await SolanaService.getArbitratorKeypair(networkId);
        console.log(`✅ Created Solana escrow monitoring service for ${network.name}`);
        console.log(`🔑 Arbitrator keypair: ${service.arbitratorKeypair.publicKey.toBase58()}`);

        return service;
      } catch (error) {
        throw new Error(
          `Failed to create Solana escrow monitoring service for ${network.name}: ${error}`,
        );
      }
    } else {
      throw new Error(`Unsupported network family: ${network.networkFamily}`);
    }
  }

  /**
   * Main monitoring function to check for and cancel expired escrows
   */
  async monitorAndCancelExpiredEscrows(): Promise<void> {
    return runWithAuditContext(ESCROW_MONITOR, () => this.checkExpiredEscrows());
  }

  private async checkExpiredEscrows(): Promise<void> {
    const network = await NetworkService.getNetworkById(this.networkId);
    const networkName = network ? network.name : `Network ${this.networkId}`;

    console.log(
      `[EscrowMonitor] Starting expired escrow check on ${networkName} (${
        this.networkFamily
      }): ${new Date().toISOString()}`,
    );

    try {
      // Handle different network families
      if (this.networkFamily === 'evm') {
        await this.monitorEvmEscrows();
      } else if (this.networkFamily === 'solana') {
        await this.monitorSolanaEscrows();
      } else {
        throw new Error(`Unsupported network family: ${this.networkFamily}`);
      }
    } catch (error) {
      console.error('[ERROR] Failed to start escrow monitoring:', error);
      throw error;
    }
  }

  /**
   * Monitor EVM escrows (existing implementation)
   */
  private async monitorEvmEscrows(): Promise<void> {
    // Get all active escrows from database
    const activeEscrows = await this.getActiveEscrowsFromDatabase();

    if (activeEscrows.length === 0) {
      console.log('[EscrowMonitor] No active escrows found');
      return;
    }

    console.log(`[EscrowMonitor] Checking ${activeEscrows.length} active escrows`);

    // Check eligibility and cancel in batches
    const batchSize = envInt('ESCROW_MONITOR_BATCH_SIZE', 50, 1);
    const delayHours = envInt('AUTO_CANCEL_DELAY_HOURS', 1, 0);

    for (let i = 0; i < activeEscrows.length; i += batchSize) {
      const batch = activeEscrows.slice(i, i + batchSize);
      await this.processBatch(batch, delayHours);
    }
  }

  /**
   * Monitor Solana escrows: cancel and refund expired ones via the program's
   * `auto_cancel` instruction (see ./solanaAutoCancel).
   */
  private async monitorSolanaEscrows(): Promise<void> {
    if (!this.arbitratorKeypair) {
      throw new Error('Solana arbitrator keypair not initialized');
    }
    const network = await NetworkService.getNetworkById(this.networkId);
    if (!(network?.programId && network.usdcMint)) {
      throw new Error(`Solana network ${this.networkId} has no program_id or usdc_mint configured`);
    }
    // A wrong key would make every escrow ineligible and stop refunds silently.
    const keypairAddress = this.arbitratorKeypair.publicKey.toBase58();
    if (network.arbitratorAddress && network.arbitratorAddress !== keypairAddress) {
      throw new Error(
        `Solana network ${this.networkId}: arbitrator keypair ${keypairAddress} does not match networks.arbitrator_address ${network.arbitratorAddress}`,
      );
    }

    const summary = await runSolanaAutoCancel({
      networkId: this.networkId,
      connection: await SolanaService.getConnectionForNetwork(this.networkId),
      arbitrator: this.arbitratorKeypair,
      programId: new PublicKey(network.programId),
      usdcMint: new PublicKey(network.usdcMint),
      delayHours: envInt('AUTO_CANCEL_DELAY_HOURS', 1, 0),
      batchSize: envInt('ESCROW_MONITOR_BATCH_SIZE', 50, 1),
    });

    console.log(`[EscrowMonitor] Solana network ${this.networkId}: ${JSON.stringify(summary)}`);
  }

  /**
   * Process a batch of escrows for auto-cancellation
   */
  private async processBatch(escrowIds: number[], delayHours: number): Promise<void> {
    const eligibilityPromises = escrowIds.map((id) =>
      this.checkEligibilityWithDelay(id, delayHours),
    );
    const eligibilityResults = await Promise.allSettled(eligibilityPromises);

    const eligibleEscrows: number[] = [];

    // allSettled preserves order and length, so result i belongs to escrowIds[i].
    escrowIds.forEach((escrowId, index) => {
      const result = eligibilityResults[index];
      if (!result) {
        // Unreachable today; logged so a length mismatch never drops an escrow silently.
        console.error(`[EscrowMonitor] No eligibility result for escrow ${escrowId}; skipping`);
      } else if (result.status === 'fulfilled' && result.value) {
        eligibleEscrows.push(escrowId);
      } else if (result.status === 'rejected') {
        console.error(
          `[EscrowMonitor] Failed to check eligibility for escrow ${escrowId}:`,
          result.reason,
        );
      }
    });

    if (eligibleEscrows.length > 0) {
      console.log(
        `[EscrowMonitor] Found ${eligibleEscrows.length} eligible escrows for auto-cancellation`,
      );
      await this.performAutoCancellations(eligibleEscrows);
    }
  }

  /**
   * Check if an escrow is eligible for auto-cancellation with additional delay buffer
   */
  private async checkEligibilityWithDelay(escrowId: number, delayHours: number): Promise<boolean> {
    try {
      if (!this.contract) {
        throw new Error(
          'Contract not initialized - only EVM networks supported for eligibility checking',
        );
      }

      // First check basic contract eligibility
      const isEligible = await this.contract.isEligibleForAutoCancel(escrowId);

      if (!isEligible) {
        return false;
      }

      // Additional check: ensure enough time has passed since expiry (delay buffer)
      const escrowDetails = await this.getEscrowDetailsFromContract(escrowId);
      const now = Math.floor(Date.now() / 1000);
      const delaySeconds = delayHours * 3600;

      // Check if deposit deadline expired + delay
      if (escrowDetails.state === 0 && escrowDetails.depositDeadline > 0) {
        // CREATED state
        const expiredFor = now - escrowDetails.depositDeadline;
        return expiredFor >= delaySeconds;
      }

      // Check if fiat payment deadline expired + delay
      if (escrowDetails.state === 1 && escrowDetails.fiatDeadline > 0 && !escrowDetails.fiatPaid) {
        // FUNDED state
        const expiredFor = now - escrowDetails.fiatDeadline;
        return expiredFor >= delaySeconds;
      }

      return false;
    } catch (error) {
      console.error(`[EscrowMonitor] Error checking eligibility for escrow ${escrowId}:`, error);
      return false;
    }
  }

  /**
   * Get escrow details from the smart contract
   */
  private async getEscrowDetailsFromContract(escrowId: number): Promise<EscrowDetails> {
    try {
      if (!this.contract) {
        throw new Error('Contract not initialized - only EVM networks supported');
      }

      // Get escrow details using the escrows mapping
      const escrowInfo = await this.contract.escrows(escrowId);

      return {
        escrowId,
        tradeId: (escrowInfo.trade_id || escrowInfo[0] || '').toString(),
        seller: (escrowInfo.seller || escrowInfo[1] || '').toString(),
        amount: (escrowInfo.amount || escrowInfo[2] || 0).toString(),
        state: Number(escrowInfo.state || escrowInfo[3] || 0),
        depositDeadline: Number(escrowInfo.deposit_deadline || escrowInfo[4] || 0),
        fiatDeadline: Number(escrowInfo.fiat_deadline || escrowInfo[5] || 0),
        fiatPaid: Boolean(escrowInfo.fiat_paid || escrowInfo[6]),
      };
    } catch (error) {
      console.error(`[EscrowMonitor] Error getting escrow details for ${escrowId}:`, error);
      throw error;
    }
  }

  /**
   * Perform auto-cancellations for eligible escrows
   */
  private async performAutoCancellations(escrowIds: number[]): Promise<void> {
    if (!this.contract) {
      throw new Error(
        'Contract not initialized - only EVM networks supported for auto-cancellation',
      );
    }

    const results: AutoCancellationResult[] = [];

    for (const escrowId of escrowIds) {
      try {
        console.log(`[EscrowMonitor] Attempting to auto-cancel escrow ${escrowId}`);

        // Validate balance before cancellation
        try {
          const storedBalance = await this.contract.getStoredEscrowBalance(escrowId);
          const calculatedBalance = await this.contract.getCalculatedEscrowBalance(escrowId);

          const storedFormatted = ethers.formatUnits(storedBalance, 6);
          const calculatedFormatted = ethers.formatUnits(calculatedBalance, 6);

          console.log(
            `[EscrowMonitor] Escrow ${escrowId} balance validation - Stored: ${storedFormatted} USDC, Calculated: ${calculatedFormatted} USDC`,
          );

          // Get database balance for comparison
          const dbResult = await pool.query(
            'SELECT current_balance FROM escrows WHERE onchain_escrow_id = $1',
            [escrowId.toString()],
          );

          if (dbResult.rows.length > 0) {
            const dbBalance = dbResult.rows[0].current_balance;

            // Record balance validation for audit
            await recordBalanceValidation(
              escrowId.toString(),
              storedFormatted,
              calculatedFormatted,
              dbBalance,
            );

            // Sync database if needed
            if (Math.abs(Number.parseFloat(storedFormatted) - dbBalance) > 0.000_001) {
              console.warn(
                `[EscrowMonitor] Database balance mismatch for escrow ${escrowId}: DB=${dbBalance}, Contract=${storedFormatted}`,
              );
              await syncEscrowBalance(
                escrowId.toString(),
                storedFormatted,
                'Auto-cancel validation sync',
              );
            }
          }

          // Log warning if contract balances don't match expectations
          if (storedBalance !== calculatedBalance) {
            console.warn(
              `[EscrowMonitor] Contract balance mismatch for escrow ${escrowId}: stored=${storedFormatted}, calculated=${calculatedFormatted}`,
            );
          }
        } catch (balanceError) {
          console.warn(
            `[EscrowMonitor] Could not validate balance for escrow ${escrowId}:`,
            balanceError,
          );
        }

        // Estimate gas first to avoid failed transactions
        const gasEstimate = await this.contract.autoCancel.estimateGas(escrowId);
        const gasLimit = (gasEstimate * 120n) / 100n; // Add 20% buffer

        // Execute the auto-cancellation
        const tx = await this.contract.autoCancel(escrowId, {
          gasLimit,
        });

        console.log(
          `[EscrowMonitor] Auto-cancel transaction submitted for escrow ${escrowId}: ${tx.hash}`,
        );

        // Wait for confirmation
        const receipt = await tx.wait();

        const result: AutoCancellationResult = {
          escrowId,
          success: true,
          transactionHash: receipt?.hash || tx.hash,
          gasUsed: receipt?.gasUsed ? Number(receipt.gasUsed) : undefined,
          gasPrice: receipt?.gasPrice ? receipt.gasPrice.toString() : undefined,
        };

        results.push(result);
        console.log(`[EscrowMonitor] Successfully auto-cancelled escrow ${escrowId}`);
      } catch (error: unknown) {
        console.error(`[EscrowMonitor] Failed to auto-cancel escrow ${escrowId}:`, error);

        const result: AutoCancellationResult = {
          escrowId,
          success: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        };

        results.push(result);
      }
    }

    // Record all results in database
    await this.recordAutoCancellationResults(results);
  }

  /**
   * Get list of active escrow IDs from database
   */
  private async getActiveEscrowsFromDatabase(): Promise<number[]> {
    const client = await pool.connect();
    try {
      // Get escrows that are in CREATED or FUNDED states and not yet cancelled/resolved
      const { rows } = await client.query(`
        SELECT DISTINCT 
          COALESCE(leg1_escrow_onchain_id, '0') as leg1_id,
          COALESCE(leg2_escrow_onchain_id, '0') as leg2_id,
          leg1_state,
          leg2_state
        FROM trades 
        WHERE overall_status = 'IN_PROGRESS'
          AND (
            (leg1_escrow_onchain_id IS NOT NULL AND leg1_state IN ('CREATED', 'FUNDED')) OR
            (leg2_escrow_onchain_id IS NOT NULL AND leg2_state IN ('CREATED', 'FUNDED'))
          )
      `);

      const escrowIds: number[] = [];

      rows.forEach((row) => {
        if (row.leg1_id && row.leg1_id !== '0' && ['CREATED', 'FUNDED'].includes(row.leg1_state)) {
          escrowIds.push(Number.parseInt(row.leg1_id, 10));
        }
        if (row.leg2_id && row.leg2_id !== '0' && ['CREATED', 'FUNDED'].includes(row.leg2_state)) {
          escrowIds.push(Number.parseInt(row.leg2_id, 10));
        }
      });

      return [...new Set(escrowIds)]; // Remove duplicates
    } finally {
      client.release();
    }
  }

  /**
   * Record auto-cancellation results in database
   */
  private async recordAutoCancellationResults(results: AutoCancellationResult[]): Promise<void> {
    if (results.length === 0) {
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyAuditSettings(client, ESCROW_MONITOR);

      for (const result of results) {
        await client.query(
          `
          INSERT INTO contract_auto_cancellations 
          (escrow_id, network_id, transaction_hash, gas_used, gas_price, status, error_message)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
          [
            result.escrowId,
            this.networkId,
            result.transactionHash || null,
            result.gasUsed || null,
            result.gasPrice || null,
            result.success ? 'SUCCESS' : 'FAILED',
            result.errorMessage || null,
          ],
        );

        console.log(
          `[EscrowMonitor] Recorded auto-cancellation result for escrow ${result.escrowId}: ${
            result.success ? 'SUCCESS' : 'FAILED'
          }`,
        );
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('[EscrowMonitor] Error recording auto-cancellation results:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Validate balance consistency across database and contract
   */
  async validateAllEscrowBalances(): Promise<void> {
    return runWithAuditContext(ESCROW_MONITOR, () => this.validateBalances());
  }

  private async validateBalances(): Promise<void> {
    console.log('[EscrowMonitor] Starting balance validation check');

    if (!this.contract) {
      console.log('[EscrowMonitor] Balance validation only supported for EVM networks');
      return;
    }

    try {
      const activeEscrows = await this.getActiveEscrowsFromDatabase();

      for (const escrowId of activeEscrows) {
        try {
          const [storedBalance, calculatedBalance] = await Promise.all([
            this.contract.getStoredEscrowBalance(escrowId),
            this.contract.getCalculatedEscrowBalance(escrowId),
          ]);

          const storedFormatted = ethers.formatUnits(storedBalance, 6);
          const calculatedFormatted = ethers.formatUnits(calculatedBalance, 6);

          // Get database balance
          const dbResult = await pool.query(
            'SELECT current_balance FROM escrows WHERE onchain_escrow_id = $1',
            [escrowId.toString()],
          );

          if (dbResult.rows.length > 0) {
            const dbBalance = dbResult.rows[0].current_balance;

            // Check for significant differences (more than 1 micro-USDC)
            if (Math.abs(Number.parseFloat(storedFormatted) - dbBalance) > 0.000_001) {
              console.warn(
                `[EscrowMonitor] Balance sync needed for escrow ${escrowId}: DB=${dbBalance}, Contract=${storedFormatted}, Calculated=${calculatedFormatted}`,
              );
              await syncEscrowBalance(escrowId.toString(), storedFormatted, 'Validation sync');
            }
          }
        } catch (error) {
          console.error(`[EscrowMonitor] Error validating balance for escrow ${escrowId}:`, error);
        }
      }
    } catch (error) {
      console.error('[EscrowMonitor] Error during balance validation:', error);
    }
  }
}

/**
 * Main function to run escrow monitoring (called by cron job)
 */
export async function monitorExpiredEscrows(): Promise<void> {
  // Check if monitoring is enabled
  const isEnabled = process.env.ESCROW_MONITOR_ENABLED === 'true';
  if (!isEnabled) {
    console.log('[EscrowMonitor] Monitoring disabled via ESCROW_MONITOR_ENABLED');
    return;
  }

  try {
    // Get only active networks and monitor each one
    const networks = await NetworkService.getActiveNetworks();

    if (networks.length === 0) {
      console.log('[EscrowMonitor] No active networks found for monitoring');
      return;
    }

    console.log(`[EscrowMonitor] Monitoring ${networks.length} active networks`);

    for (const network of networks) {
      try {
        const service = await EscrowMonitoringService.createForNetwork(network.id);
        await service.monitorAndCancelExpiredEscrows();

        // Run balance validation every 10th monitoring cycle (approximately every 10 minutes if running every minute)
        const shouldValidateBalances = Math.random() < 0.1; // 10% chance each run
        if (shouldValidateBalances) {
          await service.validateAllEscrowBalances();
        }
      } catch (networkError) {
        console.error(
          `[EscrowMonitor] Error monitoring network ${network.name} (ID: ${network.id}):`,
          networkError,
        );
        // Continue with other networks
      }
    }
  } catch (error) {
    console.error('[EscrowMonitor] Critical error in monitoring service:', error);
    // Don't re-throw to prevent cron job from stopping
  }
}
