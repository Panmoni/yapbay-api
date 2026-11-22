-- Append-only status history for trades, escrows and offers.
--
-- Before this migration a state change overwrote the prior state and left no
-- trail: contract_events only records on-chain events. These tables record
-- every database-side change, whichever path made it (API, timeout job,
-- admin action, manual SQL).
--
-- What is written:
--   trade_status_history   on INSERT, on any UPDATE that changes
--                          overall_status, leg1_state or leg2_state, and on DELETE
--   escrow_status_history  on INSERT, on any UPDATE that changes state, and on DELETE
--   offer_status_history   on INSERT, on any UPDATE that changes a column other
--                          than updated_at, and on DELETE. Offers have no status
--                          column, so this table carries no old/new status;
--                          changed_fields is the record.
--
-- changed_fields is a JSONB object {column: {"old": v, "new": v}} holding every
-- column whose value differs (updated_at excluded). INSERT has old = null for
-- each non-null column; DELETE has new = null.
--
-- Actor and source come from the transaction-local settings yapbay.actor and
-- yapbay.source (SET LOCAL yapbay.actor = '<wallet or account id>'), null when
-- unset. db_user and txid are always recorded.
--
-- History rows have no foreign key to the parent: the trail must outlive a
-- deleted parent, and a cascade would contradict append-only.
--
-- The history triggers are ENABLE ALWAYS, so they still fire under
-- session_replication_role = 'replica' — the documented bypass for the 0037
-- finalized-row guards. An admin correction made through that bypass is
-- recorded, and cannot erase the trail.
--
-- Every statement is idempotent: CI applies schema.sql (which carries this
-- block) and then runs every migration.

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
    USING ERRCODE = 'YB001', DETAIL = 'append_only_history';
END;
$$;

-- ── trade_status_history ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS trade_status_history (
    id BIGSERIAL PRIMARY KEY,
    trade_id INTEGER NOT NULL,
    operation VARCHAR(6) NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    old_overall_status VARCHAR(20),
    new_overall_status VARCHAR(20),
    old_leg1_state VARCHAR(25),
    new_leg1_state VARCHAR(25),
    old_leg2_state VARCHAR(25),
    new_leg2_state VARCHAR(25),
    changed_fields JSONB NOT NULL,
    actor TEXT,
    source TEXT,
    db_user TEXT NOT NULL DEFAULT current_user,
    txid BIGINT NOT NULL DEFAULT txid_current(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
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
BEGIN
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
    status_history_diff(old_row, new_row),
    NULLIF(current_setting('yapbay.actor', true), ''),
    NULLIF(current_setting('yapbay.source', true), '')
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_trade_status_history_insert_delete ON trades;
CREATE TRIGGER trg_trade_status_history_insert_delete
  AFTER INSERT OR DELETE ON trades
  FOR EACH ROW
  EXECUTE FUNCTION record_trade_status_history();

DROP TRIGGER IF EXISTS trg_trade_status_history_update ON trades;
CREATE TRIGGER trg_trade_status_history_update
  AFTER UPDATE ON trades
  FOR EACH ROW
  WHEN (OLD.overall_status IS DISTINCT FROM NEW.overall_status
        OR OLD.leg1_state IS DISTINCT FROM NEW.leg1_state
        OR OLD.leg2_state IS DISTINCT FROM NEW.leg2_state)
  EXECUTE FUNCTION record_trade_status_history();

ALTER TABLE trades ENABLE ALWAYS TRIGGER trg_trade_status_history_insert_delete;
ALTER TABLE trades ENABLE ALWAYS TRIGGER trg_trade_status_history_update;

-- ── escrow_status_history ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS escrow_status_history (
    id BIGSERIAL PRIMARY KEY,
    escrow_id INTEGER NOT NULL,
    trade_id INTEGER,
    operation VARCHAR(6) NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    old_state VARCHAR(20),
    new_state VARCHAR(20),
    changed_fields JSONB NOT NULL,
    actor TEXT,
    source TEXT,
    db_user TEXT NOT NULL DEFAULT current_user,
    txid BIGINT NOT NULL DEFAULT txid_current(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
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
BEGIN
  INSERT INTO escrow_status_history (
    escrow_id, trade_id, operation, old_state, new_state,
    changed_fields, actor, source
  ) VALUES (
    COALESCE((new_row ->> 'id')::int, (old_row ->> 'id')::int),
    COALESCE((new_row ->> 'trade_id')::int, (old_row ->> 'trade_id')::int),
    TG_OP,
    old_row ->> 'state', new_row ->> 'state',
    status_history_diff(old_row, new_row),
    NULLIF(current_setting('yapbay.actor', true), ''),
    NULLIF(current_setting('yapbay.source', true), '')
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_escrow_status_history_insert_delete ON escrows;
CREATE TRIGGER trg_escrow_status_history_insert_delete
  AFTER INSERT OR DELETE ON escrows
  FOR EACH ROW
  EXECUTE FUNCTION record_escrow_status_history();

DROP TRIGGER IF EXISTS trg_escrow_status_history_update ON escrows;
CREATE TRIGGER trg_escrow_status_history_update
  AFTER UPDATE ON escrows
  FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION record_escrow_status_history();

ALTER TABLE escrows ENABLE ALWAYS TRIGGER trg_escrow_status_history_insert_delete;
ALTER TABLE escrows ENABLE ALWAYS TRIGGER trg_escrow_status_history_update;

-- ── offer_status_history ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS offer_status_history (
    id BIGSERIAL PRIMARY KEY,
    offer_id INTEGER NOT NULL,
    operation VARCHAR(6) NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    changed_fields JSONB NOT NULL,
    actor TEXT,
    source TEXT,
    db_user TEXT NOT NULL DEFAULT current_user,
    txid BIGINT NOT NULL DEFAULT txid_current(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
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
  -- An UPDATE that only bumps updated_at changes nothing worth recording.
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

-- DOWN
DROP TRIGGER IF EXISTS trg_offer_status_history ON offers;
DROP TRIGGER IF EXISTS trg_escrow_status_history_update ON escrows;
DROP TRIGGER IF EXISTS trg_escrow_status_history_insert_delete ON escrows;
DROP TRIGGER IF EXISTS trg_trade_status_history_update ON trades;
DROP TRIGGER IF EXISTS trg_trade_status_history_insert_delete ON trades;
DROP TABLE IF EXISTS offer_status_history;
DROP TABLE IF EXISTS escrow_status_history;
DROP TABLE IF EXISTS trade_status_history;
DROP FUNCTION IF EXISTS record_offer_status_history();
DROP FUNCTION IF EXISTS record_escrow_status_history();
DROP FUNCTION IF EXISTS record_trade_status_history();
DROP FUNCTION IF EXISTS forbid_status_history_mutation();
DROP FUNCTION IF EXISTS status_history_diff(JSONB, JSONB);
