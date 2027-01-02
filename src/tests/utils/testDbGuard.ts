import { Client } from 'pg';
import { type LaunchEnv, launchEnv } from '../../config/launchEnv';

const LOCAL_HOSTS = ['127.0.0.1', '::1', 'localhost'];

function normaliseHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');
}

interface BlockedHost {
  host: string;
  /** Undefined blocks every port. */
  port?: number;
}

/**
 * Parses one YAPBAY_PROD_DB_HOSTS entry: `host`, `host:port`, `::1`, `[::1]`
 * or `[::1]:port`. Throws on anything else, because an entry that can never
 * match would silently leave prod unlisted.
 */
function parseBlockedHost(entry: string): BlockedHost {
  const match =
    /^(\[[^[\]]+\]|[^:[\]]+)(?::(\d+))?$/.exec(entry) ?? /^([^[\]]*:[^[\]]*:[^[\]]*)$/.exec(entry);
  const host = normaliseHost(match?.[1] ?? '');
  const port = match?.[2] === undefined ? undefined : Number(match[2]);
  if (!host || (port !== undefined && (port < 1 || port > 65_535))) {
    throw new Error(
      `[test-guard] YAPBAY_PROD_DB_HOSTS entry "${entry}" is not a host or host:port. Refusing to run.`,
    );
  }
  return { host, port };
}

/** The loopback names reach the same server, so listing one lists them all. */
function isSameHost(a: string, b: string): boolean {
  return a === b || (LOCAL_HOSTS.includes(a) && LOCAL_HOSTS.includes(b));
}

/**
 * Test-database safeguard, shared by the mocha root hook (src/tests/setup.ts)
 * and the standalone ts-node test scripts under scripts/.
 *
 * Throws unless POSTGRES_URL points at a database whose name ends in `_test`
 * (or the explicit `YAPBAY_TEST_DB_OVERRIDE=1` escape hatch was set in the
 * shell and the caller allows it; standalone scripts pass
 * `allowOverride: false`). The override bypasses nothing else. Also throws if:
 *
 * - NODE_ENV is "production", either now or at launch. `.env` loads with
 *   override, so it can reset the value the shell passed.
 * - the target matches a `host` or `host:port` entry in YAPBAY_PROD_DB_HOSTS.
 * - YAPBAY_PROD_DB_HOSTS is empty and the host is not a loopback name.
 *
 * Host, port and database name come from pg's own resolution of the URL (a
 * Client is constructed, never connected), so a `?host=` query parameter or a
 * PGHOST/PGPORT/PGDATABASE fallback is checked exactly as the pool will use it.
 *
 * Callers must load src/config/env first so this checks the same
 * POSTGRES_URL the pool will use.
 */
export function assertTestDatabase({
  allowOverride = true,
  launch = launchEnv,
}: {
  allowOverride?: boolean;
  /** The shell's values, before any .env file loaded. Only tests pass this. */
  launch?: LaunchEnv;
} = {}): void {
  const url = process.env.POSTGRES_URL;
  if (!url) {
    throw new Error(
      '[test-guard] POSTGRES_URL is not set. Refusing to run without an explicit test DB.',
    );
  }

  if (process.env.NODE_ENV === 'production' || launch.NODE_ENV === 'production') {
    throw new Error('[test-guard] NODE_ENV=production. Refusing to run.');
  }

  const overrideSet = launch.YAPBAY_TEST_DB_OVERRIDE === '1';

  try {
    new URL(url);
  } catch {
    throw new Error('[test-guard] POSTGRES_URL is not a parseable URL.');
  }

  const target = new Client({ connectionString: url });
  const host = normaliseHost(target.host);
  const dbName = target.database ?? '';
  const where = `"${dbName}" on ${target.host}:${target.port}`;

  const blocklist = (process.env.YAPBAY_PROD_DB_HOSTS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(parseBlockedHost);

  if (blocklist.length === 0 && !LOCAL_HOSTS.includes(host)) {
    throw new Error(
      `[test-guard] DB ${where}: host is not local and YAPBAY_PROD_DB_HOSTS is empty. List the production hosts there to use a remote test DB. Refusing to run.`,
    );
  }

  const isBlocked = blocklist.some(
    (b) => isSameHost(b.host, host) && (b.port === undefined || b.port === target.port),
  );
  if (isBlocked) {
    throw new Error(
      `[test-guard] DB ${where}: host is listed in YAPBAY_PROD_DB_HOSTS. Refusing to run.`,
    );
  }

  if (!/_test$/.test(dbName)) {
    if (overrideSet && allowOverride) {
      console.warn(
        `[test-guard] WARNING: DB ${where} does not end in _test but YAPBAY_TEST_DB_OVERRIDE=1. Proceeding anyway.`,
      );
    } else {
      const hint = allowOverride
        ? 'Set YAPBAY_TEST_DB_OVERRIDE=1 in the shell, not in a .env file, to bypass (discouraged).'
        : 'YAPBAY_TEST_DB_OVERRIDE is not honoured here.';
      throw new Error(
        `[test-guard] DB ${where} does not end in _test. .env, .env.<NODE_ENV> and .env.local override the shell's POSTGRES_URL. ${hint}`,
      );
    }
  }

  console.log(`[test-guard] OK — running against DB ${where}.`);
}
