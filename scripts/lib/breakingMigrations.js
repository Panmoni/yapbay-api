/**
 * Breaking-change rules for migrations, shared by the CI check
 * (scripts/check-breaking-migrations.js) and its tests.
 *
 * During a rolling deploy the old container keeps serving while the new one
 * migrates. A migration that drops or renames something the old code reads,
 * changes a column's type, or makes a column NOT NULL breaks the old
 * container. Such a migration must say so with an acknowledgement comment
 * above its `-- DOWN` marker:
 *
 *   -- breaking-change-ack: <why this is safe, or how the deploy handles it>
 *
 * One acknowledgement covers the whole file. Only timestamped migrations are
 * checked: the legacy NNNN- set is frozen and already applied everywhere.
 */

// Same marker scripts/migrate.js splits on.
const DOWN_MARKER_REGEX = /^-- DOWN\b/m;

const ACK_PATTERN = /^[ \t]*--[ \t]*breaking-change-ack:[ \t]*\S/im;

const IDENT = String.raw`(?:"[^"]*"|[A-Za-z_][\w$]*)`;

// Rules that apply anywhere in the file.
const GLOBAL_RULES = [
  { kind: 'DROP TABLE', pattern: /\bDROP\s+TABLE\b/gi },
  {
    kind: 'DROP VIEW/FUNCTION/TYPE/SCHEMA',
    pattern: /\bDROP\s+(?:MATERIALIZED\s+VIEW|VIEW|FUNCTION|PROCEDURE|TYPE|SCHEMA)\b/gi,
  },
  { kind: 'RENAME', pattern: /\bRENAME\b/gi },
];

// Rules that apply only inside an ALTER TABLE statement, where COLUMN is
// optional: `DROP [COLUMN] [IF EXISTS] c`, `ALTER [COLUMN] c [SET DATA] TYPE t`.
const ALTER_TABLE_RULES = [
  {
    kind: 'DROP COLUMN',
    pattern:
      /\bDROP\s+(?:COLUMN\s+)?(?!(?:CONSTRAINT|DEFAULT|NOT|IDENTITY|EXPRESSION|ROW|TRIGGER)\b)(?=[A-Za-z_"])/gi,
  },
  {
    // A static scan cannot tell a widening from a narrowing without the old
    // type, so every column type change counts.
    kind: 'column type change (possible narrowing)',
    pattern: new RegExp(
      String.raw`\bALTER\s+(?:COLUMN\s+)?${IDENT}\s+(?:SET\s+DATA\s+)?TYPE\b`,
      'gi',
    ),
  },
  { kind: 'SET NOT NULL', pattern: /\bSET\s+NOT\s+NULL\b/gi },
];

const DOLLAR_QUOTE = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;

/**
 * Blanks out comments and quoted text while keeping every newline, so match
 * offsets still map to the right line. Handles '...' strings (with '' and,
 * after an E prefix, backslash escapes), "..." identifiers, -- line comments
 * and nested block comments.
 *
 * A dollar-quoted body may be code (a function or DO block, where a DROP
 * still runs) or text (a COMMENT), so it stays visible, with only its line
 * comments blanked and no quote tracking: an apostrophe in it cannot swallow
 * the rest of the file.
 */
function blankCommentsAndStrings(sql) {
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  const blankLineComments = (s) => s.replace(/--[^\n]*/g, (c) => blank(c));
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const prev = i > 0 ? sql[i - 1] : '';
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      out += blank(sql.slice(i, stop));
      i = stop;
      continue;
    }
    if (sql.startsWith('/*', i)) {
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
      continue;
    }
    if (ch === '$' && !/[\w$]/.test(prev)) {
      DOLLAR_QUOTE.lastIndex = i;
      const open = DOLLAR_QUOTE.exec(sql);
      if (open) {
        const tag = open[0];
        const bodyStart = i + tag.length;
        const close = sql.indexOf(tag, bodyStart);
        const bodyEnd = close === -1 ? sql.length : close;
        out += tag + blankLineComments(sql.slice(bodyStart, bodyEnd));
        if (close !== -1) {
          out += tag;
        }
        i = close === -1 ? sql.length : close + tag.length;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const escapes = ch === "'" && /[Ee]/.test(prev) && !/[\w$]/.test(i > 1 ? sql[i - 2] : '');
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') {
          j += 2;
        } else if (sql[j] === ch && sql[j + 1] === ch) {
          j += 2;
        } else if (sql[j] === ch) {
          closed = true;
          break;
        } else {
          j++;
        }
      }
      // Identifiers are blanked too: "rename" as a column name is not a RENAME.
      out += ch + blank(sql.slice(i + 1, j)) + (closed ? ch : '');
      i = closed ? j + 1 : sql.length;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** The part of a migration the runner executes: everything above `-- DOWN`. */
function upSection(sql) {
  const m = sql.match(DOWN_MARKER_REGEX);
  return m ? sql.slice(0, m.index) : sql;
}

function lineAt(text, offset) {
  return text.slice(0, offset).split('\n').length;
}

/**
 * @returns {{ kind: string, line: number }[]} breaking statements in the up section
 */
function findBreakingChanges(sql) {
  const code = blankCommentsAndStrings(upSection(sql));
  const found = [];
  for (const { kind, pattern } of GLOBAL_RULES) {
    for (const m of code.matchAll(pattern)) {
      found.push({ kind, line: lineAt(code, m.index) });
    }
  }
  // Scan each ALTER TABLE statement from the ALTER TABLE keyword to its `;`.
  for (const head of code.matchAll(/\bALTER\s+TABLE\b/gi)) {
    const start = head.index + head[0].length;
    const semi = code.indexOf(';', start);
    const body = code.slice(start, semi === -1 ? code.length : semi);
    for (const { kind, pattern } of ALTER_TABLE_RULES) {
      for (const m of body.matchAll(pattern)) {
        found.push({ kind, line: lineAt(code, start + m.index) });
      }
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** True when the up section carries an acknowledgement with a reason. */
function hasAck(sql) {
  return ACK_PATTERN.test(upSection(sql));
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
