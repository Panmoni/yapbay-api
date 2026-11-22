/**
 * Changed-files coverage gate (PAN-146).
 *
 * Fails when a src file the branch added or modified has zero test coverage.
 * Run it after `pnpm test:coverage`, which writes coverage/coverage-summary.json.
 *
 *   pnpm check:changed-coverage -- --base origin/main
 *   pnpm check:changed-coverage -- --base <sha> [--summary coverage/coverage-summary.json]
 *
 * Compares HEAD against the merge-base with --base. Exit 0 = pass, 1 = an
 * untested changed file, 2 = usage or I/O error. The logic lives in
 * src/utils/changedFilesCoverage.ts, which has its own tests.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  type CoverageSummary,
  findUncoveredFiles,
  hasRuntimeCode,
  relativizeSummary,
} from '../src/utils/changedFilesCoverage';

function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function fail(message: string): never {
  console.error(`[changed-coverage] ${message}`);
  process.exit(2);
}

function main(): void {
  const args = process.argv.slice(2);
  const base = argValue(args, '--base');
  if (!base || base.startsWith('--')) {
    fail('usage: check-changed-coverage --base <git-ref> [--summary <path>]');
  }

  const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
  const summaryPath = path.resolve(
    repoRoot,
    argValue(args, '--summary') ?? 'coverage/coverage-summary.json',
  );
  if (!existsSync(summaryPath)) {
    fail(`no coverage summary at ${summaryPath}; run pnpm test:coverage first`);
  }

  let changed: string[];
  try {
    changed = execFileSync(
      'git',
      ['diff', '--name-only', '--diff-filter=AMR', `${base}...HEAD`, '--', 'src/'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean);
  } catch {
    fail(`git diff against ${base} failed; is the ref fetched (fetch-depth: 0 in CI)?`);
  }

  const summary = relativizeSummary(
    JSON.parse(readFileSync(summaryPath, 'utf8')) as CoverageSummary,
    repoRoot,
  );
  const uncovered = findUncoveredFiles(changed, summary, (file) =>
    hasRuntimeCode(readFileSync(path.join(repoRoot, file), 'utf8')),
  );

  if (uncovered.length === 0) {
    console.log(
      `[changed-coverage] OK: ${changed.length} changed src file(s) checked against ${base}`,
    );
    return;
  }
  console.error('[changed-coverage] FAIL: changed src files with zero test coverage:');
  for (const { file, reason } of uncovered) {
    console.error(`  - ${file} (${reason})`);
  }
  console.error('Add a test that exercises each file, then re-run pnpm test:coverage.');
  process.exit(1);
}

main();
