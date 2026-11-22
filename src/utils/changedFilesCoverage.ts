/**
 * Changed-files coverage gate (PAN-146).
 *
 * Pure logic behind scripts/check-changed-coverage.ts: given the files a branch
 * changed and c8's json-summary report, list every changed src file that no
 * test exercises. The CLI does the git and filesystem I/O; this module is
 * I/O-free so it can be unit-tested (src/tests/changedFilesCoverage.test.ts).
 */
import * as path from 'node:path';
import ts from 'typescript';

/** One file's entry in c8's coverage-summary.json. */
export interface FileCoverageSummary {
  functions: { total: number; covered: number };
  lines: { total: number; covered: number };
}

/** c8's coverage-summary.json: a `total` row plus one row per absolute file path. */
export type CoverageSummary = Record<string, FileCoverageSummary>;

export interface UncoveredFile {
  file: string;
  reason: string;
}

/**
 * Files c8 leaves out of the report on purpose. Keep in sync with the literal
 * (non-glob) entries of `exclude` in .c8rc.json; a test asserts the two match.
 */
export const COVERAGE_EXCLUDED_FILES: ReadonlySet<string> = new Set([
  'src/contracts/solana/tests.ts',
  'src/celo.ts',
]);

/** True for a repo-relative path the gate checks: a runtime `.ts` file under `src/`. */
export function isGatedPath(relPath: string): boolean {
  const p = relPath.split(path.sep).join('/');
  return (
    p.startsWith('src/') &&
    p.endsWith('.ts') &&
    !p.endsWith('.d.ts') &&
    !p.startsWith('src/tests/') &&
    !COVERAGE_EXCLUDED_FILES.has(p)
  );
}

/**
 * True when a TypeScript source compiles to executable JavaScript. A file that
 * holds only types, interfaces or type re-exports compiles to an empty module;
 * TypeScript elides its imports, so no test can load it and c8 reports it at 0%.
 */
export function hasRuntimeCode(source: string): boolean {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      removeComments: true,
    },
  });
  return outputText
    .split('\n')
    .map((line) => line.trim())
    .some(
      (line) =>
        line !== '' &&
        line !== '"use strict";' &&
        line !== 'Object.defineProperty(exports, "__esModule", { value: true });',
    );
}

/** Re-key a c8 summary from absolute paths to repo-relative POSIX paths, dropping `total`. */
export function relativizeSummary(summary: CoverageSummary, repoRoot: string): CoverageSummary {
  const out: CoverageSummary = {};
  for (const [key, value] of Object.entries(summary)) {
    if (key === 'total') {
      continue;
    }
    const rel = path.isAbsolute(key) ? path.relative(repoRoot, key) : key;
    out[rel.split(path.sep).join('/')] = value;
  }
  return out;
}

/**
 * Return each gated changed file that has zero coverage.
 *
 * Zero coverage means no covered line, or functions that exist but none ran: a
 * module that is only imported runs its top-level lines, yet nothing tested it.
 * A gated file missing from the report fails too, so the gate fails closed.
 *
 * @param changedFiles repo-relative paths the branch added or modified
 * @param summary repo-relative c8 summary (see relativizeSummary)
 * @param hasRuntime whether a file compiles to executable code; files without any are skipped
 */
export function findUncoveredFiles(
  changedFiles: readonly string[],
  summary: CoverageSummary,
  hasRuntime: (file: string) => boolean,
): UncoveredFile[] {
  const uncovered: UncoveredFile[] = [];
  for (const raw of changedFiles) {
    const file = raw.split(path.sep).join('/');
    if (!(isGatedPath(file) && hasRuntime(file))) {
      continue;
    }
    const entry = summary[file];
    if (!entry) {
      uncovered.push({ file, reason: 'missing from the coverage report' });
    } else if (entry.lines.covered === 0) {
      uncovered.push({ file, reason: `0 of ${entry.lines.total} lines covered` });
    } else if (entry.functions.total > 0 && entry.functions.covered === 0) {
      uncovered.push({
        file,
        reason: `0 of ${entry.functions.total} functions called by any test`,
      });
    }
  }
  return uncovered;
}
