#!/usr/bin/env node
/**
 * Records the migrations schema.sql already contains as applied, so a database
 * bootstrapped from schema.sql can then run scripts/migrate.js.
 *
 * Without it migrate.js refuses to run: it finds the core tables but an empty
 * migrations table, and stops with "ANOMALY DETECTED" rather than re-run every
 * migration on top of the schema.
 *
 * schema.sql contains every migration up to SCHEMA_SQL_SYNCED_THROUGH
 * (scripts/lib/schemaDrift.js). Later migrations stay unrecorded: migrate.js
 * applies them, and the drift check proves they re-apply cleanly on top of
 * schema.sql.
 *
 * Usage: node scripts/register-schema-migrations.js <database-url>
 * Refuses any database that is not on this machine or whose name does not end
 * in _test.
 */
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { listMigrationFiles } = require('./lib/migrationNames');
const { assertLocalUrl, migrationsThroughBaseline } = require('./lib/schemaDrift');

const migrationsDir = path.resolve(__dirname, '..', 'migrations');

function sqlLiteral(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * @returns {string} INSERT recording each file with the checksum migrate.js
 * would record. applied_at rises by a millisecond per file, in run order:
 * scripts/db/migration-health-check.js reads the table ORDER BY applied_at,
 * and one NOW() for every row would leave that order undefined.
 */
function buildInsert(files, dir = migrationsDir) {
  const rows = files.map((file, i) => {
    const checksum = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(dir, file), 'utf8'))
      .digest('hex');
    return `(${sqlLiteral(file)}, ${sqlLiteral(checksum)}, 'schema.sql', NOW() + INTERVAL '${i} milliseconds')`;
  });
  return (
    'INSERT INTO migrations (filename, checksum, environment, applied_at) VALUES\n' +
    `${rows.join(',\n')}\n` +
    'ON CONFLICT (filename) DO NOTHING;\n'
  );
}

/** Throws unless the URL names a _test database on this machine. */
function assertLocalTestDb(url) {
  assertLocalUrl(url);
  const parsed = new URL(url);
  // libpq lets a dbname parameter override the database named in the path.
  if (parsed.searchParams.has('dbname')) {
    throw new Error('refusing a database URL with a "dbname" parameter');
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!dbName.endsWith('_test')) {
    throw new Error(`refusing database "${dbName}": the name must end in _test`);
  }
}

function main() {
  const url = process.argv[2];
  if (!url) {
    console.error('usage: register-schema-migrations.js <database-url>');
    process.exit(2);
  }
  try {
    assertLocalTestDb(url);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const files = migrationsThroughBaseline(listMigrationFiles(migrationsDir));
  execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1'], {
    input: buildInsert(files),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  console.log(`registered ${files.length} migrations contained in schema.sql`);
}

if (require.main === module) {
  main();
}

module.exports = { assertLocalTestDb, buildInsert };
