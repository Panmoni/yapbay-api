/**
 * Side-effect import for standalone test scripts: loads env exactly as the app
 * does, then refuses to continue unless POSTGRES_URL is a test database.
 *
 * Import it FIRST in the script, before src/db or any service, so the guard
 * runs before a pool, DB connection or chain connection exists.
 */
import '../../src/config/env';
import { assertTestDatabase } from '../../src/tests/utils/testDbGuard';

assertTestDatabase();
