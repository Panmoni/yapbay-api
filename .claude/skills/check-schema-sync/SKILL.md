---
name: check-schema-sync
description: Prove yapbay-api's schema.sql matches what the migrations build — static audit, breaking-change check and the Postgres drift diff on the local test database. Use for "is schema.sql in sync", "check schema drift", after a migration or a schema.sql edit.
---

# Check schema.sql sync

`schema.sql` bootstraps every fresh database (CI, `scripts/test-db-bootstrap.sh`). It must
equal `schema.sql` plus every migration after `SCHEMA_SQL_SYNCED_THROUGH`
(`scripts/lib/schemaDrift.js`). How the drift check works: `migrations/README.md`
§ "CI schema checks".

## Steps

1. **Static checks — no database:**

   ```bash
   pnpm check:pre-migration-audit     # schema-sync: DDL with no schema.sql change since main
   pnpm check:breaking-migrations
   git diff main -- schema.sql        # the schema.sql side of the change
   ```

2. **Start the local test Postgres** (`docker-compose.test.yml`, port 55432):

   ```bash
   docker compose -f docker-compose.test.yml up -d
   ```

3. **Run the drift check.** It loads `schema.sql` into one scratch database and `schema.sql`
   plus the newer migrations into another, then diffs the two schema-only dumps:

   ```bash
   pnpm check:schema-drift
   ```

   It refuses a non-local server. Point it elsewhere only with `SCHEMA_DRIFT_DB_URL` at
   another local server.

4. **Read a failure:**
   - **A diff hunk** — a migration's change is missing from `schema.sql` (or the reverse). The
     fix is a `schema.sql` change, which George applies (`.claude/hooks/protect-files.sh`
     blocks agent edits): write him the exact diff.
   - **A replay error** — a migration does not re-apply on top of `schema.sql`. Make the
     migration idempotent (`IF NOT EXISTS`) in a new migration; never edit a merged one.

5. **Stop the database** when done: `docker compose -f docker-compose.test.yml down -v`.

Never point any of this at a shared or production database. `pnpm db:health` compares
`schema.sql` to whatever `POSTGRES_URL` resolves to; use it only on the test database.

## Proof (matches `.claude/dod.md` § Migrations)

| Done when | Command |
|---|---|
| `schema.sql` carries the change | `git diff main -- schema.sql` |
| Migrations rebuild exactly `schema.sql` | `pnpm check:schema-drift` |
| No unacknowledged breaking change | `pnpm check:breaking-migrations` |
