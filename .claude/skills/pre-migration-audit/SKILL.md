---
name: pre-migration-audit
description: Audit a pending yapbay-api migration before anyone applies it — destructive statements, unindexed foreign keys, long locks on large tables, missing schema.sql update — and fix or acknowledge each finding. Use for "audit this migration", "is this migration safe", or after pnpm migration:new.
---

# Pre-migration audit

`scripts/db/pre-migration-audit.ts` scans only the up section (above `-- DOWN`), ignores
comments and quoted text, and exits 1 on any finding.

## Steps

1. **Run it.** With no arguments it audits every timestamped migration added since `main`,
   committed or not:

   ```bash
   pnpm check:pre-migration-audit                  # added since main
   pnpm check:pre-migration-audit --base <ref>     # added since another ref
   pnpm check:pre-migration-audit migrations/<file>.sql
   ```

   The `schema-sync` check always compares `schema.sql` against the base ref, so an
   already-merged migration named by path reports it too. Read that finding only for a
   pending file.

2. **Handle each finding** — the fix comes first; an acknowledgement is for a finding that is
   safe in context:

   | Check | Means | Usual fix |
   |---|---|---|
   | `destructive` | `DROP TABLE/COLUMN/...`, a column type change, `TRUNCATE`, or `DELETE` with no `WHERE` | Split it: add the new shape now, drop the old one a release later. Never on a money or audit table. |
   | `fk-index` | A new foreign key whose columns lead no index, primary key or unique constraint | `CREATE INDEX IF NOT EXISTS ... ON <table>(<fk columns>)` in the same file |
   | `large-table-lock` | A long write-blocking lock on a table in `LARGE_TABLES` | `CREATE INDEX CONCURRENTLY`; `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE CONSTRAINT` in a later migration; a new nullable column instead of a type change |
   | `schema-sync` | The file has DDL but `schema.sql` is unchanged against the base | Write the `schema.sql` diff for George (agents cannot edit it; see the `generate-migration` skill) |

3. **Acknowledge a safe finding** with a reason, on its own line above `-- DOWN`. One line
   covers every finding of that check in the file:

   ```sql
   -- audit-ack: large-table-lock offer_status_history holds under 1k rows today
   ```

   The CI marker `-- breaking-change-ack: <reason>` also accepts the drops and type changes the
   `destructive` check shares with `pnpm check:breaking-migrations`.

4. **Rerun** until it exits 0.

## Proof (matches `.claude/dod.md` § Migrations)

```bash
pnpm check:pre-migration-audit   # exit 0
```

The audit does not run in CI yet. Its tests: `pnpm exec mocha --no-config -r ts-node/register src/tests/preMigrationAudit.unit.test.ts`.
