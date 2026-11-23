---
paths:
  - "migrations/**"
  - "schema.sql"
---

# Database migrations

Naming, ordering and runner commands live in `migrations/README.md`; the deploy protocol lives
in `docs/migrations/MIGRATION_POLICY.md`. This rule adds what an agent must do.

## Writing a migration

- **Create it with the generator:** `pnpm migration:new <words>`. It writes a UTC-timestamped
  file (`YYYYMMDD-HHMMSS-slug.sql`) with the header template. Never hand-pick a name.
- **Never add a `NNNN-` file.** The legacy set `0000`–`0039` is frozen and
  `pnpm check:migrations` fails on anything above `0039`.
- **Append-only.** Never edit, rename or delete an existing migration — the runner tracks
  applied files by name and checksum. Fix a mistake with a new migration.
  `.claude/hooks/protect-files.sh` blocks edits to existing files.
- **Idempotent DDL.** `IF NOT EXISTS` / `IF EXISTS` on every create, alter and drop, so a rerun
  is a no-op.
- **No self-registration.** Never insert into the `migrations` table; the runner does it.
- **Add a `-- DOWN` section** when the change can be reversed without losing data. Leave it out
  rather than write a down migration that drops audit data.

## Money and audit tables

`trades`, `escrows`, `transactions`, `contract_events`, `contract_auto_cancellations`,
`trade_cancellations`, `disputes`, `dispute_evidence`, `dispute_resolutions`,
`idempotency_records`, `trade_status_history`, `escrow_status_history`,
`offer_status_history` and `admin_audit_log` hold the money trail.

- **Never drop, truncate or bulk-delete** their rows, and never add a TTL or pruning job.
- **Never weaken the immutability triggers** on finalized rows (migrations 0037–0038) without
  an explicit ruling from George.
- **Amount columns are `DECIMAL`**, never `FLOAT`/`REAL`/`DOUBLE`. Address columns must fit
  Solana addresses (see 0028–0031).
- **Backfills** run in the same migration as the column they fill, in bounded batches, and
  log what changed. A data fix that touches money rows needs a runbook note in
  `docs/runbooks/`.

## Keeping `schema.sql` in sync

`schema.sql` is the full schema that bootstraps a fresh database (CI and
`scripts/test-db-bootstrap.sh` apply it before the migrations). Every migration needs the
matching `schema.sql` change. The protect-files hook blocks agent edits to `schema.sql`, so
write the exact diff in your summary and ask George to apply it.

## Running migrations

- **Production and shared databases are George's.** Never run `pnpm migrate` (or any
  `migrate:*` write) against them. Add the file and stop; the deploy protocol runs it.
- **Local test DB only** for verification: `scripts/test-db-bootstrap.sh` against the
  `docker-compose.test.yml` Postgres. `scripts/migrate.js` has no test-DB guard — it migrates
  whatever `POSTGRES_URL` resolves to (shell first, then `.env.local`, then `.env`) — so check the target is a
  `*_test` database before running it.
- **Check names before committing:** `pnpm check:migrations`.
- **Audit before committing:** `pnpm check:pre-migration-audit` (the `pre-migration-audit`
  skill explains each finding).
