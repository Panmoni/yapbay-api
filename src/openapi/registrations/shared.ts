// Shared OpenAPI components: standard error shape, pagination, etc.
//
// Every per-group registration file should reference these instead of
// redeclaring response shapes, so the generated spec stays consistent and
// client codegen can rely on a single ErrorResponse type.

import { z } from 'zod';
import { openApiRegistry } from '../../openapi';
import { ERROR_CODES } from '../../utils/appError';

export const ErrorCodeSchema = openApiRegistry.register(
  'ErrorCode',
  z.enum(ERROR_CODES).openapi({
    description:
      'Stable machine-readable error code. Clients branch on this, never on `message`. Closed set: new codes are appended, existing ones never change meaning.',
  }),
);

const errorResponse = z
  .object({
    error: z.object({
      code: ErrorCodeSchema,
      message: z.string().openapi({ description: 'Human-readable; wording may change.' }),
      details: z
        .object({
          request_id: z.string(),
          timestamp: z.string().datetime(),
          path: z.string(),
          method: z.string(),
          retry_after: z.number().int().nullable().optional(),
        })
        .catchall(z.unknown())
        .optional()
        .openapi({
          description: 'Request metadata plus optional, code-specific context fields.',
        }),
      issues: z
        .array(
          z.object({
            code: z.string(),
            message: z.string(),
            path: z.string(),
            expected: z.string().optional(),
          }),
        )
        .optional()
        .openapi({ description: 'Present on `validation_error` and `response_validation_error`.' }),
      fields: z
        .array(z.string())
        .optional()
        .openapi({ description: 'Offending columns on database constraint errors.' }),
    }),
    rate_limit: z
      .object({
        limit: z.number().int(),
        remaining: z.number().int(),
        reset: z.number().int(),
        retry_after: z.number().int(),
      })
      .optional()
      .openapi({ description: 'Present on `rate_limit_exceeded` (429).' }),
  })
  .openapi({
    description: 'Standard error envelope.',
    example: {
      error: {
        code: 'not_found',
        message: 'Trade not found',
        details: {
          request_id: 'req_6f1c1f0e-2b7e-4d7a-9a51-0d6c4f8f3b21',
          timestamp: '2026-11-22T12:00:00.000Z',
          path: '/trades/42',
          method: 'GET',
        },
      },
    },
  });

export const ErrorResponse = openApiRegistry.register('ErrorResponse', errorResponse);

// Shared `x-network-name` header parameter. Registered so routes that
// need a canonical spec reference can use `$ref` — the existing inline
// zod-header approach on offers/escrows routes is equivalent for Swagger
// rendering and stays in place for now to avoid touching every route.
openApiRegistry.registerParameter(
  'NetworkName',
  z.string().openapi({
    param: { name: 'x-network-name', in: 'header' },
    description:
      'Target network identifier (e.g. `solana-devnet`, `celo-alfajores`). Required on chain-aware endpoints.',
    example: 'solana-devnet',
  }),
);

const paginationMeta = z
  .object({
    page: z.number().int().positive(),
    limit: z.number().int().positive(),
    total: z.number().int().nonnegative(),
  })
  .openapi({ description: 'Page/limit/total pagination metadata.' });

export const PaginationMeta = openApiRegistry.register('PaginationMeta', paginationMeta);
