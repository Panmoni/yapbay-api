// OpenAPI registration for escrow routes. All authenticated. Mutating
// endpoints accept Idempotency-Key; GET balance endpoints are cheap read-only.

import { z } from 'zod';
import { openApiRegistry } from '../../openapi';
import {
  escrowAutoCancelResponseSchema,
  escrowBalanceResponseSchema,
  escrowCalculatedBalanceResponseSchema,
  escrowRecordResponseSchema,
  escrowSequentialInfoResponseSchema,
  escrowStoredBalanceResponseSchema,
  evmEscrowRecordSchema,
  listMyEscrowsQuerySchema,
  listMyEscrowsResponseSchema,
  onchainEscrowIdParamsSchema,
  solanaEscrowRecordSchema,
} from '../../schemas/escrows';
import { ErrorResponse } from './shared';

// The server picks the body schema by the network family in
// `x-network-name` (escrowRecordSchemaFor); the spec documents both.
// describe() returns a fresh schema that carries .openapi() even if the
// runtime schema was built before extendZodWithOpenApi() ran.
const EvmEscrowRecordRequest = openApiRegistry.register(
  'EvmEscrowRecordRequest',
  evmEscrowRecordSchema.describe('Escrow record body on an EVM network.'),
);
const SolanaEscrowRecordRequest = openApiRegistry.register(
  'SolanaEscrowRecordRequest',
  solanaEscrowRecordSchema.describe('Escrow record body on a Solana network.'),
);
const EscrowRecordRequest = openApiRegistry.register(
  'EscrowRecordRequest',
  z.union([EvmEscrowRecordRequest, SolanaEscrowRecordRequest]).openapi({
    description:
      'EVM body on an EVM network, Solana body on a Solana network. The network is the one `x-network-name` selects, or the default network when the header is absent.',
  }),
);
const EscrowRecordResponse = openApiRegistry.register(
  'EscrowRecordResponse',
  escrowRecordResponseSchema,
);
const ListMyEscrowsResponse = openApiRegistry.register(
  'ListMyEscrowsResponse',
  listMyEscrowsResponseSchema,
);
const EscrowBalanceResponse = openApiRegistry.register(
  'EscrowBalanceResponse',
  escrowBalanceResponseSchema,
);
const EscrowStoredBalanceResponse = openApiRegistry.register(
  'EscrowStoredBalanceResponse',
  escrowStoredBalanceResponseSchema,
);
const EscrowCalculatedBalanceResponse = openApiRegistry.register(
  'EscrowCalculatedBalanceResponse',
  escrowCalculatedBalanceResponseSchema,
);
const EscrowSequentialInfoResponse = openApiRegistry.register(
  'EscrowSequentialInfoResponse',
  escrowSequentialInfoResponseSchema,
);
const EscrowAutoCancelResponse = openApiRegistry.register(
  'EscrowAutoCancelResponse',
  escrowAutoCancelResponseSchema,
);

const idempotencyRef = { $ref: '#/components/parameters/IdempotencyKey' };
const networkHeader = z.object({
  'x-network-name': z.string().openapi({ description: 'Target network (e.g. solana-devnet).' }),
});

openApiRegistry.registerPath({
  method: 'post',
  path: '/escrows/record',
  summary: 'Record an escrow creation event',
  description:
    'Notifies the API of an escrow created on-chain. `Idempotency-Key` header (UUID v4) is REQUIRED — double-recording an escrow creates ledger drift. See the Idempotency section of docs/api-ref.md for replay semantics.',
  tags: ['Escrows'],
  security: [{ bearerAuth: [] }],
  // biome-ignore lint/suspicious/noExplicitAny: registerPath params type doesn't expose $ref cleanly
  parameters: [idempotencyRef as any],
  request: {
    body: { content: { 'application/json': { schema: EscrowRecordRequest } } },
    headers: networkHeader,
  },
  responses: {
    201: {
      description: 'Recorded',
      content: { 'application/json': { schema: EscrowRecordResponse } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    409: {
      description: 'Idempotency-Key conflict',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/escrows/my',
  summary: 'List my escrows',
  tags: ['Escrows'],
  security: [{ bearerAuth: [] }],
  request: { query: listMyEscrowsQuerySchema, headers: networkHeader },
  responses: {
    200: {
      description: 'OK',
      content: { 'application/json': { schema: ListMyEscrowsResponse } },
    },
  },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/escrows/{onchainEscrowId}/balance',
  summary: 'Get on-chain balance for an escrow',
  description: 'Fetches the current balance directly from the chain via RPC.',
  tags: ['Escrows'],
  security: [{ bearerAuth: [] }],
  request: { params: onchainEscrowIdParamsSchema, headers: networkHeader },
  responses: {
    200: { description: 'OK', content: { 'application/json': { schema: EscrowBalanceResponse } } },
    503: {
      description: 'RPC unavailable (breaker open)',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/escrows/{onchainEscrowId}/stored-balance',
  summary: 'Get cached balance from DB',
  tags: ['Escrows'],
  security: [{ bearerAuth: [] }],
  request: { params: onchainEscrowIdParamsSchema, headers: networkHeader },
  responses: {
    200: {
      description: 'OK',
      content: { 'application/json': { schema: EscrowStoredBalanceResponse } },
    },
  },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/escrows/{onchainEscrowId}/calculated-balance',
  summary: 'Calculated balance (stored + adjustments)',
  tags: ['Escrows'],
  security: [{ bearerAuth: [] }],
  request: { params: onchainEscrowIdParamsSchema, headers: networkHeader },
  responses: {
    200: {
      description: 'OK',
      content: { 'application/json': { schema: EscrowCalculatedBalanceResponse } },
    },
  },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/escrows/{onchainEscrowId}/sequential-info',
  summary: 'Sequential escrow chain info',
  tags: ['Escrows'],
  security: [{ bearerAuth: [] }],
  request: { params: onchainEscrowIdParamsSchema, headers: networkHeader },
  responses: {
    200: {
      description: 'OK',
      content: { 'application/json': { schema: EscrowSequentialInfoResponse } },
    },
  },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/escrows/{onchainEscrowId}/auto-cancel-eligible',
  summary: 'Check auto-cancel eligibility',
  tags: ['Escrows'],
  security: [{ bearerAuth: [] }],
  request: { params: onchainEscrowIdParamsSchema, headers: networkHeader },
  responses: {
    200: {
      description: 'OK',
      content: { 'application/json': { schema: EscrowAutoCancelResponse } },
    },
  },
});
