#!/usr/bin/env node
/**
 * Creates migrations/YYYYMMDD-HHMMSS-description.sql (UTC) from a header
 * template. Run from the repo root.
 *
 * Usage: pnpm migration:new <description words>
 */
const fs = require('node:fs');
const path = require('node:path');
const { findNameProblems, listMigrationFiles } = require('./lib/migrationNames');

// Whitespace collapsed so a newline in the argument cannot escape the header comment.
const description = process.argv.slice(2).join(' ').replace(/\s+/g, ' ').trim();
const slug = description
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '');

if (!slug) {
  console.error('Usage: pnpm migration:new <description words>');
  process.exit(1);
}

const now = new Date();
const stamp = now
  .toISOString()
  .replace(/\.\d{3}Z$/, '')
  .replace(/[-:]/g, '')
  .replace('T', '-');
const filename = `${stamp}-${slug}.sql`;
const dir = path.resolve('migrations');

const { duplicates } = findNameProblems([...listMigrationFiles(dir), filename]);
if (duplicates.length > 0) {
  console.error(`A migration with timestamp ${stamp} already exists; wait a second and retry.`);
  process.exit(1);
}

const header = `-- Migration: ${description}
-- Created: ${now.toISOString()}
--
-- Use IF NOT EXISTS / IF EXISTS so the migration is idempotent.
-- Do not insert into the migrations table; the runner records it.

`;

const filePath = path.join(dir, filename);
fs.writeFileSync(filePath, header, { flag: 'wx' });
console.log(path.relative(process.cwd(), filePath));
