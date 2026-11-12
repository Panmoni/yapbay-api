import { expect } from 'chai';
import { assertTestDatabase } from './testDbGuard';

const KEYS = [
  'POSTGRES_URL',
  'NODE_ENV',
  'YAPBAY_TEST_DB_OVERRIDE',
  'YAPBAY_PROD_DB_HOSTS',
  'PGHOST',
  'PGDATABASE',
] as const;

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

  const run = (env: Partial<Record<(typeof KEYS)[number], string>>) => {
    Object.assign(process.env, env);
    return () => assertTestDatabase();
  };

  it('allows a _test database', () => {
    expect(run({ POSTGRES_URL: 'postgresql://u:p@localhost:5432/yapbay_test' })).not.to.throw();
  });

  it('refuses when POSTGRES_URL is unset', () => {
    expect(run({})).to.throw(/POSTGRES_URL is not set/);
  });

  it('refuses NODE_ENV=production even with a _test name and the override', () => {
    expect(
      run({
        POSTGRES_URL: 'postgresql://u:p@localhost:5432/yapbay_test',
        NODE_ENV: 'production',
        YAPBAY_TEST_DB_OVERRIDE: '1',
      }),
    ).to.throw(/NODE_ENV=production/);
  });

  it('refuses a database name without the _test suffix', () => {
    expect(run({ POSTGRES_URL: 'postgresql://u:p@localhost:5432/yapbay' })).to.throw(
      /does not end in _test/,
    );
  });

  it('lets the override bypass only the name check', () => {
    expect(
      run({ POSTGRES_URL: 'postgresql://u:p@localhost:5432/yapbay', YAPBAY_TEST_DB_OVERRIDE: '1' }),
    ).not.to.throw();
    expect(
      run({
        POSTGRES_URL: 'postgresql://u:p@db.prod:5432/yapbay',
        YAPBAY_PROD_DB_HOSTS: 'db.prod',
      }),
    ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
  });

  it('ignores the override when the caller disallows it', () => {
    Object.assign(process.env, {
      POSTGRES_URL: 'postgresql://u:p@localhost:5432/yapbay',
      YAPBAY_TEST_DB_OVERRIDE: '1',
    });
    expect(() => assertTestDatabase({ allowOverride: false })).to.throw(/not honoured/);
  });

  it('checks a ?host= query parameter, not the URL hostname', () => {
    expect(
      run({
        POSTGRES_URL: 'postgresql://u:p@localhost:5432/app_test?host=DB.Prod.',
        YAPBAY_PROD_DB_HOSTS: 'db.prod',
      }),
    ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
  });

  it('checks the PGHOST fallback when the URL has no host', () => {
    expect(
      run({
        POSTGRES_URL: 'postgres:///x_test',
        PGHOST: 'db.prod',
        YAPBAY_PROD_DB_HOSTS: 'db.prod',
      }),
    ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
  });

  it('matches bracketed IPv6 hosts against an unbracketed blocklist entry', () => {
    expect(
      run({ POSTGRES_URL: 'postgresql://u:p@[::1]:5432/a_test', YAPBAY_PROD_DB_HOSTS: '::1' }),
    ).to.throw(/YAPBAY_PROD_DB_HOSTS/);
  });
});
