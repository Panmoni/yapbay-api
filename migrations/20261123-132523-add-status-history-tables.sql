-- Migration: add status history tables
-- Created: 2026-11-23T13:25:23.066Z
--
-- Use IF NOT EXISTS / IF EXISTS so the migration is idempotent.
-- Do not insert into the migrations table; the runner records it.

-- Append-only change history for trades, escrows and offers.
--
-- Before this migration a change overwrote the prior row and left no trail:
-- contract_events records on-chain events only. These tables record every
-- database-side change, whichever path made it (API, deadline job, escrow
-- monitor, listener, admin action, manual SQL).
--
-- What is written, one row per changed parent row:
--   INSERT  every non-null column, as {"old": null, "new": v}
--   UPDATE  every column whose value changed (updated_at excluded); an UPDATE
--           that changes nothing but updated_at writes no row
--   DELETE  every non-null column, as {"old": v, "new": null}
-- changed_fields is a JSONB object {column: {"old": v, "new": v}}.
-- trade_status_history also carries old/new overall_status, leg1_state and
-- leg2_state, and escrow_status_history old/new state, on every row — equal
-- when the change was to another column. Offers have no status column, so
-- offer_status_history carries changed_fields only.
-- Rows in one table are ordered by id; created_at is clock_timestamp() at the
-- change. TRUNCATE of a parent table is not recorded.
--
-- Attribution:
--   db_user, txid  always set — session_user and the transaction id.
--   actor, source  from the transaction-local settings yapbay.actor and
--                  yapbay.source (SET LOCAL yapbay.actor = '...'). Advisory:
--                  any session can set them, and no application code sets
--                  them yet, so they are NULL until the app is wired to.
--
-- Contents: changed_fields copies trade, escrow and offer columns, which
-- include bank names, wallet and escrow addresses, and offer terms text. The
-- accounts table (email, phone, telegram) has no history trigger.
--
-- Append-only, and how far that holds: BEFORE UPDATE/DELETE/TRUNCATE triggers
-- raise YB002 (DETAIL append_only_history) for every role. All history
-- triggers are ENABLE ALWAYS, so they still fire under
-- session_replication_role = 'replica', the documented bypass for the
-- 0037/0038 finalized-row guards: a correction made through that bypass is
-- recorded and cannot delete history. The table owner or a superuser can
-- still disable or drop the triggers, or drop the tables; this does not
-- defend against that role.
--
-- History rows have no foreign key to the parent: the trail must outlive a
-- deleted parent, and a cascade would contradict append-only.
--
-- Idempotent: CI applies schema.sql and then runs every migration, and
-- schema.sql is to carry this same block. The body runs in one transaction
-- so a failure leaves nothing half-applied, with a lock timeout so it never
-- queues behind long transactions on trades, escrows or offers.
--
-- No DOWN section: rolling back would drop the history tables, and with them
-- audit data (.claude/rules/database-migrations.md).

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── Shared helpers ────────────────────────────────────────────────────

-- Diff two row images (to_jsonb(OLD), to_jsonb(NEW)). NULL means "no row".
CREATE OR REPLACE FUNCTION status_history_diff(old_row JSONB, new_row JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    jsonb_object_agg(k, jsonb_build_object('old', old_row -> k, 'new', new_row -> k)),
    '{}'::jsonb
  )
  FROM (
    SELECT jsonb_object_keys(COALESCE(old_row, '{}'::jsonb)) AS k
    UNION
    SELECT jsonb_object_keys(COALESCE(new_row, '{}'::jsonb))
  ) keys
  WHERE k <> 'updated_at'
    AND (old_row -> k) IS DISTINCT FROM (new_row -> k)
    AND NOT (jsonb_typeof(COALESCE(old_row -> k, 'null'::jsonb)) = 'null'
             AND jsonb_typeof(COALESCE(new_row -> k, 'null'::jsonb)) = 'null');
$$;

-- Raise on any UPDATE, DELETE or TRUNCATE of a history table.
CREATE OR REPLACE FUNCTION forbid_status_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only, % forbidden', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'YB002', DETAIL = 'append_only_history';
END;
$$;

-- ── trade_status_history ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS trade_status_history (
    id BIGSERIAL PRIMARY KEY,
    trade_id INTEGER NOT NULL,
    operation VARCHAR(6) NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    old_overall_status TEXT,
    new_overall_status TEXT,
    old_leg1_state TEXT,
    new_leg1_state TEXT,
    old_leg2_state TEXT,
    new_leg2_state TEXT,
    changed_fields JSONB NOT NULL,
    actor TEXT,
    source TEXT,
    db_user TEXT NOT NULL DEFAULT session_user,
    txid BIGINT NOT NULL DEFAULT txid_current(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_trade_status_history_trade_id
    ON trade_status_history(trade_id, id);

CREATE OR REPLACE FUNCTION record_trade_status_history()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  old_row JSONB := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  new_row JSONB := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  diff JSONB := status_history_diff(old_row, new_row);
BEGIN
  IF TG_OP = 'UPDATE' AND diff = '{}'::jsonb THEN
    RETURN NULL;
  END IF;
  INSERT INTO trade_status_history (
    trade_id, operation,
    old_overall_status, new_overall_status,
    old_leg1_state, new_leg1_state,
    old_leg2_state, new_leg2_state,
    changed_fields, actor, source
  ) VALUES (
    COALESCE((new_row ->> 'id')::int, (old_row ->> 'id')::int), TG_OP,
    old_row ->> 'overall_status', new_row ->> 'overall_status',
    old_row ->> 'leg1_state', new_row ->> 'leg1_state',
    old_row ->> 'leg2_state', new_row ->> 'leg2_state',
    diff,
    NULLIF(current_setting('yapbay.actor', true), ''),
    NULLIF(current_setting('yapbay.source', true), '')
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_trade_status_history ON trades;
CREATE TRIGGER trg_trade_status_history
  AFTER INSERT OR UPDATE OR DELETE ON trades
  FOR EACH ROW
  EXECUTE FUNCTION record_trade_status_history();
ALTER TABLE trades ENABLE ALWAYS TRIGGER trg_trade_status_history;

-- ── escrow_status_history ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS escrow_status_history (
    id BIGSERIAL PRIMARY KEY,
    escrow_id INTEGER NOT NULL,
    trade_id INTEGER,
    operation VARCHAR(6) NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    old_state TEXT,
    new_state TEXT,
    changed_fields JSONB NOT NULL,
    actor TEXT,
    source TEXT,
    db_user TEXT NOT NULL DEFAULT session_user,
    txid BIGINT NOT NULL DEFAULT txid_current(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_escrow_status_history_escrow_id
    ON escrow_status_history(escrow_id, id);
CREATE INDEX IF NOT EXISTS idx_escrow_status_history_trade_id
    ON escrow_status_history(trade_id);

CREATE OR REPLACE FUNCTION record_escrow_status_history()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  old_row JSONB := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  new_row JSONB := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  diff JSONB := status_history_diff(old_row, new_row);
BEGIN
  IF TG_OP = 'UPDATE' AND diff = '{}'::jsonb THEN
    RETURN NULL;
  END IF;
  INSERT INTO escrow_status_history (
    escrow_id, trade_id, operation, old_state, new_state,
    changed_fields, actor, source
  ) VALUES (
    COALESCE((new_row ->> 'id')::int, (old_row ->> 'id')::int),
    COALESCE((new_row ->> 'trade_id')::int, (old_row ->> 'trade_id')::int),
    TG_OP,
    old_row ->> 'state', new_row ->> 'state',
    diff,
    NULLIF(current_setting('yapbay.actor', true), ''),
    NULLIF(current_setting('yapbay.source', true), '')
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_escrow_status_history ON escrows;
CREATE TRIGGER trg_escrow_status_history
  AFTER INSERT OR UPDATE OR DELETE ON escrows
  FOR EACH ROW
  EXECUTE FUNCTION record_escrow_status_history();
ALTER TABLE escrows ENABLE ALWAYS TRIGGER trg_escrow_status_history;

-- ── offer_status_history ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS offer_status_history (
    id BIGSERIAL PRIMARY KEY,
    offer_id INTEGER NOT NULL,
    operation VARCHAR(6) NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    changed_fields JSONB NOT NULL,
    actor TEXT,
    source TEXT,
    db_user TEXT NOT NULL DEFAULT session_user,
    txid BIGINT NOT NULL DEFAULT txid_current(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_offer_status_history_offer_id
    ON offer_status_history(offer_id, id);

CREATE OR REPLACE FUNCTION record_offer_status_history()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  old_row JSONB := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  new_row JSONB := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  diff JSONB := status_history_diff(old_row, new_row);
BEGIN
  IF TG_OP = 'UPDATE' AND diff = '{}'::jsonb THEN
    RETURN NULL;
  END IF;
  INSERT INTO offer_status_history (
    offer_id, operation, changed_fields, actor, source
  ) VALUES (
    COALESCE((new_row ->> 'id')::int, (old_row ->> 'id')::int),
    TG_OP, diff,
    NULLIF(current_setting('yapbay.actor', true), ''),
    NULLIF(current_setting('yapbay.source', true), '')
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_offer_status_history ON offers;
CREATE TRIGGER trg_offer_status_history
  AFTER INSERT OR UPDATE OR DELETE ON offers
  FOR EACH ROW
  EXECUTE FUNCTION record_offer_status_history();
ALTER TABLE offers ENABLE ALWAYS TRIGGER trg_offer_status_history;

-- ── Append-only guards ────────────────────────────────────────────────

DROP TRIGGER IF EXISTS trg_trade_status_history_append_only ON trade_status_history;
CREATE TRIGGER trg_trade_status_history_append_only
  BEFORE UPDATE OR DELETE ON trade_status_history
  FOR EACH ROW EXECUTE FUNCTION forbid_status_history_mutation();
DROP TRIGGER IF EXISTS trg_trade_status_history_no_truncate ON trade_status_history;
CREATE TRIGGER trg_trade_status_history_no_truncate
  BEFORE TRUNCATE ON trade_status_history
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_status_history_mutation();
ALTER TABLE trade_status_history ENABLE ALWAYS TRIGGER trg_trade_status_history_append_only;
ALTER TABLE trade_status_history ENABLE ALWAYS TRIGGER trg_trade_status_history_no_truncate;

DROP TRIGGER IF EXISTS trg_escrow_status_history_append_only ON escrow_status_history;
CREATE TRIGGER trg_escrow_status_history_append_only
  BEFORE UPDATE OR DELETE ON escrow_status_history
  FOR EACH ROW EXECUTE FUNCTION forbid_status_history_mutation();
DROP TRIGGER IF EXISTS trg_escrow_status_history_no_truncate ON escrow_status_history;
CREATE TRIGGER trg_escrow_status_history_no_truncate
  BEFORE TRUNCATE ON escrow_status_history
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_status_history_mutation();
ALTER TABLE escrow_status_history ENABLE ALWAYS TRIGGER trg_escrow_status_history_append_only;
ALTER TABLE escrow_status_history ENABLE ALWAYS TRIGGER trg_escrow_status_history_no_truncate;

DROP TRIGGER IF EXISTS trg_offer_status_history_append_only ON offer_status_history;
CREATE TRIGGER trg_offer_status_history_append_only
  BEFORE UPDATE OR DELETE ON offer_status_history
  FOR EACH ROW EXECUTE FUNCTION forbid_status_history_mutation();
DROP TRIGGER IF EXISTS trg_offer_status_history_no_truncate ON offer_status_history;
CREATE TRIGGER trg_offer_status_history_no_truncate
  BEFORE TRUNCATE ON offer_status_history
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_status_history_mutation();
ALTER TABLE offer_status_history ENABLE ALWAYS TRIGGER trg_offer_status_history_append_only;
ALTER TABLE offer_status_history ENABLE ALWAYS TRIGGER trg_offer_status_history_no_truncate;

COMMIT;
