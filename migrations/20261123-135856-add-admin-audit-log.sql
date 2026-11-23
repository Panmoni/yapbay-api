-- Migration: add admin audit log
-- Created: 2026-11-23T13:58:56.909Z
--
-- Use IF NOT EXISTS / IF EXISTS so the migration is idempotent.
-- Do not insert into the migrations table; the runner records it.

-- Append-only record of every admin write: which admin did what, to which
-- row, and what the row looked like before and after.
--
-- The status history tables (20261123-132523) record that a trade, escrow or
-- offer changed. This table records the admin decision behind a change, and
-- admin writes to tables that have no history trigger.
--
-- Written only by src/services/adminAudit.ts (runAdminWrite), in the same
-- transaction as the admin write: a write that rolls back leaves no entry,
-- and a write that commits always has one.
--
-- Columns:
--   actor_id     the admin's JWT subject (the admin username)
--   action       what the admin did, e.g. 'trade.update_bank'
--   target_type  the kind of row changed, e.g. 'trade'
--   target_id    its key, as text (trade ids, network ids, IP addresses)
--   before       the row before the write, NULL for a create
--   after        the row after the write, NULL for a delete
--   request_id   the X-Request-Id of the HTTP request, for log correlation
--   db_user, txid  session_user and the transaction id, always set
--
-- Append-only, and how far that holds: BEFORE UPDATE/DELETE/TRUNCATE
-- triggers raise YB002 (DETAIL append_only_audit) for every role. They are
-- ENABLE ALWAYS, so they still fire under session_replication_role =
-- 'replica'. The table owner or a superuser can still disable or drop the
-- triggers, or drop the table; this does not defend against that role.
--
-- No foreign key to the target row: the entry must outlive a deleted target.
--
-- Idempotent: CI applies schema.sql and then runs every migration, and
-- schema.sql is to carry this same block.
--
-- No DOWN section: rolling back would drop the table, and with it audit data
-- (.claude/rules/database-migrations.md).

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS admin_audit_log (
    id BIGSERIAL PRIMARY KEY,
    actor_id TEXT NOT NULL CHECK (actor_id <> ''),
    action TEXT NOT NULL CHECK (action <> ''),
    target_type TEXT NOT NULL CHECK (target_type <> ''),
    target_id TEXT NOT NULL CHECK (target_id <> ''),
    before JSONB,
    after JSONB,
    request_id TEXT,
    db_user TEXT NOT NULL DEFAULT session_user,
    txid BIGINT NOT NULL DEFAULT txid_current(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
    CHECK (before IS NOT NULL OR after IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_target
    ON admin_audit_log(target_type, target_id, id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_actor
    ON admin_audit_log(actor_id, id);

CREATE OR REPLACE FUNCTION forbid_admin_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only, % forbidden', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'YB002', DETAIL = 'append_only_audit';
END;
$$;

DROP TRIGGER IF EXISTS admin_audit_log_no_update_delete ON admin_audit_log;
CREATE TRIGGER admin_audit_log_no_update_delete
    BEFORE UPDATE OR DELETE ON admin_audit_log
    FOR EACH ROW EXECUTE FUNCTION forbid_admin_audit_log_mutation();
ALTER TABLE admin_audit_log ENABLE ALWAYS TRIGGER admin_audit_log_no_update_delete;

DROP TRIGGER IF EXISTS admin_audit_log_no_truncate ON admin_audit_log;
CREATE TRIGGER admin_audit_log_no_truncate
    BEFORE TRUNCATE ON admin_audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION forbid_admin_audit_log_mutation();
ALTER TABLE admin_audit_log ENABLE ALWAYS TRIGGER admin_audit_log_no_truncate;

COMMENT ON TABLE admin_audit_log IS
'Append-only record of every admin write, written in the same transaction as the write by src/services/adminAudit.ts.';

COMMIT;
