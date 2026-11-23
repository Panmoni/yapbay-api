-- Migration: replace keyed devnet rpc url
-- Created: 2026-11-23T21:04:58.804Z
--
-- Use IF NOT EXISTS / IF EXISTS so the migration is idempotent.
-- Do not insert into the migrations table; the runner records it.
--
-- Migration 0000 seeded solana-devnet with a QuickNode URL whose path holds
-- the provider token. Swap it for the keyless public devnet endpoint. The
-- keyed URL comes from SOLANA_RPC_URL_DEVNET at runtime (NetworkService).
-- The WHERE clause matches only the QuickNode seed, so a row an operator has
-- already changed stays as it is, and a re-run is a no-op.

UPDATE networks
SET rpc_url = 'https://api.devnet.solana.com'
WHERE name = 'solana-devnet'
  AND rpc_url LIKE '%.quiknode.pro/%';

-- No DOWN section: restoring the old URL would re-introduce a revoked secret.
