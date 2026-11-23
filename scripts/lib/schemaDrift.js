/**
 * Helpers for the schema.sql drift check (scripts/check-schema-drift.js).
 *
 * The check builds two databases from empty:
 *   snapshot  schema.sql
 *   migrated  schema.sql, then every migration after SCHEMA_SQL_SYNCED_THROUGH
 * and diffs their normalized `pg_dump --schema-only` output. A migration whose
 * change is not also in schema.sql makes the two differ. A migration that is
 * in schema.sql must re-apply cleanly on top of it, which the idempotency
 * rule in migrations/README.md already requires.
 *
 * The legacy migrations cannot run from an empty database (0000 alters tables
 * only schema.sql creates) and most cannot re-run on top of schema.sql, so the
 * check starts after a baseline instead of replaying the whole history.
 */
const { compareMigrationNames } = require('./migrationNames');

// The last migration the check does not replay. Every migration after it must
// be reflected in schema.sql. Never move it forward to make drift pass: fold
// the migration into schema.sql instead.
// The bootstrap path also records every migration up to here as applied
// (scripts/register-schema-migrations.js), so schema.sql must contain them all.
const SCHEMA_SQL_SYNCED_THROUGH = '20261123-132523-add-status-history-tables.sql';

/**
 * @param {string[]} files migration filenames
 * @returns {string[]} files after the baseline, in run order
 */
function migrationsAfterBaseline(files, baseline = SCHEMA_SQL_SYNCED_THROUGH) {
  if (!files.includes(baseline)) {
    // Fail closed: a renamed or deleted baseline would otherwise skip nothing
    // or everything without anyone noticing.
    throw new Error(`baseline migration ${baseline} not found in migrations/`);
  }
  return files.filter((f) => compareMigrationNames(f, baseline) > 0).sort(compareMigrationNames);
}

/**
 * The migrations schema.sql already contains: the baseline and everything
 * before it. scripts/register-schema-migrations.js records these as applied
 * after schema.sql bootstraps a database, so migrate.js runs only the rest.
 *
 * @param {string[]} files migration filenames
 * @returns {string[]} files up to and including the baseline, in run order
 */
function migrationsThroughBaseline(files, baseline = SCHEMA_SQL_SYNCED_THROUGH) {
  const after = new Set(migrationsAfterBaseline(files, baseline));
  return files.filter((f) => !after.has(f)).sort(compareMigrationNames);
}

const DROPPED_LINE = [
  /^\\(un)?restrict\b/, // pg_dump 17.6+/18 session keys, random per dump
  /^--/,
  /^SET /,
  /^SELECT pg_catalog\.set_config\(/,
  /^\s*$/,
];

/**
 * Normalizes `pg_dump --schema-only` output so that two equal schemas compare
 * equal: drops comments, session settings and blank lines, and sorts the body
 * of each CREATE TABLE, since a column added by ALTER TABLE lands last while
 * schema.sql may list it anywhere.
 */
function normalizeDump(text) {
  const out = [];
  let tableBody = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (DROPPED_LINE.some((re) => re.test(line))) {
      continue;
    }
    if (tableBody) {
      if (/^\)/.test(line)) {
        out.push(...tableBody.sort(), line);
        tableBody = null;
      } else {
        tableBody.push(line.replace(/,$/, ''));
      }
      continue;
    }
    out.push(line);
    if (/^CREATE (UNLOGGED )?TABLE .* \($/.test(line)) {
      tableBody = [];
    }
  }
  if (tableBody) {
    out.push(...tableBody);
  }
  return `${out.join('\n')}\n`;
}

/** Throws unless the URL points at this machine: the check creates and drops databases. */
function assertLocalUrl(url) {
  const parsed = new URL(url);
  // libpq lets these query parameters override the host in the URL.
  for (const param of ['host', 'hostaddr', 'service']) {
    if (parsed.searchParams.has(param)) {
      throw new Error(`refusing a database URL with a "${param}" parameter`);
    }
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error(`refusing to create databases on non-local host "${host}"`);
  }
}

function databaseUrl(baseUrl, dbName) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

module.exports = {
  SCHEMA_SQL_SYNCED_THROUGH,
  migrationsAfterBaseline,
  migrationsThroughBaseline,
  normalizeDump,
  assertLocalUrl,
  databaseUrl,
};
