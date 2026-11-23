---
name: generate-migration
description: Add a database migration to yapbay-api — generator, idempotent SQL, name check, pre-migration audit, schema.sql diff, test-DB replay. Use for "add a migration", "new column/table/index", "change the schema". Never applies a migration to a shared or production database.
---

# Generate a migration

Rules this skill follows: `.claude/rules/database-migrations.md` (agent rules) and
`migrations/README.md` (naming, breaking-change check, drift check).

## Steps

1. **Create the file with the generator** — never hand-pick a name:

   ```bash
   pnpm migration:new add trade notes
   # → migrations/YYYYMMDD-HHMMSS-add-trade-notes.sql, with a header template
   ```

2. **Write the SQL** above any `-- DOWN` marker:
   - `IF NOT EXISTS` / `IF EXISTS` on every create, alter and drop, so a rerun is a no-op.
   - Amounts are `DECIMAL`; never `FLOAT`/`REAL`/`DOUBLE`.
   - Index every new foreign key column in the same file.
   - On an existing large or hot table (`LARGE_TABLES` in `scripts/db/pre-migration-audit.ts`),
     use `CREATE INDEX CONCURRENTLY` and add constraints `NOT VALID`, then `VALIDATE` them
     in a later migration. The runner applies files with `psql -f`, outside a transaction,
     so `CONCURRENTLY` works there.
   - Never drop, truncate or bulk-delete rows of a money or audit table.
   - Add a `-- DOWN` section only when it loses no data.
   - Never insert into the `migrations` table.

3. **Check the name and the content:**

   ```bash
   pnpm check:migrations
   pnpm check:breaking-migrations
   pnpm check:pre-migration-audit
   ```

   A finding from the audit: run the `pre-migration-audit` skill.

4. **Write the matching `schema.sql` change.** `schema.sql` bootstraps every fresh database,
   so it must carry the same change. `.claude/hooks/protect-files.sh` blocks agent edits to it:
   write the exact unified diff for `schema.sql` into your summary and ask George to apply it.
   Until he does, the audit's `schema-sync` finding stays open.

5. **Replay on the local test database, twice** (proves the file applies and is idempotent).
   Set up the `docker-compose.test.yml` Postgres as in `CLAUDE.md` § "Test locally", then:

   ```bash
   scripts/test-db-bootstrap.sh
   scripts/test-db-bootstrap.sh
   ```

   `scripts/migrate.js` has no test-DB guard: never run `pnpm migrate` here.
   If the runner refuses a fresh database with `ANOMALY DETECTED: … migrations table is
   MISSING`, that is the bootstrap itself (`schema.sql` creates no `migrations` table), not
   your file. Prove the file instead by applying it twice to the test database with
   `psql <test-url> -v ON_ERROR_STOP=1 -f <file>`. That also runs any `-- DOWN` section,
   which the runner never does, so leave `-- DOWN` out of the copy you apply.

6. **Once `schema.sql` carries the change**, run the `check-schema-sync` skill.

## Proof (matches `.claude/dod.md` § Migrations)

| Done when | Command |
|---|---|
| Name is valid and unique | `pnpm check:migrations` |
| Audit is clean or every finding is acknowledged | `pnpm check:pre-migration-audit` |
| Applies to a fresh test DB twice | `scripts/test-db-bootstrap.sh`, run two times |
| `schema.sql` carries the same change | `git diff main -- schema.sql` |

Production and shared databases are George's. Add the file and stop.
