import { Client } from 'pg';

/**
 * Test-database safeguard, shared by the mocha root hook (src/tests/setup.ts)
 * and the standalone ts-node test scripts under scripts/.
 *
 * Throws unless POSTGRES_URL points at a database whose name ends in `_test`
 * (or the explicit `YAPBAY_TEST_DB_OVERRIDE=1` escape hatch is set). Also
 * throws outright if NODE_ENV is "production" or the host is listed in the
 * YAPBAY_PROD_DB_HOSTS blocklist; the override bypasses neither.
 *
 * Host and database name come from pg's own resolution of the URL (a Client
 * is constructed, never connected), so a `?host=` query parameter or a
 * PGHOST/PGDATABASE fallback is checked exactly as the pool will use it.
 *
 * Callers must load src/config/env first so this checks the same
 * POSTGRES_URL the pool will use.
 */
export function assertTestDatabase(): void {
  const url = process.env.POSTGRES_URL;
  if (!url) {
    throw new Error(
      '[test-guard] POSTGRES_URL is not set. Refusing to run without an explicit test DB.',
    );
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('[test-guard] NODE_ENV=production. Refusing to run.');
  }

  const override = process.env.YAPBAY_TEST_DB_OVERRIDE === '1';

  try {
    new URL(url);
  } catch {
    throw new Error('[test-guard] POSTGRES_URL is not a parseable URL.');
  }

  const target = new Client({ connectionString: url });
  const host = target.host;
  const dbName = target.database ?? '';

  const normaliseHost = (h: string) =>
    h
      .trim()
      .toLowerCase()
      .replace(/^\[(.*)\]$/, '$1')
      .replace(/\.$/, '');

  const prodHostBlocklist = (process.env.YAPBAY_PROD_DB_HOSTS ?? '')
    .split(',')
    .map(normaliseHost)
    .filter(Boolean);

  if (prodHostBlocklist.includes(normaliseHost(host))) {
    throw new Error(
      `[test-guard] DB host "${host}" is listed in YAPBAY_PROD_DB_HOSTS. Refusing to run.`,
    );
  }

  if (!/_test$/.test(dbName)) {
    if (override) {
      console.warn(
        `[test-guard] WARNING: DB name "${dbName}" does not end in _test but YAPBAY_TEST_DB_OVERRIDE=1. Proceeding anyway.`,
      );
    } else {
      throw new Error(
        `[test-guard] DB name "${dbName}" does not end in _test. Set YAPBAY_TEST_DB_OVERRIDE=1 to bypass (discouraged).`,
      );
    }
  }

  console.log(`[test-guard] OK — running against DB "${dbName}" on ${host}.`);
}
