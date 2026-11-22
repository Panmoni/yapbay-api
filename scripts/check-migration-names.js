#!/usr/bin/env node
/**
 * CI gate: fails on a malformed migration filename, a duplicate legacy
 * sequence number or a duplicate timestamp.
 *
 * Usage: node scripts/check-migration-names.js [migrations-dir]
 */
const fs = require('node:fs');
const { findNameProblems, listMigrationFiles } = require('./lib/migrationNames');

const dir = process.argv[2] || 'migrations';
const files = listMigrationFiles(dir);
const { malformed, duplicates } = findNameProblems(files);
// The runner skips dotfiles (its own rollback temp files), so a committed
// dotfile .sql would never run; report it.
malformed.push(...fs.readdirSync(dir).filter((f) => f.startsWith('.') && f.endsWith('.sql')));

for (const name of malformed) {
  console.error(
    `malformed migration name: ${name} (expected YYYYMMDD-HHMMSS-description.sql, or legacy NNNN-YYYY-MM-DD-description.sql)`,
  );
}
for (const { key, files: clashing } of duplicates) {
  console.error(`duplicate migration key ${key}: ${clashing.join(', ')}`);
}

if (malformed.length > 0 || duplicates.length > 0) {
  process.exit(1);
}
console.log(`migration names OK (${files.length} files)`);
