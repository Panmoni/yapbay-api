/**
 * Side-effect import for standalone test scripts: loads env exactly as the app
 * does, then refuses to continue unless POSTGRES_URL is a test database.
 *
 * Import it FIRST in the script, before src/db or any service, so the guard
 * runs before a pool, DB connection or chain connection exists.
 *
 * YAPBAY_TEST_DB_OVERRIDE is not honoured: these scripts commit and cancel
 * trades, so a non-_test database is always refused.
 */
import '../../src/config/env';
import { assertTestDatabase } from '../../src/tests/utils/testDbGuard';

assertTestDatabase({ allowOverride: false });
