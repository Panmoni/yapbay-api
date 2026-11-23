/**
 * Schemas for the `/health` endpoint.
 *
 * GET / on the health router (mounted at `/health`).
 *
 * Notes on response schema:
 *   - Date fields (createdAt, updatedAt on networks) are accepted as
 *     Date | string because validation runs BEFORE Express's JSON
 *     serialization, when Date objects are still raw.
 *   - The endpoint is public: no RPC URL, raw upstream error text or table
 *     count may appear in it. The strict schema enforces that at runtime.
 *   - The response is `z.strictObject()` — drift detected at runtime.
 */

import { z } from 'zod';
import { emptyStrictObject } from './primitives/empty';
import { networkFamilyEnum, networkTypeEnum } from './primitives/enums';

/** Date that may be either a JS Date or an ISO string. */
const dateOrIsoString = z.union([z.date(), z.iso.datetime()]);

/** Health request: no params/query/body. */
export const healthRequestSchemas = {
  body: emptyStrictObject,
  params: emptyStrictObject,
  query: emptyStrictObject,
} as const;

/**
 * The only error text `/health` may return for a network. The endpoint is
 * public, and a provider error can echo the RPC URL and any key inside it, so
 * the raw message is logged server-side and never sent.
 */
export const HEALTH_RPC_CHECK_FAILED = 'RPC check failed';

/**
 * Network status as returned by the public health endpoint.
 *
 * The public subset of `NetworkConfig` plus runtime status fields. `rpcUrl`
 * and `wsUrl` are left out: a provider key in either URL would be public.
 */
const networkStatusSchema = z.strictObject({
  // Public NetworkConfig fields (mirror src/types/networks.ts)
  arbitratorAddress: z.string(),
  blockExplorerUrl: z.string().optional(),
  chainId: z.number().int(),
  contractAddress: z.string().optional(),
  createdAt: dateOrIsoString,
  error: z.literal(HEALTH_RPC_CHECK_FAILED).nullable(),
  id: z.number().int().positive(),
  isActive: z.boolean(),
  isTestnet: z.boolean(),
  name: networkTypeEnum,
  networkFamily: networkFamilyEnum,
  programId: z.string().optional(),
  providerChainId: z.number().int().optional(),
  providerName: z.string().optional(),
  // Runtime status fields added by the health handler
  status: z.string(),
  updatedAt: dateOrIsoString,
  usdcMint: z.string().optional(),
  warning: z.string().optional(),
});

/**
 * Table counts are internal and withheld from the public endpoint. Each key
 * stays, pinned to null, because the yapbay frontend Status page reads
 * `database.counts.<table>` unguarded and would crash on a missing object.
 */
const dbCountsSchema = z.strictObject({
  accounts: z.null(),
  escrows: z.null(),
  offers: z.null(),
  trades: z.null(),
  transactions: z.null(),
});

const versionInfoSchema = z.strictObject({
  buildDate: z.string(),
  gitBranch: z.string(),
  gitCommitDate: z.string(),
  gitCommitHash: z.string(),
  isDirty: z.boolean(),
  version: z.string(),
});

/**
 * Full /health response shape.
 */
export const healthResponseSchema = z.strictObject({
  apiVersion: versionInfoSchema,
  contractVersion: z.string(),
  database: z.strictObject({
    counts: dbCountsSchema,
    status: z.enum(['Connected', 'Error']),
  }),
  dbStatus: z.enum(['Connected', 'Error']),
  eventListeners: z.strictObject({
    activeCount: z.number().int().nonnegative(),
    healthy: z.boolean(),
  }),
  networks: z.array(networkStatusSchema),
  status: z.literal('OK'),
  summary: z.strictObject({
    activeNetworks: z.number().int().nonnegative(),
    connectedNetworks: z.number().int().nonnegative(),
    errorNetworks: z.number().int().nonnegative(),
    evmNetworks: z.number().int().nonnegative(),
    solanaNetworks: z.number().int().nonnegative(),
    totalNetworks: z.number().int().nonnegative(),
  }),
  timestamp: z.iso.datetime(),
  userWallet: z.string(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

/**
 * GET /health/live response. Liveness never touches a dependency.
 */
export const healthLiveResponseSchema = z.strictObject({
  status: z.literal('ok'),
  timestamp: z.iso.datetime(),
});

/** One readiness sub-check, mirroring `SubCheck` in services/healthCheckService.ts. */
const readinessSubCheckSchema = z.strictObject({
  detail: z.string().optional(),
  // Wall-clock delta: a clock step can make it negative, so no sign check.
  latencyMs: z.number().optional(),
  status: z.enum(['ok', 'degraded', 'down']),
});

/**
 * GET /health/ready response, mirroring `ReadinessReport`.
 *
 * Only 2xx bodies are validated, so this covers "ok" and "degraded"; the 503
 * "down" body passes through unvalidated, as every error body does.
 */
export const healthReadyResponseSchema = z.strictObject({
  checks: z.strictObject({
    db: readinessSubCheckSchema,
    listener: readinessSubCheckSchema,
    rpc: readinessSubCheckSchema,
  }),
  status: z.enum(['ok', 'degraded', 'down']),
  timestamp: z.iso.datetime(),
});
