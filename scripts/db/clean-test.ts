/**
 * Empties the test database: truncates every public table except the
 * reference and bookkeeping tables in KEEP, and restarts their id sequences.
 *
 * Refuses to run unless POSTGRES_URL names a *_test database
 * (scripts/lib/requireTestDb.ts; YAPBAY_TEST_DB_OVERRIDE is not honoured).
 *
 * The status history tables block TRUNCATE with ENABLE ALWAYS statement
 * triggers. Inside the one transaction this script runs, it disables every
 * TRUNCATE trigger on the target tables, truncates, and restores each trigger
 * to its exact prior mode (ALWAYS / REPLICA / ORIGIN). If any step fails the
 * transaction rolls back, triggers included. Row-level immutability triggers
 * do not fire on TRUNCATE, so they are left alone.
 *
 * This is a deliberate, test-only exception to the "never truncate money and
 * audit tables" rule in .claude/rules/database-migrations.md: a *_test
 * database holds only fixture rows, and the guard above refuses anything else.
 *
 *   pnpm db:clean:test
 */
import '../lib/requireTestDb';
import pool from '../../src/db';

// Reference data and migration bookkeeping that schema.sql and the
// migrations own; tests and the seed script read them but never write them.
const KEEP = new Set(['networks', 'migrations', 'schema_migrations']);

// pg_trigger.tgtype bit for TRUNCATE triggers (TRIGGER_TYPE_TRUNCATE).
const TRUNCATE_BIT = 32;

const RESTORE_CLAUSE: Record<string, string> = {
  A: 'ENABLE ALWAYS TRIGGER',
  R: 'ENABLE REPLICA TRIGGER',
  O: 'ENABLE TRIGGER',
};

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function main(): Promise<void> {
  const client = await pool.connect();
  let failed: Error | undefined;
  try {
    await client.query('BEGIN');

    const tables = (
      await client.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
      )
    ).rows
      .map((r) => r.tablename)
      .filter((t) => !KEEP.has(t));

    if (tables.length === 0) {
      await client.query('ROLLBACK');
      console.log('clean-test: no tables to clean');
      return;
    }

    const triggers = (
      await client.query<{ table: string; name: string; enabled: string }>(
        `SELECT c.relname AS table, t.tgname AS name, t.tgenabled AS enabled
           FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND NOT t.tgisinternal
            AND (t.tgtype & $1) <> 0
            AND t.tgenabled <> 'D'
            AND c.relname = ANY($2)`,
        [TRUNCATE_BIT, tables],
      )
    ).rows;

    for (const trg of triggers) {
      await client.query(`ALTER TABLE ${ident(trg.table)} DISABLE TRIGGER ${ident(trg.name)}`);
    }

    await client.query(`TRUNCATE ${tables.map(ident).join(', ')} RESTART IDENTITY CASCADE`);

    for (const trg of triggers) {
      const clause = RESTORE_CLAUSE[trg.enabled];
      if (!clause) {
        throw new Error(`unknown tgenabled '${trg.enabled}' on ${trg.table}.${trg.name}`);
      }
      await client.query(`ALTER TABLE ${ident(trg.table)} ${clause} ${ident(trg.name)}`);
    }

    await client.query('COMMIT');
    console.log(`clean-test: truncated ${tables.length} tables (kept ${[...KEEP].join(', ')})`);
  } catch (err) {
    failed = err instanceof Error ? err : new Error(String(err));
    // Keep the original error if the connection is already gone.
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release(failed);
  }
}

main()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error('clean-test: failed:', err instanceof Error ? err.message : err);
    await pool.end();
    process.exit(1);
  });
