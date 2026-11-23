/**
 * Breaking-change rules for migrations, shared by the CI check
 * (scripts/check-breaking-migrations.js) and its tests.
 *
 * During a rolling deploy the old container keeps serving while the new one
 * migrates. A migration that drops or renames something the old code reads,
 * or changes a column's type, breaks the old container. Such a migration must
 * say so with an acknowledgement comment:
 *
 *   -- breaking-change-ack: <why this is safe, or how the deploy handles it>
 *
 * Only timestamped migrations are checked: the legacy NNNN- set is frozen and
 * already applied everywhere.
 */
// Same marker scripts/migrate.js splits on.
const DOWN_MARKER_REGEX = /^-- DOWN\b/m;

const ACK_PATTERN = /^[ \t]*--[ \t]*breaking-change-ack:[ \t]*\S/im;

const RULES = [
  { kind: 'DROP COLUMN', pattern: /\bDROP\s+COLUMN\b/gi },
  { kind: 'DROP TABLE', pattern: /\bDROP\s+TABLE\b/gi },
  { kind: 'RENAME', pattern: /\bRENAME\b/gi },
  // Postgres cannot tell a widening from a narrowing without the old type,
  // and neither can a static scan, so every column type change counts.
  {
    kind: 'column type change (possible narrowing)',
    pattern: /\bALTER\s+COLUMN\s+(?:"[^"]+"|\S+)\s+(?:SET\s+DATA\s+)?TYPE\b/gi,
  },
];

/**
 * Blanks out comments and quoted text while keeping every newline, so match
 * offsets still map to the right line. Handles '...' strings (with ''), "..."
 * identifiers, -- line comments and nested block comments. Dollar-quoted
 * bodies stay as code: a DROP inside a function body still runs.
 */
function blankCommentsAndStrings(sql) {
  let out = '';
  let i = 0;
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      out += blank(sql.slice(i, stop));
      i = stop;
    } else if (two === '/*') {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (sql.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      out += blank(sql.slice(i, j));
      i = j;
    } else if (sql[i] === "'" || sql[i] === '"') {
      const q = sql[i];
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === q && sql[j + 1] === q) {
          j += 2;
        } else if (sql[j] === q) {
          j++;
          break;
        } else {
          j++;
        }
      }
      // Keep identifiers' text out of the rules too: "rename" as a column
      // name is not a RENAME.
      out += q + blank(sql.slice(i + 1, j - 1)) + (j - 1 > i ? q : '');
      i = j;
    } else {
      out += sql[i];
      i++;
    }
  }
  return out;
}

/** The part of a migration the runner executes: everything above `-- DOWN`. */
function upSection(sql) {
  const m = sql.match(DOWN_MARKER_REGEX);
  return m ? sql.slice(0, m.index) : sql;
}

/**
 * @returns {{ kind: string, line: number }[]} breaking statements in the up section
 */
function findBreakingChanges(sql) {
  const code = blankCommentsAndStrings(upSection(sql));
  const found = [];
  for (const { kind, pattern } of RULES) {
    for (const m of code.matchAll(pattern)) {
      found.push({ kind, line: code.slice(0, m.index).split('\n').length });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

function hasAck(sql) {
  return ACK_PATTERN.test(sql);
}

/**
 * @returns {{ breaking: {kind: string, line: number}[], acknowledged: boolean }}
 */
function checkMigration(sql) {
  return { breaking: findBreakingChanges(sql), acknowledged: hasAck(sql) };
}

module.exports = {
  ACK_PATTERN,
  DOWN_MARKER_REGEX,
  blankCommentsAndStrings,
  upSection,
  findBreakingChanges,
  hasAck,
  checkMigration,
};
