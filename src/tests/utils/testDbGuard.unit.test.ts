import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';
import { assertTestDatabase } from './testDbGuard';

const KEYS = [
  'POSTGRES_URL',
  'NODE_ENV',
  'YAPBAY_TEST_DB_OVERRIDE',
  'YAPBAY_PROD_DB_HOSTS',
  'PGHOST',
  'PGPORT',
  'PGDATABASE',
] as const;

type TestEnv = Partial<Record<(typeof KEYS)[number], string>>;

describe('assertTestDatabase', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    }
  });

  /** `env` is the environment after the .env files loaded; `launch` is the shell's. */
  const run = (env: TestEnv, launch: TestEnv = env) => {
    Object.assign(process.env, env);
    return () => assertTestDatabase({ launch });
  };

  it('allows a _test database', () => {
    expect(
      run({ POSTGRES_URL: 'postgresql://yapbay:yapbay@localhost:5432/yapbay_test' }),
    ).not.to.throw();
  });

  it('refuses when POSTGRES_URL is unset', () => {
    expect(run({})).to.throw(/POSTGRES_URL is not set/);
  });

  it('refuses NODE_ENV=production even with a _test name and the override', () => {
    expect(
      run({
        POSTGRES_URL: 'postgresql://yapbay:yapbay@localhost:5432/yapbay_test',
        NODE_ENV: 'production',
        YAPBAY_TEST_DB_OVERRIDE: '1',
      }),
    ).to.throw(/NODE_ENV=production/);
  });

  it('refuses when only one of the launch and loaded NODE_ENV is production', () => {
    const POSTGRES_URL = 'postgresql://yapbay:yapbay@localhost:5432/yapbay_test';
    expect(run({ POSTGRES_URL, NODE_ENV: 'development' }, { NODE_ENV: 'production' })).to.throw(
      /NODE_ENV=production/,
    );
    expect(run({ POSTGRES_URL, NODE_ENV: 'production' }, { NODE_ENV: 'test' })).to.throw(
      /NODE_ENV=production/,
    );
  });

  it('refuses a database name without the _test suffix', () => {
    expect(run({ POSTGRES_URL: 'postgresql://yapbay:yapbay@localhost:5432/yapbay' })).to.throw(
      /does not end in _test/,
    );
  });

  it('lets the override bypass only the name check', () => {
    expect(
      run({
        POSTGRES_URL: 'postgresql://yapbay:yapbay@localhost:5432/yapbay',
        YAPBAY_TEST_DB_OVERRIDE: '1',
      }),
    ).not.to.throw();
    expect(
      run({
        POSTGRES_URL: 'postgresql://yapbay:yapbay@db.prod:5432/yapbay',
        YAPBAY_PROD_DB_HOSTS: 'db.prod',
        YAPBAY_TEST_DB_OVERRIDE: '1',
      }),
    ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
    expect(
      run({
        POSTGRES_URL: 'postgresql://yapbay:yapbay@db.example:5432/yapbay',
        YAPBAY_PROD_DB_HOSTS: '',
        YAPBAY_TEST_DB_OVERRIDE: '1',
      }),
    ).to.throw(/is not local/);
  });

  it('ignores an override that was not set at launch', () => {
    expect(
      run(
        {
          POSTGRES_URL: 'postgresql://yapbay:yapbay@localhost:5432/yapbay',
          YAPBAY_TEST_DB_OVERRIDE: '1',
        },
        {},
      ),
    ).to.throw(/does not end in _test/);
  });

  it('ignores the override when the caller disallows it', () => {
    Object.assign(process.env, {
      POSTGRES_URL: 'postgresql://yapbay:yapbay@localhost:5432/yapbay',
    });
    expect(() =>
      assertTestDatabase({ allowOverride: false, launch: { YAPBAY_TEST_DB_OVERRIDE: '1' } }),
    ).to.throw(/not honoured/);
  });

  describe('with an empty blocklist', () => {
    for (const host of ['127.0.0.1', '[::1]', 'localhost', 'LOCALHOST.']) {
      it(`allows ${host}`, () => {
        expect(
          run({ POSTGRES_URL: `postgresql://yapbay:yapbay@${host}:5432/a_test` }),
        ).not.to.throw();
      });
    }

    for (const blocklist of [undefined, '', ' , ']) {
      it(`refuses a remote host when the blocklist is ${JSON.stringify(blocklist)}`, () => {
        const env: TestEnv = { POSTGRES_URL: 'postgresql://yapbay:yapbay@db.example:5432/a_test' };
        if (blocklist !== undefined) {
          env.YAPBAY_PROD_DB_HOSTS = blocklist;
        }
        expect(run(env)).to.throw(/is not local/);
      });
    }

    it('refuses a remote PGHOST fallback', () => {
      expect(run({ POSTGRES_URL: 'postgres:///a_test', PGHOST: 'db.example' })).to.throw(
        /is not local/,
      );
    });
  });

  describe('with a blocklist', () => {
    const blocked = (url: string, hosts: string, extra: TestEnv = {}) =>
      run({ POSTGRES_URL: url, YAPBAY_PROD_DB_HOSTS: hosts, ...extra });

    it('allows a remote host that is not listed', () => {
      expect(
        blocked('postgresql://yapbay:yapbay@ci.example:5432/a_test', 'db.prod'),
      ).not.to.throw();
    });

    it('matches a host:port entry on that port only', () => {
      const hosts = 'db.prod, 127.0.0.1:5432';
      expect(blocked('postgresql://yapbay:yapbay@127.0.0.1:5432/a_test', hosts)).to.throw(
        /YAPBAY_PROD_DB_HOSTS/,
      );
      expect(blocked('postgresql://yapbay:yapbay@127.0.0.1:55432/a_test', hosts)).not.to.throw();
    });

    it('matches a host-only entry on every port', () => {
      expect(blocked('postgresql://yapbay:yapbay@db.prod:6543/a_test', 'db.prod')).to.throw(
        /YAPBAY_PROD_DB_HOSTS/,
      );
    });

    it("compares against pg's default port and its PGPORT fallback", () => {
      expect(blocked('postgresql://yapbay:yapbay@db.prod/a_test', 'db.prod:5432')).to.throw(
        /YAPBAY_PROD_DB_HOSTS/,
      );
      expect(
        blocked('postgresql://yapbay:yapbay@db.prod/a_test', 'db.prod:6000', { PGPORT: '6000' }),
      ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
    });

    it('treats the loopback names as one host', () => {
      expect(
        blocked('postgresql://yapbay:yapbay@localhost:5432/a_test', '127.0.0.1:5432'),
      ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
      expect(blocked('postgresql://yapbay:yapbay@[::1]:5432/a_test', 'localhost:5432')).to.throw(
        /YAPBAY_PROD_DB_HOSTS/,
      );
    });

    it('accepts IPv6 entries, bare or bracketed with a port', () => {
      expect(blocked('postgresql://yapbay:yapbay@[::1]:5432/a_test', '::1')).to.throw(
        /YAPBAY_PROD_DB_HOSTS/,
      );
      expect(
        blocked('postgresql://yapbay:yapbay@[fd00::5]:5432/a_test', '[fd00::5]:5432'),
      ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
      expect(
        blocked('postgresql://yapbay:yapbay@[fd00::5]:55432/a_test', '[fd00::5]:5432'),
      ).not.to.throw();
    });

    it('refuses to run on an entry it cannot parse', () => {
      const malformed = [
        'db.prod:',
        'db.prod:abc',
        'db.prod:99999',
        ':5432',
        '[::1',
        '[db.prod]:5432',
        'db.prod:5432:',
        'db.prod:5432;db2.prod:5432',
        'db.prod:5432 db2.prod:5432',
        'db.prod db2.prod',
        'user@db.prod:5432',
        'db.prod/yapbay',
        '*.prod',
      ];
      for (const entry of malformed) {
        expect(blocked('postgresql://yapbay:yapbay@localhost:5432/a_test', entry), entry).to.throw(
          /not a host or host:port/,
        );
      }
    });

    it('does not print a connection string pasted into the blocklist', () => {
      const url = 'postgresql://yapbay:yapbay@db.prod:5432/yapbay';
      expect(blocked('postgresql://yapbay:yapbay@localhost:5432/a_test', `ok.example,${url}`))
        .to.throw(/entry 2 is not a host/)
        .with.property('message')
        .that.does.not.contain('yapbay:yapbay');
    });

    it('matches a local entry against every other way to reach this machine', () => {
      const targets = [
        '/var/run/postgresql',
        '0.0.0.0',
        '0',
        '127.1',
        '127.0.0.2',
        '::',
        '::ffff:127.0.0.1',
        '0:0:0:0:0:0:0:1',
      ];
      for (const host of targets) {
        const url = `postgresql://yapbay:yapbay@db.example:5432/a_test?host=${host}`;
        expect(blocked(url, '127.0.0.1:5432'), host).to.throw(/YAPBAY_PROD_DB_HOSTS/);
      }
      expect(
        blocked('postgres:///a_test', '127.0.0.1:5432', { PGHOST: '/var/run/postgresql' }),
      ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
    });

    it('matches an IPv6 entry however it is written', () => {
      const url = 'postgresql://yapbay:yapbay@[fd00::5]:5432/a_test';
      for (const entry of ['[fd00:0:0:0:0:0:0:5]:5432', 'fd00:0::5']) {
        expect(blocked(url, entry), entry).to.throw(/YAPBAY_PROD_DB_HOSTS/);
      }
    });

    it("keeps the shell's entries when a .env file replaces or blanks the list", () => {
      const POSTGRES_URL = 'postgresql://yapbay:yapbay@localhost:5432/a_test';
      for (const loaded of ['', 'other.prod']) {
        expect(
          run(
            { POSTGRES_URL, YAPBAY_PROD_DB_HOSTS: loaded },
            { YAPBAY_PROD_DB_HOSTS: '127.0.0.1:5432' },
          ),
        ).to.throw(/is listed in YAPBAY_PROD_DB_HOSTS/);
      }
    });

    it('checks a ?host= query parameter, not the URL hostname', () => {
      expect(
        blocked('postgresql://yapbay:yapbay@localhost:5432/app_test?host=DB.Prod.', 'db.prod'),
      ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
    });

    it('checks the PGHOST fallback when the URL has no host', () => {
      expect(blocked('postgres:///x_test', 'db.prod', { PGHOST: 'db.prod' })).to.throw(
        /YAPBAY_PROD_DB_HOSTS/,
      );
    });
  });
});

/** Runs the real entry point in a child process, in a directory with its own .env files. */
describe('requireTestDb and setup.ts with .env files', function () {
  this.timeout(60_000);

  const repo = path.resolve(__dirname, '../../..');
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-db-guard-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const launch = (body: string, files: Record<string, string>, shell: TestEnv) => {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      JWT_SECRET: 'x',
      TS_NODE_PROJECT: path.join(repo, 'tsconfig.json'),
      TS_NODE_TRANSPILE_ONLY: 'true',
    };
    for (const k of KEYS) {
      delete env[k];
    }
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['-r', path.join(repo, 'node_modules/ts-node/register'), '-e', body],
      { cwd: dir, env: { ...env, ...shell }, encoding: 'utf8' },
    );
    return { status, output: stdout + stderr };
  };

  const script = `require(${JSON.stringify(path.join(repo, 'scripts/lib/requireTestDb'))})`;
  const mocha = `require(${JSON.stringify(path.join(repo, 'src/tests/setup'))}).mochaHooks.beforeAll()`;
  const testUrl = 'POSTGRES_URL=postgres://yapbay:yapbay@127.0.0.1:55432/yapbay_test\n';
  const otherUrl = 'POSTGRES_URL=postgres://yapbay:yapbay@127.0.0.1:55432/yapbay\n';

  for (const [name, body] of Object.entries({ script, mocha })) {
    it(`${name}: runs against a test database`, () => {
      const r = launch(body, { '.env.local': testUrl }, {});
      expect(r.status, r.output).to.equal(0);
      expect(r.output).to.contain('[test-guard] OK');
    });

    it(`${name}: refuses a NODE_ENV=production launch that .env resets`, () => {
      const r = launch(
        body,
        { '.env': `NODE_ENV=development\n${testUrl}` },
        { NODE_ENV: 'production' },
      );
      expect(r.status, r.output).not.to.equal(0);
      expect(r.output).to.contain('NODE_ENV=production');
    });
  }

  it('mocha: ignores an override set in .env.local, honours one from the shell', () => {
    const files = { '.env.local': `YAPBAY_TEST_DB_OVERRIDE=1\n${otherUrl}` };
    const fromFile = launch(mocha, files, {});
    expect(fromFile.status, fromFile.output).not.to.equal(0);
    expect(fromFile.output).to.contain('does not end in _test');

    const fromShell = launch(mocha, files, { YAPBAY_TEST_DB_OVERRIDE: '1' });
    expect(fromShell.status, fromShell.output).to.equal(0);
  });
});
