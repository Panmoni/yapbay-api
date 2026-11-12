// Load env exactly as src/db does, so the guard checks the pool's POSTGRES_URL.
import '../config/env';
import { assertTestDatabase } from './utils/testDbGuard';

/**
 * Test-database safeguard (see ./utils/testDbGuard.ts for the rules).
 *
 * Uses Mocha's root hooks plugin pattern (exported `mochaHooks`) so it runs
 * inside the Mocha lifecycle. A bare `before()` call at the top level throws
 * at require-time because Mocha globals aren't defined yet.
 *
 * Registered via .mocharc.json so every `npm test*` invocation runs it before
 * any test body executes.
 */
export const mochaHooks = {
  beforeAll() {
    assertTestDatabase();
  },
};
