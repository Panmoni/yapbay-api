/**
 * Pre-migration audit: checks pending migrations before anyone applies them.
 *
 *   pnpm check:pre-migration-audit                 # migrations added since main
 *   pnpm check:pre-migration-audit --base staging  # ...since another ref
 *   pnpm check:pre-migration-audit migrations/20261201-120000-x.sql
 *
 * Checks, each reported as `<file>:<line> [<check>] <message>`:
 *
 *   destructive       DROP TABLE/COLUMN/VIEW/..., a column type change,
 *                     TRUNCATE, or a DELETE with no WHERE
 *   fk-index          a new foreign key whose columns lead no index, primary
 *                     key or unique constraint (in the migration, schema.sql
 *                     or any other migration)
 *   large-table-lock  a statement that holds a long write-blocking lock on a
 *                     table in LARGE_TABLES
 *   schema-sync       a migration with DDL while schema.sql is unchanged
 *                     against the base ref
 *
 * Only the up section (above `-- DOWN`) is scanned; comments and quoted text
 * are ignored. A finding is accepted with a reason on its own line:
 *
 *   -- audit-ack: <check> <why this is safe>
 *
 * The CI marker `-- breaking-change-ack:` also accepts the destructive
 * findings the breaking-change check shares (drops and type changes).
 *
 * Exit codes: 0 clean, 1 findings, 2 usage or environment error.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';

// Plain CommonJS libs shared with the CI checks (outside tsconfig's src/).
const breaking = require('../lib/breakingMigrations.js') as {
  blankCommentsAndStrings: (
    sql: string,
    opts?: {
      blankDollarBodies?: boolean;
      onLineComment?: (text: string, ownLine: boolean) => void;
    },
  ) => string;
  upSection: (sql: string) => string;
  findBreakingChanges: (sql: string) => { kind: string; line: number }[];
  hasAck: (sql: string) => boolean;
};
const { TIMESTAMP_PATTERN } = require('../lib/migrationNames.js') as {
  TIMESTAMP_PATTERN: RegExp;
};

type Check = 'destructive' | 'fk-index' | 'large-table-lock' | 'schema-sync';
interface Finding {
  check: Check;
  line: number;
  message: string;
}

/**
 * Tables big or hot enough that a long ACCESS EXCLUSIVE / SHARE lock stalls
 * the API: the money and audit trail (.claude/rules/database-migrations.md)
 * plus accounts and offers.
 */
const LARGE_TABLES = new Set([
  'accounts',
  'offers',
  'trades',
  'escrows',
  'transactions',
  'contract_events',
  'contract_auto_cancellations',
  'trade_cancellations',
  'disputes',
  'dispute_evidence',
  'dispute_resolutions',
  'idempotency_records',
  'trade_status_history',
  'escrow_status_history',
  'offer_status_history',
  'admin_audit_log',
]);

const ACK = /^--[ \t]*audit-ack:[ \t]*(destructive|fk-index|large-table-lock|schema-sync)[ \t]+\S/i;
// Breaking-change kinds that lose data; RENAME and SET NOT NULL do not.
const BREAKING_DESTRUCTIVE = /^DROP |^column type change/;

// [schema.]name, each part optionally double-quoted; group 1 is the bare name.
const NAME = String.raw`(?:"?\w+"?\.)?"?(\w+)"?`;
const CONSTRAINT_NAME = String.raw`(?:CONSTRAINT\s+"?\w+"?\s+)?`;
const COLUMN = String.raw`"?\w+"?`;

/** A capture group, '' when it did not take part in the match. */
function g(m: RegExpMatchArray, i: number): string {
  return m[i] ?? '';
}

interface Statement {
  start: number; // offset in the up section
  text: string; // code with comments and strings blanked
}

function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

/** Splits code at top-level `;`, using a skeleton where dollar bodies are blanked. */
function statements(code: string, skeleton: string): Statement[] {
  const out: Statement[] = [];
  let start = 0;
  for (let i = 0; i <= skeleton.length; i++) {
    if (i === skeleton.length || skeleton[i] === ';') {
      if (code.slice(start, i).trim()) {
        out.push({ text: code.slice(start, i), start });
      }
      start = i + 1;
    }
  }
  return out.flatMap((s) => [s, ...bodyStatements(s)]);
}

const DOLLAR_BODY = /\$(\w*)\$([\s\S]*?)\$\1\$/g;
const BODY_BREAK = /;|\b(?:BEGIN|THEN|ELSE|LOOP|DECLARE)\b/gi;

/**
 * The statements inside a DO block or function body, split at `;` and at the
 * PL/pgSQL keywords that open a nested statement, so the same checks see them.
 */
function bodyStatements(s: Statement): Statement[] {
  const out: Statement[] = [];
  for (const m of s.text.matchAll(DOLLAR_BODY)) {
    const body = g(m, 2);
    const bodyStart = s.start + (m.index ?? 0) + g(m, 1).length + 2;
    let from = 0;
    for (const b of [...body.matchAll(BODY_BREAK), null]) {
      const to = b ? (b.index ?? 0) : body.length;
      if (body.slice(from, to).trim()) {
        out.push({ start: bodyStart + from, text: body.slice(from, to) });
      }
      if (b) {
        from = to + b[0].length;
      }
    }
  }
  return out;
}

/** Splits at commas outside parentheses. */
function topLevelParts(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '(') {
      depth++;
    } else if (body[i] === ')') {
      depth--;
    } else if (body[i] === ',' && depth === 0) {
      parts.push(body.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(body.slice(from));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Column names of a key or index list, without sort order, opclass or quotes. */
function columnList(list: string): string[] {
  return list
    .split(',')
    .map((c) => (c.trim().split(/\s+/)[0] ?? '').replace(/"/g, '').toLowerCase());
}

/** The body between the first `(` at or after `from` and its matching `)`. */
function parenBody(text: string, from: number): string | null {
  const open = text.indexOf('(', from);
  if (open === -1) {
    return null;
  }
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') {
      depth++;
    } else if (text[i] === ')') {
      depth--;
      if (depth === 0) {
        return text.slice(open + 1, i);
      }
    }
  }
  return null;
}

interface ForeignKey {
  columns: string[];
  offset: number;
  table: string;
}
type IndexMap = Map<string, string[][]>; // table -> column lists of indexes/PK/unique

function addIndex(map: IndexMap, table: string, columns: string[]): void {
  const t = table.toLowerCase();
  map.set(t, [...(map.get(t) ?? []), columns]);
}

const CREATE_TABLE = new RegExp(
  String.raw`^\s*CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`,
  'i',
);
const ALTER_TABLE = new RegExp(
  String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${NAME}`,
  'i',
);
const CREATE_INDEX = new RegExp(
  String.raw`^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:[\w."]+\s+)?ON\s+(?:ONLY\s+)?${NAME}(?:\s+USING\s+\w+)?\s*\(([^)]*)\)`,
  'i',
);
const TABLE_KEY = new RegExp(
  String.raw`^${CONSTRAINT_NAME}(?:PRIMARY\s+KEY|UNIQUE)\s*\(([^)]*)\)`,
  'i',
);
const TABLE_FK = new RegExp(String.raw`^${CONSTRAINT_NAME}FOREIGN\s+KEY\s*\(([^)]*)\)`, 'i');
const INLINE_KEY = /\b(?:PRIMARY\s+KEY|UNIQUE)\b/i;

/**
 * Collects foreign keys and index-like structures from one file's statements.
 * Column definitions are scanned the same way in CREATE TABLE bodies and in
 * ALTER TABLE ... ADD [COLUMN].
 */
function scanKeys(stmts: Statement[], fks: ForeignKey[], indexes: IndexMap): void {
  const scanElement = (table: string, element: string, offset: number) => {
    const key = element.match(TABLE_KEY);
    if (key) {
      addIndex(indexes, table, columnList(g(key, 1)));
      return;
    }
    const fk = element.match(TABLE_FK);
    if (fk) {
      fks.push({ table, columns: columnList(g(fk, 1)), offset });
      return;
    }
    if (/^(?:CONSTRAINT|CHECK|EXCLUDE|LIKE)\b/i.test(element)) {
      return;
    }
    const column = element.match(/^"?(\w+)"?\s/);
    if (!column) {
      return;
    }
    const name = g(column, 1).toLowerCase();
    if (INLINE_KEY.test(element)) {
      addIndex(indexes, table, [name]);
    }
    if (/\bREFERENCES\b/i.test(element)) {
      fks.push({ table, columns: [name], offset });
    }
  };

  for (const s of stmts) {
    const created = s.text.match(CREATE_TABLE);
    if (created) {
      const body = parenBody(s.text, created[0].length);
      if (body !== null) {
        for (const element of topLevelParts(body)) {
          scanElement(g(created, 1).toLowerCase(), element, s.start + s.text.indexOf(element));
        }
      }
      continue;
    }
    const altered = s.text.match(ALTER_TABLE);
    if (altered) {
      for (const action of topLevelParts(s.text.slice(altered[0].length))) {
        const add = action.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?/i);
        if (add) {
          scanElement(
            g(altered, 1).toLowerCase(),
            action.slice(add[0].length),
            s.start + s.text.indexOf(action),
          );
        }
      }
      continue;
    }
    const index = s.text.match(CREATE_INDEX);
    if (index) {
      addIndex(indexes, g(index, 2), columnList(g(index, 3)));
    }
  }
}

/** True when the index's leading columns are exactly the key's columns, in any order. */
function covers(index: string[], fk: string[]): boolean {
  const lead = new Set(index.slice(0, fk.length));
  return index.length >= fk.length && fk.every((col) => lead.has(col));
}

/** The scanner blanks quoted identifiers; restore their text (same length, same offsets). */
function restoreQuotedIdentifiers(code: string, original: string): string {
  return code.replace(/"[^"]*"/g, (m: string, offset: number) =>
    original.slice(offset, offset + m.length),
  );
}

function codeOf(sql: string): { code: string; stmts: Statement[] } {
  const up = breaking.upSection(sql);
  const code = restoreQuotedIdentifiers(breaking.blankCommentsAndStrings(up), up);
  const skeleton = breaking.blankCommentsAndStrings(up, { blankDollarBodies: true });
  return { code, stmts: statements(code, skeleton) };
}

function ackedChecks(sql: string): Set<string> {
  const acked = new Set<string>();
  breaking.blankCommentsAndStrings(breaking.upSection(sql), {
    onLineComment: (text, ownLine) => {
      const m = text.match(ACK);
      if (ownLine && m) {
        acked.add(g(m, 1).toLowerCase());
      }
    },
  });
  return acked;
}

function destructive(sql: string, code: string, stmts: Statement[]): Finding[] {
  const found: Finding[] = [];
  if (!breaking.hasAck(sql)) {
    for (const b of breaking.findBreakingChanges(sql)) {
      if (BREAKING_DESTRUCTIVE.test(b.kind)) {
        found.push({ check: 'destructive', line: b.line, message: `${b.kind} loses data` });
      }
    }
  }
  for (const s of stmts) {
    const line = lineAt(code, s.start + (s.text.length - s.text.trimStart().length));
    if (/^\s*TRUNCATE\b/i.test(s.text)) {
      found.push({ check: 'destructive', line, message: 'TRUNCATE deletes every row' });
    } else if (/^\s*DELETE\s+FROM\b/i.test(s.text) && !/\bWHERE\b/i.test(s.text)) {
      found.push({ check: 'destructive', line, message: 'DELETE with no WHERE deletes every row' });
    }
  }
  return found;
}

function largeTableLocks(code: string, stmts: Statement[]): Finding[] {
  const found: Finding[] = [];
  // A table created in this migration is empty, so locking it costs nothing.
  const created = new Set(
    stmts.map((s) => s.text.match(CREATE_TABLE)?.[1]?.toLowerCase()).filter(Boolean),
  );
  const isLarge = (table: string) =>
    LARGE_TABLES.has(table.toLowerCase()) && !created.has(table.toLowerCase());
  const push = (s: Statement, table: string, what: string) =>
    found.push({
      check: 'large-table-lock',
      line: lineAt(code, s.start + (s.text.length - s.text.trimStart().length)),
      message: `${what} on ${table}`,
    });
  for (const s of stmts) {
    const index = s.text.match(CREATE_INDEX);
    if (index && !index[1] && isLarge(g(index, 2))) {
      push(s, g(index, 2), 'CREATE INDEX without CONCURRENTLY blocks writes for the whole build');
      continue;
    }
    const altered = s.text.match(ALTER_TABLE);
    if (altered && isLarge(g(altered, 1))) {
      const table = g(altered, 1);
      for (const action of topLevelParts(s.text.slice(altered[0].length))) {
        if (
          new RegExp(String.raw`^ADD\s+${CONSTRAINT_NAME}(?:FOREIGN\s+KEY|CHECK)\b`, 'i').test(
            action,
          )
        ) {
          if (!/\bNOT\s+VALID\b/i.test(action)) {
            push(s, table, 'ADD CONSTRAINT without NOT VALID scans the table under lock');
          }
        } else if (
          new RegExp(String.raw`^ADD\s+${CONSTRAINT_NAME}(?:PRIMARY\s+KEY|UNIQUE)\b`, 'i').test(
            action,
          )
        ) {
          if (!/\bUSING\s+INDEX\b/i.test(action)) {
            push(s, table, 'ADD PRIMARY KEY/UNIQUE builds its index under ACCESS EXCLUSIVE');
          }
        } else if (
          new RegExp(
            String.raw`^ALTER\s+(?:COLUMN\s+)?${COLUMN}\s+(?:SET\s+DATA\s+)?TYPE\b`,
            'i',
          ).test(action)
        ) {
          push(s, table, 'ALTER COLUMN TYPE can rewrite the table under ACCESS EXCLUSIVE');
        } else if (
          new RegExp(String.raw`^ALTER\s+(?:COLUMN\s+)?${COLUMN}\s+SET\s+NOT\s+NULL\b`, 'i').test(
            action,
          )
        ) {
          push(s, table, 'SET NOT NULL scans the table under ACCESS EXCLUSIVE');
        }
      }
      continue;
    }
    const other = s.text.match(
      new RegExp(
        String.raw`^\s*(LOCK\s+(?:TABLE\s+)?(?:ONLY\s+)?|VACUUM\s+(?:\(\s*)?FULL\b[^;]*?\s|CLUSTER\s+|REINDEX\s+TABLE\s+(?!CONCURRENTLY))${NAME}`,
        'i',
      ),
    );
    if (other && isLarge(g(other, 2))) {
      const verb = g(other, 1).trim().split(/\s+/)[0] ?? '';
      push(s, g(other, 2), `${verb.toUpperCase()} takes a long lock`);
    }
  }
  return found;
}

interface AuditContext {
  /** schema.sql plus every other migration, for index lookups. */
  otherSql: string[];
  /** Whether schema.sql differs from the base ref. */
  schemaChanged: boolean;
}

/** Audits one migration. Pure: all repository state arrives in `ctx`. */
function auditMigration(sql: string, ctx: AuditContext): Finding[] {
  const { code, stmts } = codeOf(sql);
  const found: Finding[] = [...destructive(sql, code, stmts)];

  const fks: ForeignKey[] = [];
  const indexes: IndexMap = new Map();
  scanKeys(stmts, fks, indexes);
  for (const other of ctx.otherSql) {
    scanKeys(codeOf(other).stmts, [], indexes);
  }
  for (const fk of fks) {
    if (!(indexes.get(fk.table) ?? []).some((idx) => covers(idx, fk.columns))) {
      found.push({
        check: 'fk-index',
        line: lineAt(code, fk.offset),
        message: `foreign key ${fk.table}(${fk.columns.join(', ')}) has no index leading with its columns`,
      });
    }
  }

  found.push(...largeTableLocks(code, stmts));

  if (!ctx.schemaChanged && /\b(?:CREATE|ALTER|DROP|COMMENT\s+ON)\b/i.test(code)) {
    found.push({
      check: 'schema-sync',
      line: 1,
      message: 'migration has DDL but schema.sql is unchanged against the base ref',
    });
  }

  const acked = ackedChecks(sql);
  return found.filter((f) => !acked.has(f.check)).sort((a, b) => a.line - b.line);
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

/** Timestamped migrations added since `base`, committed or not. */
function pendingMigrations(root: string, base: string): string[] {
  const added = git(root, ['diff', '--name-only', '--diff-filter=A', base, '--', 'migrations/']);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '--', 'migrations/']);
  return [...new Set(`${added}\n${untracked}`.split('\n').filter(Boolean))]
    .filter((f) => TIMESTAMP_PATTERN.test(path.basename(f)))
    .sort()
    .map((f) => path.join(root, f));
}

function schemaChangedSince(root: string, base: string): boolean {
  try {
    git(root, ['diff', '--quiet', base, '--', 'schema.sql']);
    return false;
  } catch (err) {
    if ((err as { status?: number }).status === 1) {
      return true;
    }
    throw err;
  }
}

function main(argv: string[]): number {
  // strict: an unknown option or a missing --base value throws, caught below as exit 2.
  const { values, positionals } = parseArgs({
    args: argv,
    options: { base: { type: 'string', default: 'main' } },
    allowPositionals: true,
  });
  const base = values.base as string;
  const files = positionals.map((f) => path.resolve(f));

  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const targets = files.length ? files : pendingMigrations(root, base);
  if (!targets.length) {
    console.log(`pre-migration-audit: no migrations added since ${base}`);
    return 0;
  }
  const schemaPath = path.join(root, 'schema.sql');
  if (!existsSync(schemaPath)) {
    console.error(`pre-migration-audit: ${schemaPath} not found`);
    return 2;
  }
  const migrationsDir = path.join(root, 'migrations');
  const schemaChanged = schemaChangedSince(root, base);

  // Read once: every target audits against schema.sql and every other migration.
  const schemaSql = readFileSync(schemaPath, 'utf8');
  const migrationSql = new Map(
    readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => [path.join(migrationsDir, f), readFileSync(path.join(migrationsDir, f), 'utf8')]),
  );

  let total = 0;
  for (const file of targets) {
    const otherSql = [
      schemaSql,
      ...[...migrationSql].filter(([other]) => other !== file).map(([, sql]) => sql),
    ];
    const rel = path.relative(root, file);
    const findings = auditMigration(readFileSync(file, 'utf8'), { otherSql, schemaChanged });
    for (const f of findings) {
      console.error(`${rel}:${f.line} [${f.check}] ${f.message}`);
    }
    if (!findings.length) {
      console.log(`${rel}: ok`);
    }
    total += findings.length;
  }
  if (total) {
    console.error(
      `pre-migration-audit: ${total} finding(s). Fix them, or accept one with a reason: -- audit-ack: <check> <why>`,
    );
    return 1;
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`pre-migration-audit: ${(err as Error).message}`);
    process.exitCode = 2;
  }
}
