#!/usr/bin/env node
/**
 * CI gate: fails when a timestamped migration drops, renames or retypes
 * something an older container may still use, or sets a column NOT NULL,
 * without an acknowledgement comment (`-- breaking-change-ack: <reason>`).
 * Rules live in scripts/lib/breakingMigrations.js.
 *
 * Usage: node scripts/check-breaking-migrations.js [migrations-dir]
 */
const fs = require('node:fs');
const path = require('node:path');
const { checkMigration } = require('./lib/breakingMigrations');
const { listMigrationFiles, parseMigrationName } = require('./lib/migrationNames');

const dir = process.argv[2] || 'migrations';
const checked = listMigrationFiles(dir).filter(
  (name) => parseMigrationName(name)?.kind === 'timestamped',
);

let failed = false;
for (const name of checked) {
  const { breaking, acknowledged } = checkMigration(fs.readFileSync(path.join(dir, name), 'utf8'));
  if (breaking.length === 0) {
    continue;
  }
  const lines = breaking.map((b) => `  ${name}:${b.line}: ${b.kind}`).join('\n');
  if (acknowledged) {
    console.log(`acknowledged breaking change in ${name}:\n${lines}`);
  } else {
    failed = true;
    console.error(`unacknowledged breaking change in ${name}:\n${lines}`);
  }
}

if (failed) {
  console.error(
    '\nA running older container still uses what these statements drop, rename or retype.\n' +
      'Split the change (expand now, contract in a later release), or add a comment\n' +
      '  -- breaking-change-ack: <why this is safe during a rolling deploy>\n' +
      'to the migration. See migrations/README.md.',
  );
  process.exit(1);
}
console.log(`breaking-change check OK (${checked.length} timestamped migrations)`);
