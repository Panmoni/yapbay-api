/**
 * The values the process was launched with, read before any `.env` file can
 * replace them. `./env` imports this module first, so it always runs ahead of
 * dotenv. Only the test-DB guard reads it (src/tests/utils/testDbGuard.ts).
 */
export interface LaunchEnv {
  NODE_ENV?: string;
  YAPBAY_PROD_DB_HOSTS?: string;
  YAPBAY_TEST_DB_OVERRIDE?: string;
}

export const launchEnv: Readonly<LaunchEnv> = Object.freeze({
  NODE_ENV: process.env.NODE_ENV,
  YAPBAY_PROD_DB_HOSTS: process.env.YAPBAY_PROD_DB_HOSTS,
  YAPBAY_TEST_DB_OVERRIDE: process.env.YAPBAY_TEST_DB_OVERRIDE,
});
