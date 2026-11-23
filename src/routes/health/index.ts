import { Connection } from '@solana/web3.js';
import express, { type Response } from 'express';
import { query } from '../../db';
import { logError } from '../../logger';
import { withErrorHandling } from '../../middleware/errorHandler';
import { optionalNetwork } from '../../middleware/networkMiddleware';
import { handler } from '../../middleware/typedHandler';
import { validate } from '../../middleware/validate';
import { validateResponse } from '../../middleware/validateResponse';
import {
  HEALTH_RPC_CHECK_FAILED,
  healthLiveResponseSchema,
  healthReadyResponseSchema,
  healthRequestSchemas,
  healthResponseSchema,
} from '../../schemas/health';
import { getListenerHealth } from '../../server';
import { BlockchainServiceFactory } from '../../services/blockchainService';
import { getReadiness } from '../../services/healthCheckService';
import { NetworkService } from '../../services/networkService';
import { type NetworkConfig, NetworkFamily } from '../../types/networks';
import { getWalletAddressFromJWT } from '../../utils/jwtUtils';
import { getVersionInfo } from '../../utils/versionUtils';

const router = express.Router();

// Liveness: returns 200 as long as the process is up. No dependency checks.
// Intended for systemd/Podman liveness probes.
router.get(
  '/live',
  validate(healthRequestSchemas),
  validateResponse(healthLiveResponseSchema),
  (_req, res: Response) => {
    res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
  },
);

// Readiness: DB + listener + RPC, each sub-check cached ~30s to avoid
// hammering downstream. 200 when "ok", 503 when "down", 200 when "degraded"
// (service still usable — e.g. RPC flaky but API can serve cached reads).
router.get(
  '/ready',
  validate(healthRequestSchemas),
  validateResponse(healthReadyResponseSchema),
  withErrorHandling(async (_req, res: Response): Promise<void> => {
    const report = await getReadiness();
    const statusCode = report.status === 'down' ? 503 : 200;
    res.status(statusCode).json(report);
  }),
);

// Health Check Endpoint (Public)
router.get(
  '/',
  optionalNetwork,
  validate(healthRequestSchemas),
  validateResponse(healthResponseSchema),
  withErrorHandling(
    handler(healthRequestSchemas, async (req, res: Response): Promise<void> => {
      // Try to get wallet address if JWT is present, but don't require it
      let walletAddress: string | undefined;
      try {
        walletAddress = getWalletAddressFromJWT(req);
      } catch (_err) {
        // JWT not present or invalid - that's fine for public health check
        walletAddress = undefined;
      }
      let dbOk = false;
      interface NetworkStatus extends Omit<NetworkConfig, 'rpcUrl' | 'wsUrl'> {
        blockExplorerUrl?: string;
        error: typeof HEALTH_RPC_CHECK_FAILED | null;
        providerChainId?: number;
        providerName?: string;
        status: string;
        warning?: string;
      }
      const networksStatus: NetworkStatus[] = [];

      try {
        await query('SELECT 1');
        dbOk = true;
      } catch (dbErr) {
        logError('Health check DB query failed', dbErr as Error);
      }

      // Get active networks and check their status
      try {
        const allNetworks = await NetworkService.getAllNetworks();
        const activeNetworks = allNetworks.filter((network) => network.isActive);

        for (const network of activeNetworks) {
          // Copy the public fields by name. A spread would carry rpcUrl and
          // wsUrl, and any field later added to NetworkConfig, to the public.
          const networkStatus: NetworkStatus = {
            arbitratorAddress: network.arbitratorAddress,
            chainId: network.chainId,
            contractAddress: network.contractAddress,
            createdAt: network.createdAt,
            id: network.id,
            isActive: network.isActive,
            isTestnet: network.isTestnet,
            name: network.name,
            networkFamily: network.networkFamily,
            programId: network.programId,
            updatedAt: network.updatedAt,
            usdcMint: network.usdcMint,
            status: 'Unknown',
            error: null,
          };

          try {
            const blockchainService = BlockchainServiceFactory.create(network);

            // Only check Solana networks (Celo networks are inactive)
            if (network.networkFamily === NetworkFamily.SOLANA) {
              // Solana network health check
              const connection = new Connection(network.rpcUrl);
              const _version = await connection.getVersion();
              networkStatus.status = 'Connected';
              networkStatus.providerName = 'Solana';
              networkStatus.blockExplorerUrl = blockchainService.getBlockExplorerUrl(
                '1111111111111111111111111111111111111111111111111111111111111111',
              );
            } else {
              // Skip health check for inactive networks
              networkStatus.status = 'Skipped';
              networkStatus.providerName = 'Inactive';
            }
          } catch (networkErr) {
            networkStatus.status = 'Error';
            // The raw message can echo the RPC URL: log it, never send it.
            networkStatus.error = HEALTH_RPC_CHECK_FAILED;
            logError(`Health check failed for network ${network.name}`, networkErr as Error);
          }

          networksStatus.push(networkStatus);
        }
      } catch (networksErr) {
        logError('Health check failed to retrieve networks', networksErr as Error);
      }

      const apiVersion = await getVersionInfo();
      const listenerHealth = getListenerHealth();

      res.json({
        status: 'OK',
        timestamp: new Date().toISOString(),
        userWallet: walletAddress || 'Not Found',
        dbStatus: dbOk ? 'Connected' : 'Error',
        eventListeners: {
          healthy: listenerHealth.healthy,
          activeCount: listenerHealth.listenerCount,
        },
        apiVersion,
        contractVersion: process.env.CONTRACT_VERSION || 'unknown',
        networks: networksStatus,
        database: {
          status: dbOk ? 'Connected' : 'Error',
          // Withheld from this public endpoint; see dbCountsSchema.
          counts: { accounts: null, escrows: null, offers: null, trades: null, transactions: null },
        },
        summary: {
          totalNetworks: networksStatus.length,
          activeNetworks: networksStatus.filter((n) => n.isActive).length,
          connectedNetworks: networksStatus.filter((n) => n.status === 'Connected').length,
          errorNetworks: networksStatus.filter((n) => n.status === 'Error').length,
          evmNetworks: networksStatus.filter((n) => n.networkFamily === NetworkFamily.EVM).length,
          solanaNetworks: networksStatus.filter((n) => n.networkFamily === NetworkFamily.SOLANA)
            .length,
        },
      });
    }),
  ),
);

export default router;
