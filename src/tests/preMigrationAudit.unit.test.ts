import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';

// Runs scripts/db/pre-migration-audit.ts as the CLI it is, inside a throwaway
// git repo: base-schema.sql committed on `main`, the fixture migration added
// on top. No database.
const repoRoot = path.resolve(__dirname, '../..');
const script = path.join(repoRoot, 'scripts/db/pre-migration-audit.ts');
const tsNode = path.join(repoRoot, 'node_modules/.bin/ts-node');
const fixtures = path.join(__dirname, 'fixtures/pre-migration-audit');

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
}

/** @param schemaUpdated also edit schema.sql, so the schema-sync check is satisfied */
function audit(fixture: string | null, schemaUpdated: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-premig-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.invalid');
    git(dir, 'config', 'user.name', 'test');
    fs.mkdirSync(path.join(dir, 'migrations'));
    fs.copyFileSync(path.join(fixtures, 'base-schema.sql'), path.join(dir, 'schema.sql'));
    fs.writeFileSync(path.join(dir, 'migrations/README.md'), 'not a migration\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    if (fixture) {
      fs.copyFileSync(path.join(fixtures, fixture), path.join(dir, 'migrations', fixture));
    }
    if (schemaUpdated) {
      fs.appendFileSync(path.join(dir, 'schema.sql'), `-- synced with ${fixture}\n`);
    }
    return spawnSync(tsNode, [script], { cwd: dir, encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('pre-migration-audit', function () {
  // Each case spawns ts-node, which type-checks the script on startup.
  this.timeout(60_000);

  const flagged: [string, string, string][] = [
    ['20260201-000001-drop-column.sql', 'destructive', 'DROP COLUMN loses data'],
    ['20260201-000002-truncate.sql', 'destructive', 'TRUNCATE deletes every row'],
    ['20260201-000003-delete-all.sql', 'destructive', 'DELETE with no WHERE'],
    ['20260201-000004-fk-no-index.sql', 'fk-index', 'trade_comments(trade_id)'],
    ['20260201-000006-index-large-table.sql', 'large-table-lock', 'without CONCURRENTLY'],
    ['20260201-000008-fk-constraint-large-table.sql', 'large-table-lock', 'NOT VALID'],
    ['20260201-000008-fk-constraint-large-table.sql', 'fk-index', 'escrows(trade_id)'],
    ['20260201-000013-do-block.sql', 'large-table-lock', 'NOT VALID'],
    ['20260201-000013-do-block.sql', 'fk-index', 'escrows(trade_id)'],
    ['20260201-000014-quoted-identifiers.sql', 'fk-index', 'trade_flags(trade_id)'],
  ];
  for (const [fixture, check, text] of flagged) {
    it(`flags [${check}] in ${fixture}`, () => {
      const r = audit(fixture, true);
      expect(r.status, r.stderr).to.equal(1);
      const line = r.stderr.split('\n').find((l) => l.includes(`[${check}]`));
      expect(line, r.stderr).to.contain(`migrations/${fixture}:`).and.contain(text);
    });
  }

  it('flags [schema-sync] when a DDL migration leaves schema.sql unchanged', () => {
    const r = audit('20260201-000009-add-column.sql', false);
    expect(r.status, r.stderr).to.equal(1);
    expect(r.stderr).to.contain('[schema-sync]');
  });

  it('does not flag [schema-sync] for a data-only migration', () => {
    const r = audit('20260201-000003-delete-all.sql', false);
    expect(r.status, r.stderr).to.equal(1);
    expect(r.stderr).to.contain('[destructive]');
    expect(r.stderr).not.to.contain('[schema-sync]');
  });

  const clean = [
    '20260201-000005-fk-with-index.sql',
    '20260201-000007-index-concurrently.sql',
    '20260201-000009-add-column.sql',
    '20260201-000010-acknowledged-drop.sql',
    '20260201-000011-mentions-only.sql',
    '20260201-000012-new-large-table.sql',
    '20260201-000015-index-variants.sql',
  ];
  for (const fixture of clean) {
    it(`passes ${fixture}`, () => {
      const r = audit(fixture, true);
      expect(r.status, r.stderr).to.equal(0);
      expect(r.stdout).to.contain(`migrations/${fixture}: ok`);
    });
  }

  it('passes when no migration was added since the base ref', () => {
    const r = audit(null, false);
    expect(r.status, r.stderr).to.equal(0);
    expect(r.stdout).to.contain('no migrations added since main');
  });

  it('exits 2 on an unknown option', () => {
    const r = spawnSync(tsNode, [script, '--bogus'], { cwd: repoRoot, encoding: 'utf8' });
    expect(r.status).to.equal(2);
    expect(r.stderr).to.contain("Unknown option '--bogus'");
  });
});
