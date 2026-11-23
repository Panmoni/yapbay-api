/**
 * Breaking-change rules for migrations, shared by the CI check
 * (scripts/check-breaking-migrations.js) and its tests.
 *
 * During a rolling deploy the old container keeps serving while the new one
 * migrates. A migration that drops or renames something the old code reads,
 * changes a column's type, or makes a column NOT NULL breaks the old
 * container. Such a migration must say so with an acknowledgement comment,
 * on its own line above its `-- DOWN` marker:
 *
 *   -- breaking-change-ack: <why this is safe, or how the deploy handles it>
 *
 * One acknowledgement covers the whole file. Only timestamped migrations are
 * checked: the legacy NNNN- set is frozen and already applied everywhere.
 *
 * The scan errs toward flagging: text inside a function body or DO block is
 * scanned as code, comments included, so a false positive needs an ack and a
 * real breaking statement is never hidden.
 */

// Same marker scripts/migrate.js splits on.
const DOWN_MARKER_REGEX = /^-- DOWN\b/m;

const ACK_PATTERN = /^--[ \t]*breaking-change-ack:[ \t]*\S/i;

// A quoted identifier, or any unquoted run (Postgres allows non-ASCII names).
const IDENT = String.raw`(?:"[^"]*"|[^\s,;()"]+)`;
const TYPE_CHANGE = 'column type change (possible narrowing)';

// Rules that apply anywhere in the file.
const GLOBAL_RULES = [
  { kind: 'DROP TABLE', pattern: /\bDROP\s+TABLE\b/gi },
  {
    kind: 'DROP VIEW/FUNCTION/TYPE/SCHEMA/SEQUENCE/DOMAIN',
    pattern:
      /\bDROP\s+(?:MATERIALIZED\s+VIEW|VIEW|FUNCTION|PROCEDURE|TYPE|SCHEMA|SEQUENCE|DOMAIN)\b/gi,
  },
  { kind: 'RENAME', pattern: /\bRENAME\b/gi },
  { kind: 'SET NOT NULL', pattern: /\bSET\s+NOT\s+NULL\b/gi },
  // Composite type attributes: ALTER TYPE t DROP / ALTER ATTRIBUTE.
  { kind: 'DROP COLUMN', pattern: /\bDROP\s+ATTRIBUTE\b/gi },
  {
    kind: TYPE_CHANGE,
    pattern: new RegExp(
      String.raw`\bALTER\s+ATTRIBUTE\s+${IDENT}\s+(?:SET\s+DATA\s+)?TYPE\b`,
      'gi',
    ),
  },
];

// Rules that apply only inside an ALTER [FOREIGN] TABLE statement, where
// COLUMN is optional: `DROP [COLUMN] [IF EXISTS] c`, `ALTER [COLUMN] c TYPE t`.
const ALTER_TABLE_HEAD = /\bALTER\s+(?:FOREIGN\s+)?TABLE\b/gi;
const ALTER_TABLE_RULES = [
  {
    kind: 'DROP COLUMN',
    pattern:
      /\bDROP\s+(?:COLUMN\s+)?(?!(?:CONSTRAINT|DEFAULT|NOT|IDENTITY|EXPRESSION|ROW|TRIGGER|ATTRIBUTE)\b)(?=[^\s,;()])/gi,
  },
  {
    kind: TYPE_CHANGE,
    pattern: new RegExp(
      String.raw`\bALTER\s+(?:COLUMN\s+)?${IDENT}\s+(?:SET\s+DATA\s+)?TYPE\b`,
      'gi',
    ),
  },
];

const DOLLAR_QUOTE = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;

/**
 * Blanks out comments and quoted text while keeping every character offset,
 * so a match position in the result maps to the same line in the input.
 * Handles '...' strings (with '' and, after an E prefix, backslash escapes),
 * "..." identifiers, -- line comments and nested block comments.
 *
 * A dollar-quoted body may be code (a function or DO block, where a DROP
 * still runs) or text (a COMMENT). By default it stays visible as-is, with no
 * quote or comment tracking, so nothing in it can hide later statements.
 *
 * @param {string} sql
 * @param {{ blankDollarBodies?: boolean, onLineComment?: (text: string, ownLine: boolean) => void }} [opts]
 *   blankDollarBodies: blank dollar-quoted bodies too (used to find statement ends)
 *   onLineComment: called for each top-level -- comment
 */
function blankCommentsAndStrings(sql, opts = {}) {
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const prev = i > 0 ? sql[i - 1] : '';
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      if (opts.onLineComment) {
        const lineStart = sql.lastIndexOf('\n', i - 1) + 1;
        opts.onLineComment(sql.slice(i, stop), sql.slice(lineStart, i).trim() === '');
      }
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
        const body = sql.slice(bodyStart, bodyEnd);
        out += tag + (opts.blankDollarBodies ? blank(body) : body);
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
      out += ch + blank(sql.slice(i + 1, Math.min(j, sql.length))) + (closed ? ch : '');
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
  const up = upSection(sql);
  const code = blankCommentsAndStrings(up);
  // Same offsets, with dollar-quoted bodies blanked: a `;` inside one does not
  // end the statement around it.
  const skeleton = blankCommentsAndStrings(up, { blankDollarBodies: true });
  const found = [];
  for (const { kind, pattern } of GLOBAL_RULES) {
    for (const m of code.matchAll(pattern)) {
      found.push({ kind, line: lineAt(code, m.index) });
    }
  }
  // Scan each ALTER TABLE statement from the ALTER TABLE keyword to its `;`.
  for (const head of code.matchAll(ALTER_TABLE_HEAD)) {
    const start = head.index + head[0].length;
    const semi = skeleton.indexOf(';', start);
    const body = code.slice(start, semi === -1 ? code.length : semi);
    for (const { kind, pattern } of ALTER_TABLE_RULES) {
      for (const m of body.matchAll(pattern)) {
        found.push({ kind, line: lineAt(code, start + m.index) });
      }
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/**
 * True when the up section carries an acknowledgement with a reason, as a
 * line comment on its own line (not inside a block comment, string or
 * dollar-quoted body).
 */
function hasAck(sql) {
  let acked = false;
  blankCommentsAndStrings(upSection(sql), {
    onLineComment: (text, ownLine) => {
      if (ownLine && ACK_PATTERN.test(text)) {
        acked = true;
      }
    },
  });
  return acked;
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
