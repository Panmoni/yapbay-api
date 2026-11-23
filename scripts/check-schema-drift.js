#!/usr/bin/env node
/**
 * CI gate: fails when schema.sql and the migrations disagree.
 *
 * Builds two throwaway databases on a LOCAL Postgres server — one from
 * schema.sql, one from schema.sql plus every migration after
 * SCHEMA_SQL_SYNCED_THROUGH — then diffs their normalized schema-only dumps.
 * See scripts/lib/schemaDrift.js for why it starts at a baseline.
 *
 * Usage: node scripts/check-schema-drift.js
 *   SCHEMA_DRIFT_DB_URL  any database on the server to connect through
 *                        (default: the docker-compose.test.yml Postgres)
 *
 * Exit codes: 0 in sync, 1 drift, 2 could not check (setup failed).
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { upSection } = require('./lib/breakingMigrations');
const { listMigrationFiles } = require('./lib/migrationNames');
const {
  SCHEMA_SQL_SYNCED_THROUGH,
  assertLocalUrl,
  databaseUrl,
  migrationsAfterBaseline,
  normalizeDump,
} = require('./lib/schemaDrift');

const repoRoot = path.resolve(__dirname, '..');
const adminUrl =
  process.env.SCHEMA_DRIFT_DB_URL || 'postgres://yapbay:yapbay@127.0.0.1:55432/yapbay_test';
const migrationsDir = path.join(repoRoot, 'migrations');
const schemaFile = path.join(repoRoot, 'schema.sql');

// Names end in _test so nothing mistakes them for a real database.
const dbNames = {
  snapshot: `schema_drift_${process.pid}_snapshot_test`,
  migrated: `schema_drift_${process.pid}_migrated_test`,
};

function run(cmd, args, input) {
  return execFileSync(cmd, args, {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function stderrOf(error) {
  return (error.stderr || error.message || '').toString().trim();
}

function psql(url, args, input) {
  return run('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...args], input);
}

function dumpSchema(url) {
  return normalizeDump(run('pg_dump', ['--schema-only', '--no-owner', '--no-privileges', url]));
}

function dropDatabases() {
  for (const name of Object.values(dbNames)) {
    try {
      psql(adminUrl, ['-c', `DROP DATABASE IF EXISTS ${name}`]);
    } catch (error) {
      console.error(`warning: could not drop ${name}: ${stderrOf(error)}`);
    }
  }
}

/** @returns {string | null} the unified diff, or null when in sync */
function check() {
  const pending = migrationsAfterBaseline(listMigrationFiles(migrationsDir));
  const urls = {};
  for (const [role, name] of Object.entries(dbNames)) {
    urls[role] = databaseUrl(adminUrl, name);
    try {
      psql(adminUrl, ['-c', `DROP DATABASE IF EXISTS ${name}`]);
      psql(adminUrl, ['-c', `CREATE DATABASE ${name}`]);
    } catch (error) {
      throw new Error(`cannot create ${name}: ${stderrOf(error)}`);
    }
    try {
      psql(urls[role], ['-f', schemaFile]);
    } catch (error) {
      // schema.sql itself is broken: that is a real failure, not setup.
      return `schema.sql does not apply to an empty database:\n${stderrOf(error)}`;
    }
  }

  for (const file of pending) {
    const sql = upSection(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    try {
      psql(urls.migrated, [], sql);
    } catch (error) {
      return (
        `migration ${file} fails on top of schema.sql:\n${stderrOf(error)}\n\n` +
        'Every migration must be reflected in schema.sql and re-apply cleanly on top of it\n' +
        '(IF NOT EXISTS / IF EXISTS on every statement).'
      );
    }
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-drift-'));
  try {
    const snapshotFile = path.join(tmp, 'schema.sql.dump');
    const migratedFile = path.join(tmp, 'migrated.dump');
    fs.writeFileSync(snapshotFile, dumpSchema(urls.snapshot));
    fs.writeFileSync(migratedFile, dumpSchema(urls.migrated));
    try {
      run('diff', ['-u', snapshotFile, migratedFile]);
      console.log(
        `schema.sql in sync with migrations (${pending.length} replayed after ${SCHEMA_SQL_SYNCED_THROUGH})`,
      );
      return null;
    } catch (error) {
      if (error.status === 1) {
        return (
          'schema.sql differs from schema.sql + migrations ' +
          `(- schema.sql only, + after replaying ${pending.join(', ')}):\n${error.stdout}`
        );
      }
      throw error;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Refuse before anything connects: the cleanup below drops databases too.
try {
  assertLocalUrl(adminUrl);
} catch (error) {
  console.error(`schema drift check could not run: ${error.message}`);
  process.exit(2);
}

let exitCode = 0;
try {
  const drift = check();
  if (drift) {
    console.error(drift);
    console.error(
      '\nFold the migration into schema.sql in the same change. See migrations/README.md.',
    );
    exitCode = 1;
  }
} catch (error) {
  // Could not verify is never reported as in sync.
  console.error(`schema drift check could not run: ${error.message}`);
  exitCode = 2;
} finally {
  dropDatabases();
}
process.exit(exitCode);
