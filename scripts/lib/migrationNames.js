/**
 * Migration filename rules, shared by the runner (scripts/migrate.js), the
 * generator (scripts/new-migration.js) and the CI name check
 * (scripts/check-migration-names.js).
 *
 * Two forms are accepted:
 *   legacy       NNNN-YYYY-MM-DD-description.sql   (0000 … 0039, frozen)
 *   timestamped  YYYYMMDD-HHMMSS-description.sql   (UTC, every new migration)
 *
 * Order: every legacy file (by sequence number) runs before every timestamped
 * file (by timestamp). Ordering never touches file contents, so the checksums
 * of applied migrations are unchanged.
 */
const fs = require('node:fs');
const path = require('node:path');

// Legacy names keep the runner's original, permissive description match so
// that no already-applied filename can become "malformed".
const LEGACY_PATTERN = /^(\d{4})-\d{4}-\d{2}-\d{2}-.+\.sql$/;
// The legacy set is frozen. A new NNNN- file would sort before every
// timestamped file on a fresh DB but run after them on prod, so any sequence
// number above this one is malformed.
const LEGACY_MAX = '0039';
const TIMESTAMP_PATTERN = /^(\d{8})-(\d{6})-([a-z0-9]+(?:-[a-z0-9]+)*)\.sql$/;

function isValidUtcTimestamp(date, time) {
  const [y, mo, d] = [date.slice(0, 4), date.slice(4, 6), date.slice(6, 8)].map(Number);
  const [h, mi, s] = [time.slice(0, 2), time.slice(2, 4), time.slice(4, 6)].map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    t.getUTCHours() === h &&
    t.getUTCMinutes() === mi &&
    t.getUTCSeconds() === s
  );
}

/**
 * @returns {{ kind: 'legacy' | 'timestamped', key: string } | null}
 *   key is the collision key: the sequence number or the YYYYMMDD-HHMMSS stamp.
 */
function parseMigrationName(name) {
  const legacy = LEGACY_PATTERN.exec(name);
  if (legacy) {
    return legacy[1] <= LEGACY_MAX ? { kind: 'legacy', key: legacy[1] } : null;
  }
  const stamped = TIMESTAMP_PATTERN.exec(name);
  if (stamped && isValidUtcTimestamp(stamped[1], stamped[2])) {
    return { kind: 'timestamped', key: `${stamped[1]}-${stamped[2]}` };
  }
  return null;
}

// Rank: legacy 0, timestamped 1, malformed 2 (the runner warns on those and
// still lists them, last, as it always has).
function rank(parsed) {
  if (!parsed) {
    return 2;
  }
  return parsed.kind === 'legacy' ? 0 : 1;
}

function compareMigrationNames(a, b) {
  const pa = parseMigrationName(a);
  const pb = parseMigrationName(b);
  const byRank = rank(pa) - rank(pb);
  if (byRank !== 0) {
    return byRank;
  }
  if (pa && pb && pa.key !== pb.key) {
    return pa.key < pb.key ? -1 : 1;
  }
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function sortMigrationNames(names) {
  return [...names].sort(compareMigrationNames);
}

/**
 * @returns {{ malformed: string[], duplicates: { key: string, files: string[] }[] }}
 */
function findNameProblems(names) {
  const malformed = [];
  const byKey = new Map();
  for (const name of names) {
    const parsed = parseMigrationName(name);
    if (!parsed) {
      malformed.push(name);
      continue;
    }
    const k = `${parsed.kind}:${parsed.key}`;
    if (!byKey.has(k)) {
      byKey.set(k, []);
    }
    byKey.get(k).push(name);
  }
  const duplicates = [...byKey.entries()]
    .filter(([, files]) => files.length > 1)
    .map(([k, files]) => ({ key: k.split(':')[1], files }));
  return { malformed, duplicates };
}

/** Lists *.sql migrations in run order. Dotfiles (rollback temp files) are skipped. */
function listMigrationFiles(dir) {
  const files = fs
    .readdirSync(path.resolve(dir))
    .filter((file) => file.endsWith('.sql') && !file.startsWith('.'));
  return sortMigrationNames(files);
}

module.exports = {
  LEGACY_MAX,
  LEGACY_PATTERN,
  TIMESTAMP_PATTERN,
  parseMigrationName,
  compareMigrationNames,
  sortMigrationNames,
  findNameProblems,
  listMigrationFiles,
};
