import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';

const repoRoot = path.resolve(__dirname, '../..');
// The runner and its helpers are plain CommonJS scripts outside tsconfig's src/.
const names = require(path.join(repoRoot, 'scripts/lib/migrationNames.js'));
const checkScript = path.join(repoRoot, 'scripts/check-migration-names.js');
const newScript = path.join(repoRoot, 'scripts/new-migration.js');

function fixtureDir(files: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-migrations-'));
  for (const f of files) {
    fs.writeFileSync(path.join(dir, f), '-- fixture\n');
  }
  return dir;
}

function runCheck(dir: string) {
  return spawnSync('node', [checkScript, dir], { encoding: 'utf8' });
}

describe('migration names', () => {
  const tmpDirs: string[] = [];
  const track = (d: string) => {
    tmpDirs.push(d);
    return d;
  };
  after(() => {
    for (const d of tmpDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  describe('runner ordering', () => {
    it('orders a mixed directory: legacy by number, then timestamped by stamp', () => {
      const dir = track(
        fixtureDir([
          '20261122-101500-add-b.sql',
          '0002-2025-01-02-second.sql',
          '20250101-000000-add-a.sql',
          '0001-2026-12-31-first.sql',
          '.rollback_123.sql',
          'README.md',
        ]),
      );
      expect(names.listMigrationFiles(dir)).to.deep.equal([
        '0001-2026-12-31-first.sql',
        '0002-2025-01-02-second.sql',
        '20250101-000000-add-a.sql',
        '20261122-101500-add-b.sql',
      ]);
    });

    it('keeps the existing migrations in their original lexicographic order', () => {
      const real = path.join(repoRoot, 'migrations');
      const legacySorted = fs
        .readdirSync(real)
        .filter((f) => f.endsWith('.sql'))
        .sort();
      expect(names.listMigrationFiles(real)).to.deep.equal(legacySorted);
      expect(names.findNameProblems(legacySorted)).to.deep.equal({ malformed: [], duplicates: [] });
    });
  });

  describe('parseMigrationName', () => {
    it('accepts both forms and rejects malformed names', () => {
      expect(
        names.parseMigrationName('0038-2026-04-13-tighten-immutability-triggers.sql'),
      ).to.deep.equal({
        kind: 'legacy',
        key: '0038',
      });
      expect(names.parseMigrationName('20261122-235959-add-x.sql')).to.deep.equal({
        kind: 'timestamped',
        key: '20261122-235959',
      });
      for (const bad of [
        '20261322-101500-bad-month.sql',
        '20261122-246000-bad-time.sql',
        '20261122-101500-Upper-Case.sql',
        '20261122-101500-.sql',
        '2026112-101500-short.sql',
        '039-2026-04-13-short-seq.sql',
        '0040-2026-11-25-new-legacy.sql',
        'add-thing.sql',
      ]) {
        expect(names.parseMigrationName(bad), bad).to.equal(null);
      }
    });
  });

  describe('check-migration-names (CI gate)', () => {
    it('passes on a clean mixed directory', () => {
      const dir = track(fixtureDir(['0001-2025-01-01-a.sql', '20261122-101500-b.sql']));
      expect(runCheck(dir).status).to.equal(0);
    });

    it('fails on a duplicate legacy sequence number', () => {
      const dir = track(fixtureDir(['0039-2026-11-22-a.sql', '0039-2026-11-23-b.sql']));
      const r = runCheck(dir);
      expect(r.status).to.equal(1);
      expect(r.stderr).to.include('duplicate migration key 0039');
    });

    it('fails on a duplicate timestamp', () => {
      const dir = track(fixtureDir(['20261122-101500-a.sql', '20261122-101500-b.sql']));
      const r = runCheck(dir);
      expect(r.status).to.equal(1);
      expect(r.stderr).to.include('duplicate migration key 20261122-101500');
    });

    it('fails on a malformed name', () => {
      const dir = track(fixtureDir(['0001-2025-01-01-a.sql', 'add-thing.sql']));
      const r = runCheck(dir);
      expect(r.status).to.equal(1);
      expect(r.stderr).to.include('malformed migration name: add-thing.sql');
    });

    it('fails on a new legacy file above the frozen set', () => {
      const dir = track(fixtureDir(['0039-2026-11-12-a.sql', '0040-2026-11-25-b.sql']));
      const r = runCheck(dir);
      expect(r.status).to.equal(1);
      expect(r.stderr).to.include('malformed migration name: 0040-2026-11-25-b.sql');
    });

    it('fails on a committed dotfile .sql the runner would skip', () => {
      const dir = track(fixtureDir(['0001-2025-01-01-a.sql', '.hidden.sql']));
      const r = runCheck(dir);
      expect(r.status).to.equal(1);
      expect(r.stderr).to.include('malformed migration name: .hidden.sql');
    });
  });

  describe('migration:new generator', () => {
    it('creates migrations/YYYYMMDD-HHMMSS-desc.sql with the header template', () => {
      const root = track(fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-newmig-')));
      fs.mkdirSync(path.join(root, 'migrations'));
      const out = execFileSync('node', [newScript, 'Add', 'Trade notes!'], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
      expect(out).to.match(/^migrations\/\d{8}-\d{6}-add-trade-notes\.sql$/);
      const file = path.basename(out);
      expect(names.parseMigrationName(file)).to.include({ kind: 'timestamped' });
      const body = fs.readFileSync(path.join(root, out), 'utf8');
      expect(body).to.include('-- Migration: Add Trade notes!');
      expect(body).to.include('Do not insert into the migrations table');
    });

    it('keeps a multi-line description inside the header comment', () => {
      const root = track(fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-newmig-')));
      fs.mkdirSync(path.join(root, 'migrations'));
      const out = execFileSync('node', [newScript, 'foo\nDROP TABLE x;'], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
      const body = fs.readFileSync(path.join(root, out), 'utf8');
      expect(body).to.include('-- Migration: foo DROP TABLE x;');
      expect(body.split('\n').filter((l) => l.includes('DROP'))).to.have.length(1);
    });

    it('refuses an empty description', () => {
      const root = track(fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-newmig-')));
      fs.mkdirSync(path.join(root, 'migrations'));
      const r = spawnSync('node', [newScript, '!!!'], { cwd: root, encoding: 'utf8' });
      expect(r.status).to.equal(1);
      expect(fs.readdirSync(path.join(root, 'migrations'))).to.deep.equal([]);
    });
  });
});
