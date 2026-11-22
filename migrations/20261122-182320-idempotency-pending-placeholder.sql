-- Migration: idempotency pending placeholder
-- Created: 2026-11-22T18:23:20.254Z
--
-- Use IF NOT EXISTS / IF EXISTS so the migration is idempotent.
-- Do not insert into the migrations table; the runner records it.

-- Let idempotency_records hold a pending placeholder row (PAN-519).
--
-- The middleware used to release its advisory lock before the handler ran,
-- so two concurrent first-time requests with the same key both executed the
-- handler. It now inserts a placeholder row under the lock before the handler
-- runs, and fills in the response when the handler finishes. A racer that
-- finds a placeholder waits for it to complete instead of re-executing.
--
-- A placeholder has NULL response_status and NULL response_body. Its
-- expires_at is short (minutes), so a placeholder orphaned by a crashed
-- process stops blocking the key without manual cleanup. The CHECK keeps the
-- two columns NULL together.

ALTER TABLE idempotency_records ALTER COLUMN response_status DROP NOT NULL;
ALTER TABLE idempotency_records ALTER COLUMN response_body DROP NOT NULL;

ALTER TABLE idempotency_records
  DROP CONSTRAINT IF EXISTS idempotency_records_pending_consistent;
ALTER TABLE idempotency_records
  ADD CONSTRAINT idempotency_records_pending_consistent
  CHECK ((response_status IS NULL) = (response_body IS NULL));

-- No DOWN section: restoring NOT NULL would first require bulk-deleting
-- placeholder rows from a money-trail table.
