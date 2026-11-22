import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { expect } from 'chai';
import {
  COVERAGE_EXCLUDED_FILES,
  type CoverageSummary,
  findUncoveredFiles,
  hasRuntimeCode,
  isGatedPath,
  relativizeSummary,
} from '../utils/changedFilesCoverage';

const covered = (lines: [number, number], functions: [number, number]) => ({
  lines: { total: lines[0], covered: lines[1] },
  functions: { total: functions[0], covered: functions[1] },
});
const allRuntime = () => true;

describe('changedFilesCoverage', () => {
  describe('isGatedPath', () => {
    it('gates runtime .ts files under src/', () => {
      expect(isGatedPath('src/services/escrowService.ts')).to.equal(true);
      expect(isGatedPath('src/server.ts')).to.equal(true);
    });

    it('skips tests, declarations, non-ts files, scripts and c8-excluded files', () => {
      expect(isGatedPath('src/tests/pgError.test.ts')).to.equal(false);
      expect(isGatedPath('src/express.d.ts')).to.equal(false);
      expect(isGatedPath('src/openapi/spec.json')).to.equal(false);
      expect(isGatedPath('scripts/migrate.ts')).to.equal(false);
      expect(isGatedPath('src/celo.ts')).to.equal(false);
    });
  });

  describe('COVERAGE_EXCLUDED_FILES', () => {
    it('matches the literal exclude entries in .c8rc.json', () => {
      const rc = JSON.parse(
        readFileSync(path.join(__dirname, '..', '..', '.c8rc.json'), 'utf8'),
      ) as { exclude: string[] };
      const literal = rc.exclude.filter((p) => !p.includes('*'));
      expect([...COVERAGE_EXCLUDED_FILES].sort()).to.deep.equal(literal.sort());
    });
  });

  describe('hasRuntimeCode', () => {
    it('is false for a types-only module', () => {
      const src = [
        "import type { Foo } from './foo';",
        'export interface Bar { foo: Foo }',
        "export type Baz = 'a' | 'b';",
        "export type { Foo } from './foo';",
      ].join('\n');
      expect(hasRuntimeCode(src)).to.equal(false);
    });

    it('is true for a module with a function, a const or an enum', () => {
      expect(hasRuntimeCode('export function f() { return 1; }')).to.equal(true);
      expect(hasRuntimeCode('export const X = 1;')).to.equal(true);
      expect(hasRuntimeCode('export enum E { A }')).to.equal(true);
    });
  });

  describe('relativizeSummary', () => {
    it('re-keys absolute paths to repo-relative ones and drops the total row', () => {
      const root = path.join(path.sep, 'repo');
      const summary: CoverageSummary = {
        total: covered([10, 5], [2, 1]),
        [path.join(root, 'src', 'a.ts')]: covered([10, 5], [2, 1]),
      };
      expect(relativizeSummary(summary, root)).to.deep.equal({
        'src/a.ts': covered([10, 5], [2, 1]),
      });
    });
  });

  describe('findUncoveredFiles', () => {
    it('fails an added src file that no test loads (0 lines covered)', () => {
      const summary = { 'src/utils/newThing.ts': covered([12, 0], [2, 0]) };
      expect(findUncoveredFiles(['src/utils/newThing.ts'], summary, allRuntime)).to.deep.equal([
        { file: 'src/utils/newThing.ts', reason: '0 of 12 lines covered' },
      ]);
    });

    it('fails a file that is imported but none of whose functions run', () => {
      const summary = { 'src/utils/imported.ts': covered([12, 3], [2, 0]) };
      expect(findUncoveredFiles(['src/utils/imported.ts'], summary, allRuntime)).to.deep.equal([
        { file: 'src/utils/imported.ts', reason: '0 of 2 functions called by any test' },
      ]);
    });

    it('fails closed on a gated file missing from the report', () => {
      expect(findUncoveredFiles(['src/utils/ghost.ts'], {}, allRuntime)).to.deep.equal([
        { file: 'src/utils/ghost.ts', reason: 'missing from the coverage report' },
      ]);
    });

    it('passes a file with any covered function, and a function-less file with covered lines', () => {
      const summary = {
        'src/a.ts': covered([20, 2], [4, 1]),
        'src/constants.ts': covered([3, 3], [0, 0]),
      };
      expect(
        findUncoveredFiles(['src/a.ts', 'src/constants.ts'], summary, allRuntime),
      ).to.deep.equal([]);
    });

    it('ignores non-gated files and files with no runtime code', () => {
      const summary = { 'src/types/x.ts': covered([5, 0], [0, 0]) };
      const changed = ['src/tests/foo.test.ts', 'README.md', 'src/types/x.ts'];
      const runtime = (f: string) => f !== 'src/types/x.ts';
      expect(findUncoveredFiles(changed, summary, runtime)).to.deep.equal([]);
    });
  });
});
