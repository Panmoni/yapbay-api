# Database Migrations

This directory contains SQL migration files that modify the database schema.

## Naming Convention

New migrations use a **UTC timestamp** prefix. Two branches written in parallel
cannot pick the same name, unlike the old sequence numbers.

```
YYYYMMDD-HHMMSS-short-description.sql
```

Create one with the generator, from the repo root:

```bash
pnpm migration:new add trade notes
# → migrations/20261122-143005-add-trade-notes.sql, with a header template
```

### Legacy files

Files `0000` … `0039` keep their original `NNNN-YYYY-MM-DD-short-description.sql`
names. Never rename them: the runner tracks applied migrations by filename and
checksum. The set is frozen: CI rejects any `NNNN-` file numbered above `0039`.

### Rules
- **Timestamp** is UTC (`YYYYMMDD-HHMMSS`); the generator writes it
- **Description** uses lowercase letters and digits separated by hyphens
- **Order:** every legacy `NNNN-` file runs first, by number; then every
  timestamped file runs, by timestamp
- **CI** (`pnpm check:migrations`) fails on a malformed name, a duplicate
  sequence number or a duplicate timestamp

## Migration Guidelines

1. **Use `IF NOT EXISTS` / `IF EXISTS`** for all DDL to make migrations idempotent
2. **Use parameterized values** — never interpolate user data into SQL strings
3. **Test migrations** on a development database before applying to production
4. **Do NOT self-register** in the `migrations` table — the runner handles tracking
5. **Update `schema.sql`** in the same change, so it matches the migrated schema
6. **Acknowledge breaking changes** — see below

## CI schema checks

`pnpm check:schema` runs both checks locally. The drift check needs the
`docker-compose.test.yml` Postgres (or any local server in `SCHEMA_DRIFT_DB_URL`).

### Breaking-change check (`pnpm check:breaking-migrations`)

During a rolling deploy the old container keeps serving while the new one
migrates. Above its `-- DOWN` marker, a timestamped migration fails the check
when it:

- drops a column (`DROP [COLUMN]` in an `ALTER [FOREIGN] TABLE`, or a type
  attribute), a table, a view, a function, a type, a schema, a sequence or a
  domain
- renames anything (`RENAME`)
- changes a column type (`ALTER [COLUMN] … TYPE`; a static scan cannot tell
  widening from narrowing, so every type change counts)
- sets anything `NOT NULL`

Comments and quoted text do not count, except inside a function body or `DO`
block, which is scanned as code. A `DROP FUNCTION IF EXISTS` before a
`CREATE FUNCTION` with a new signature counts too: acknowledge it. The check
does not catch every hazard (an `ADD COLUMN … NOT NULL` with no default also
breaks old inserts), so review still matters. If the change is safe, say why
in a comment on its own line above `-- DOWN`. One acknowledgement covers the
whole file:

```sql
-- breaking-change-ack: no released code reads accounts.legacy_flag since v1.4
ALTER TABLE accounts DROP COLUMN IF EXISTS legacy_flag;
```

Otherwise split it: add the new shape now, and drop the old one in a later
release, once no running container reads it.

### schema.sql drift check (`pnpm check:schema-drift`)

The check loads `schema.sql` into one empty database, and `schema.sql` plus
every migration after `SCHEMA_SQL_SYNCED_THROUGH` (in
`scripts/lib/schemaDrift.js`) into a second one. It diffs the two schema-only
dumps; column order inside a table does not count. It fails when:

- a migration's change is missing from `schema.sql` (the diff shows it), or
- a migration does not re-apply cleanly on top of `schema.sql` (not idempotent,
  or it depends on something `schema.sql` lacks).

The legacy migrations cannot replay from an empty database, so the check starts
after the baseline instead. It cannot see a `schema.sql` change that has no
migration; review catches that.

### Bootstrapping a test database from schema.sql

`scripts/test-db-bootstrap.sh` (used locally, by CI and by the nightly run)
loads `schema.sql`, then `scripts/register-schema-migrations.js` records every
migration up to `SCHEMA_SQL_SYNCED_THROUGH` as applied, then
`scripts/migrate.js` runs the later ones. Without the middle step migrate.js
finds the core tables beside an empty migrations table and stops with
"ANOMALY DETECTED". The register script refuses any database that is not
local or whose name does not end in `_test`.

`schema.sql` holds the production schema as of the baseline (checked against
a read-only production dump for PAN-525), not a replay of each migration. The
legacy numbering was remapped (0032), so replaying 0000–0039 in file order
undoes later fixes. Production, and so `schema.sql`, keeps the later state in
these places:

- `enforce_trade_deadlines()` allows RELEASED, COMPLETED and CANCELLED legs
  past a deadline (0006), not the stricter 0014 body.
- `divvi_referrals` is absent (dropped by 0003, created by 0027).
- `contract_events` keeps its `update_contract_events_updated_at` trigger,
  which a replayed 0012 (it recreates the table) would lose.
- `disputes` has no `arbitrator_address`, so 0029's last statement does not
  apply to it.

### Optional Down Migration (Rollback)

To make a migration reversible, add a `-- DOWN` marker followed by the rollback SQL:

```sql
-- Migration: Add nickname field to accounts table

ALTER TABLE accounts
ADD COLUMN IF NOT EXISTS nickname VARCHAR(255);

-- DOWN
ALTER TABLE accounts DROP COLUMN IF EXISTS nickname;
```

The migration runner only executes SQL **above** the `-- DOWN` marker during normal runs.
To roll back:

```bash
npm run migrate:rollback -- 20261122-143005-add-nickname.sql
```

## Running Migrations

```bash
# Apply pending migrations
npm run migrate

# Check status
npm run migrate:status

# Dry run (show what would happen)
npm run migrate:dry-run

# Verify migration records and schema state (read-only)
npm run migrate:verify

# Create backup only
npm run migrate:backup

# Roll back a specific migration
npm run migrate:rollback -- <filename.sql>

# Health check (verifies schema matches migration expectations)
npm run migrate:health

# Full database health check (compares schema.sql to live DB)
npm run db:health
npm run db:health:verbose

# Pre-deployment gate (all checks)
npm run deploy:check
```

## Migrations Table

The `migrations` table tracks applied migrations:

```sql
CREATE TABLE migrations (
  id SERIAL PRIMARY KEY,
  filename VARCHAR(255) UNIQUE NOT NULL,
  checksum VARCHAR(64),           -- SHA-256 hash
  execution_time_ms INTEGER,
  environment VARCHAR(20),
  applied_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW()
);
```

## Concurrency Protection

The migration runner acquires a PostgreSQL advisory lock before running. If another
migration process is already running against the same database, the runner will fail
immediately with a clear message rather than risk concurrent schema modifications.

## Structured Logging (JSONL)

Every migration run emits structured JSON log entries to `logs/migration.jsonl` (git-ignored).
Use this log for forensic investigation if migration records or schema changes disappear unexpectedly.
