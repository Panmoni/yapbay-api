import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';

const repoRoot = path.resolve(__dirname, '../..');
// Plain CommonJS scripts outside tsconfig's src/.
const breaking = require(path.join(repoRoot, 'scripts/lib/breakingMigrations.js'));
const drift = require(path.join(repoRoot, 'scripts/lib/schemaDrift.js'));
const checkScript = path.join(repoRoot, 'scripts/check-breaking-migrations.js');
const fixtures = path.join(__dirname, 'fixtures/breaking-migrations');

function runCheckOn(fixture: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-breaking-'));
  try {
    fs.copyFileSync(path.join(fixtures, fixture), path.join(dir, fixture));
    return spawnSync('node', [checkScript, dir], { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('breaking-change check', () => {
  describe('fixtures through the CI script', () => {
    const failing: [string, string][] = [
      ['20260101-000001-drop-column.sql', 'DROP COLUMN'],
      ['20260101-000002-drop-table.sql', 'DROP TABLE'],
      ['20260101-000003-rename-column.sql', 'RENAME'],
      ['20260101-000004-narrow-type.sql', 'column type change'],
      ['20260101-000007-drop-short-form.sql', 'DROP COLUMN'],
      ['20260101-000008-type-short-form.sql', 'column type change'],
    ];
    for (const [fixture, kind] of failing) {
      it(`fails on ${fixture}`, () => {
        const r = runCheckOn(fixture);
        expect(r.status).to.equal(1);
        expect(r.stderr).to.contain(`unacknowledged breaking change in ${fixture}`);
        expect(r.stderr).to.contain(kind);
      });
    }

    it('passes a breaking change that carries the acknowledgement marker', () => {
      const r = runCheckOn('20260101-000005-acknowledged-drop.sql');
      expect(r.status).to.equal(0);
      expect(r.stdout).to.contain('acknowledged breaking change');
    });

    it('passes an additive migration that only mentions breaking words in comments, strings and DOWN', () => {
      const r = runCheckOn('20260101-000006-safe-additive.sql');
      expect(r.status, r.stderr).to.equal(0);
      expect(r.stdout).to.not.contain('acknowledged');
    });

    it('ignores legacy NNNN- files', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-breaking-'));
      try {
        fs.writeFileSync(path.join(dir, '0003-2025-01-01-drop.sql'), 'DROP TABLE x;\n');
        const r = spawnSync('node', [checkScript, dir], { encoding: 'utf8' });
        expect(r.status).to.equal(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('passes every real migration in the repo', () => {
      const r = spawnSync('node', [checkScript, path.join(repoRoot, 'migrations')], {
        encoding: 'utf8',
      });
      expect(r.status, r.stderr).to.equal(0);
    });
  });

  describe('findBreakingChanges', () => {
    it('reports the line of each statement', () => {
      const sql = 'SELECT 1;\nALTER TABLE a\n  DROP COLUMN b;\nALTER TABLE a RENAME TO c;\n';
      expect(breaking.findBreakingChanges(sql)).to.deep.equal([
        { kind: 'DROP COLUMN', line: 3 },
        { kind: 'RENAME', line: 4 },
      ]);
    });

    it('matches across line breaks and any case', () => {
      expect(breaking.findBreakingChanges('drop\n  table t;')).to.have.length(1);
      expect(
        breaking.findBreakingChanges('alter table t alter column "my col" type text;'),
      ).to.have.length(1);
    });

    it('ignores quoted identifiers and strings that contain the words', () => {
      expect(breaking.findBreakingChanges('SELECT "rename", \'drop table\' FROM t;')).to.deep.equal(
        [],
      );
      expect(breaking.findBreakingChanges("SELECT 'it''s DROP TABLE';")).to.deep.equal([]);
    });

    it('still flags a DROP inside a dollar-quoted body, which runs', () => {
      const sql = 'DO $$ BEGIN EXECUTE 1; DROP TABLE t; END $$;';
      expect(breaking.findBreakingChanges(sql)).to.have.length(1);
    });

    const kinds = (sql: string) =>
      breaking.findBreakingChanges(sql).map((b: { kind: string }) => b.kind);

    it('catches DROP and ALTER ... TYPE without the optional COLUMN keyword', () => {
      expect(kinds('ALTER TABLE a DROP legacy_flag;')).to.deep.equal(['DROP COLUMN']);
      expect(kinds('ALTER TABLE a DROP IF EXISTS legacy_flag;')).to.deep.equal(['DROP COLUMN']);
      expect(kinds('ALTER TABLE a ALTER amount TYPE int;')).to.deep.equal([
        'column type change (possible narrowing)',
      ]);
    });

    it('catches every action of a multi-action ALTER TABLE', () => {
      expect(kinds('ALTER TABLE a DROP COLUMN b,\n  DROP c;')).to.deep.equal([
        'DROP COLUMN',
        'DROP COLUMN',
      ]);
    });

    it('leaves non-column drops inside ALTER TABLE alone', () => {
      const sql = [
        'ALTER TABLE a DROP CONSTRAINT IF EXISTS a_check;',
        'ALTER TABLE a ALTER COLUMN b DROP DEFAULT;',
        'ALTER TABLE a ALTER COLUMN b DROP NOT NULL;',
        'ALTER TABLE a ALTER COLUMN b DROP IDENTITY IF EXISTS;',
        "ALTER TYPE network_type ADD VALUE IF NOT EXISTS 'x';",
      ].join('\n');
      expect(kinds(sql)).to.deep.equal([]);
    });

    it('catches dropped views, functions, types and schemas, and SET NOT NULL', () => {
      expect(kinds('DROP VIEW v;')).to.have.length(1);
      expect(kinds('DROP MATERIALIZED VIEW v;')).to.have.length(1);
      expect(kinds('DROP FUNCTION f();')).to.have.length(1);
      expect(kinds('DROP TYPE t;')).to.have.length(1);
      expect(kinds('ALTER TABLE a ALTER COLUMN memo SET NOT NULL;')).to.deep.equal([
        'SET NOT NULL',
      ]);
    });

    it("keeps scanning after an E'' string with a backslash-escaped quote", () => {
      expect(kinds("SELECT E'it\\'s';\nALTER TABLE a DROP COLUMN c;")).to.deep.equal([
        'DROP COLUMN',
      ]);
    });

    it('keeps scanning after an apostrophe inside a dollar-quoted body', () => {
      const sql = "COMMENT ON TABLE a IS $$Don't$$;\nALTER TABLE a DROP COLUMN c;";
      expect(kinds(sql)).to.deep.equal(['DROP COLUMN']);
      expect(kinds("COMMENT ON TABLE a IS $tag$it's$tag$;\nDROP TABLE b;")).to.deep.equal([
        'DROP TABLE',
      ]);
    });

    it('sees a statement after a -- inside a string in a function body', () => {
      expect(kinds("DO $$ BEGIN RAISE NOTICE 'a--b'; DROP TABLE t; END $$;")).to.deep.equal([
        'DROP TABLE',
      ]);
      expect(
        kinds('DO $$ BEGIN RAISE NOTICE $q$x -- y$q$; DROP TABLE t; END $$;'),
      ).to.have.length.greaterThan(0);
    });

    it('does not end an ALTER TABLE at a ; inside a dollar-quoted literal', () => {
      expect(kinds('ALTER TABLE a ADD COLUMN b text DEFAULT $$x;y$$, DROP c;')).to.deep.equal([
        'DROP COLUMN',
      ]);
    });

    it('covers ALTER FOREIGN TABLE, type attributes and non-ASCII column names', () => {
      expect(kinds('ALTER FOREIGN TABLE f DROP COLUMN c;')).to.deep.equal(['DROP COLUMN']);
      expect(kinds('ALTER TYPE t DROP ATTRIBUTE a;')).to.deep.equal(['DROP COLUMN']);
      expect(kinds('ALTER TYPE t ALTER ATTRIBUTE a TYPE int;')).to.deep.equal([
        'column type change (possible narrowing)',
      ]);
      expect(kinds('ALTER TABLE a ALTER COLUMN café TYPE int;')).to.deep.equal([
        'column type change (possible narrowing)',
      ]);
    });

    it('catches dropped sequences and domains, and ALTER DOMAIN ... SET NOT NULL', () => {
      expect(kinds('DROP SEQUENCE s;')).to.have.length(1);
      expect(kinds('DROP DOMAIN d;')).to.have.length(1);
      expect(kinds('ALTER DOMAIN d SET NOT NULL;')).to.deep.equal(['SET NOT NULL']);
    });
  });

  describe('hasAck', () => {
    it('ignores an acknowledgement inside a block comment or a string', () => {
      expect(breaking.hasAck('/*\n-- breaking-change-ack: old note\n*/\nSELECT 1;\n')).to.equal(
        false,
      );
      expect(breaking.hasAck("SELECT '\n-- breaking-change-ack: x\n';\n")).to.equal(false);
    });

    it('needs a reason after the marker', () => {
      expect(breaking.hasAck('-- breaking-change-ack: old code never reads it\n')).to.equal(true);
      expect(breaking.hasAck('-- breaking-change-ack:\n')).to.equal(false);
      expect(breaking.hasAck('SELECT 1; -- breaking-change-ack: trailing\n')).to.equal(false);
    });

    it('ignores an acknowledgement in the DOWN section', () => {
      expect(breaking.hasAck('SELECT 1;\n-- DOWN\n-- breaking-change-ack: rollback\n')).to.equal(
        false,
      );
    });
  });
});

describe('schema drift helpers', () => {
  describe('normalizeDump', () => {
    it('drops comments, settings, restrict keys and blank lines', () => {
      const dump = [
        '\\restrict abc123',
        '-- Dumped by pg_dump',
        "SET client_encoding = 'UTF8';",
        "SELECT pg_catalog.set_config('search_path', '', false);",
        '',
        'CREATE INDEX i ON public.t USING btree (a);   ',
        '\\unrestrict abc123',
      ].join('\n');
      expect(drift.normalizeDump(dump)).to.equal('CREATE INDEX i ON public.t USING btree (a);\n');
    });

    it('treats column order inside CREATE TABLE as irrelevant', () => {
      const a = 'CREATE TABLE public.t (\n    id integer NOT NULL,\n    b text\n);\n';
      const b = 'CREATE TABLE public.t (\n    b text,\n    id integer NOT NULL\n);\n';
      expect(drift.normalizeDump(a)).to.equal(drift.normalizeDump(b));
    });

    it('still sees a changed column', () => {
      const a = 'CREATE TABLE public.t (\n    b text\n);\n';
      const b = 'CREATE TABLE public.t (\n    b varchar(5)\n);\n';
      expect(drift.normalizeDump(a)).to.not.equal(drift.normalizeDump(b));
    });
  });

  describe('migrationsAfterBaseline', () => {
    const files = [
      '0001-2025-01-01-a.sql',
      '20261122-182320-base.sql',
      '20261201-000000-later.sql',
      '20261125-000000-next.sql',
    ];

    it('returns only files after the baseline, in run order', () => {
      expect(drift.migrationsAfterBaseline(files, '20261122-182320-base.sql')).to.deep.equal([
        '20261125-000000-next.sql',
        '20261201-000000-later.sql',
      ]);
    });

    it('fails closed when the baseline file is missing', () => {
      expect(() => drift.migrationsAfterBaseline(files, '20260101-000000-gone.sql')).to.throw(
        /not found/,
      );
    });

    it('points at a migration that exists in the repo', () => {
      const real = fs.readdirSync(path.join(repoRoot, 'migrations'));
      expect(real).to.include(drift.SCHEMA_SQL_SYNCED_THROUGH);
    });
  });

  describe('migrationsThroughBaseline', () => {
    const files = [
      '20261201-000000-later.sql',
      '20261122-182320-base.sql',
      '0001-2025-01-01-a.sql',
      '0039-2026-11-12-b.sql',
    ];

    it('returns the baseline and every file before it, in run order', () => {
      expect(drift.migrationsThroughBaseline(files, '20261122-182320-base.sql')).to.deep.equal([
        '0001-2025-01-01-a.sql',
        '0039-2026-11-12-b.sql',
        '20261122-182320-base.sql',
      ]);
    });

    it('fails closed when the baseline file is missing', () => {
      expect(() => drift.migrationsThroughBaseline(files, '20260101-000000-gone.sql')).to.throw(
        /not found/,
      );
    });
  });

  describe('register-schema-migrations', () => {
    const registerScript = path.join(repoRoot, 'scripts/register-schema-migrations.js');
    const { assertLocalTestDb, buildInsert } = require(registerScript);

    it('records every file, quoted, with its checksum and a rising applied_at', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yapbay-register-'));
      try {
        fs.writeFileSync(path.join(dir, '0001-2025-01-01-a.sql'), 'SELECT 1;\n');
        fs.writeFileSync(path.join(dir, "0002-2025-01-02-o'b.sql"), 'SELECT 1;\n');
        const sql = buildInsert(['0001-2025-01-01-a.sql', "0002-2025-01-02-o'b.sql"], dir);
        // sha256 of "SELECT 1;\n"
        const sum = 'b4e0497804e46e0a0b0b8c31975b062152d551bac49c3c2e80932567b4085dcd';
        expect(sql).to.equal(
          'INSERT INTO migrations (filename, checksum, environment, applied_at) VALUES\n' +
            `('0001-2025-01-01-a.sql', '${sum}', 'schema.sql', NOW() + INTERVAL '0 milliseconds'),\n` +
            `('0002-2025-01-02-o''b.sql', '${sum}', 'schema.sql', NOW() + INTERVAL '1 milliseconds')\n` +
            'ON CONFLICT (filename) DO NOTHING;\n',
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('accepts a local _test database', () => {
      for (const url of [
        'postgres://yapbay:yapbay@127.0.0.1:55432/yapbay_test',
        'postgres://yapbay:yapbay@localhost:5432/yapbay_test',
      ]) {
        expect(() => assertLocalTestDb(url), url).to.not.throw();
      }
    });

    it('refuses a remote host, a dbname override and a non-_test name', () => {
      expect(() =>
        assertLocalTestDb('postgres://yapbay:yapbay@db.example.com:5432/yapbay_test'),
      ).to.throw(/non-local/);
      expect(() =>
        assertLocalTestDb('postgres://yapbay:yapbay@127.0.0.1:5432/yapbay_test?dbname=yapbay'),
      ).to.throw(/dbname/);
      expect(() => assertLocalTestDb('postgres://yapbay:yapbay@127.0.0.1:5432/yapbay')).to.throw(
        /_test/,
      );
    });

    it('exits non-zero before connecting when the guard refuses', () => {
      const r = spawnSync('node', [registerScript, 'postgres://yapbay:yapbay@127.0.0.1:1/yapbay'], {
        encoding: 'utf8',
      });
      expect(r.status).to.equal(2);
      expect(r.stderr).to.match(/must end in _test/);
    });
  });

  describe('assertLocalUrl', () => {
    it('accepts local hosts', () => {
      for (const u of [
        'postgres://yapbay:yapbay@localhost:5432/x_test',
        'postgres://yapbay:yapbay@127.0.0.1:55432/x_test',
        'postgres://yapbay:yapbay@[::1]:5432/x_test',
      ]) {
        expect(() => drift.assertLocalUrl(u)).to.not.throw();
      }
    });

    it('refuses any other host', () => {
      expect(() =>
        drift.assertLocalUrl('postgres://yapbay:yapbay@db.example.com:5432/yapbay'),
      ).to.throw(/non-local/);
    });

    it('refuses a host override in the query string', () => {
      for (const param of ['host=db.example.com', 'hostaddr=10.0.0.1', 'service=prod']) {
        expect(() =>
          drift.assertLocalUrl(`postgres://yapbay:yapbay@localhost/postgres?${param}`),
        ).to.throw(/parameter/);
      }
    });
  });

  it('databaseUrl swaps only the database name', () => {
    expect(
      drift.databaseUrl('postgres://yapbay:yapbay@127.0.0.1:55432/yapbay_test', 'other_test'),
    ).to.equal('postgres://yapbay:yapbay@127.0.0.1:55432/other_test');
  });
});
