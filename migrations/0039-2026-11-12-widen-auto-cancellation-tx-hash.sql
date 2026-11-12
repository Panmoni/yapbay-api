-- Migration: Widen contract_auto_cancellations.transaction_hash for Solana signatures
--
-- Migration 0026 created the column as VARCHAR(66), sized for an EVM hash.
-- A Solana transaction signature is base58 and runs up to 88 characters, so
-- the Solana auto-cancel path (PAN-334) cannot record its signature in a
-- database built from migrations. schema.sql already declares VARCHAR(88);
-- this brings migrated databases in line. Widening a VARCHAR rewrites no rows.

ALTER TABLE contract_auto_cancellations
    ALTER COLUMN transaction_hash TYPE VARCHAR(88);

-- DOWN
ALTER TABLE contract_auto_cancellations
    ALTER COLUMN transaction_hash TYPE VARCHAR(66);
