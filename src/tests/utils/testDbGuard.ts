/**
 * Test-database safeguard, shared by the mocha root hook (src/tests/setup.ts)
 * and the standalone ts-node test scripts under scripts/.
 *
 * Throws unless POSTGRES_URL points at a database whose name ends in `_test`
 * (or the explicit `YAPBAY_TEST_DB_OVERRIDE=1` escape hatch is set). Also
 * throws outright if NODE_ENV is "production" or the URL host is listed in the
 * YAPBAY_PROD_DB_HOSTS blocklist; the override bypasses neither.
 *
 * Callers must load env first (dotenv / src/config/env) so this checks the
 * same POSTGRES_URL the pool will use.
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

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('[test-guard] POSTGRES_URL is not a parseable URL.');
  }

  const prodHostBlocklist = (process.env.YAPBAY_PROD_DB_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);

  if (prodHostBlocklist.includes(parsed.hostname)) {
    throw new Error(
      `[test-guard] POSTGRES_URL host "${parsed.hostname}" is listed in YAPBAY_PROD_DB_HOSTS. Refusing to run.`,
    );
  }

  const dbName = parsed.pathname.replace(/^\//, '');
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

  console.log(`[test-guard] OK — running against DB "${dbName}" on ${parsed.hostname}.`);
}
