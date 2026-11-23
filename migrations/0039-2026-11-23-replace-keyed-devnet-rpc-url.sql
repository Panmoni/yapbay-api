-- Migration: Replace the keyed QuickNode devnet RPC URL with a keyless placeholder
-- Date: 2026-11-23
-- Description: Migration 0000 seeded solana-devnet with a QuickNode URL whose path
-- holds the provider token. Swap it for the public devnet endpoint. The real,
-- keyed URL comes from SOLANA_RPC_URL_DEVNET at runtime (NetworkService).
-- The WHERE clause touches only the QuickNode seed, so a row an operator has
-- already changed stays as it is, and a re-run is a no-op.

UPDATE networks
SET rpc_url = 'https://api.devnet.solana.com',
    updated_at = NOW()
WHERE name = 'solana-devnet'
  AND rpc_url LIKE '%.quiknode.pro/%';

-- DOWN
-- No rollback: restoring the old URL would re-introduce a revoked secret.
