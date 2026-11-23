#!/usr/bin/env bash
# Apply schema + migrations to the ephemeral test Postgres started by
# docker-compose.test.yml. Safe to rerun: on a database it already
# bootstrapped it skips schema.sql and only applies newer migrations. It
# refuses a non-empty database with no recorded migrations.
#
# Usage:
#   docker compose -f docker-compose.test.yml up -d
#   scripts/test-db-bootstrap.sh
#   pnpm test

set -euo pipefail

TEST_DB_URL="${TEST_POSTGRES_URL:-postgres://yapbay:yapbay@127.0.0.1:55432/yapbay_test}"

if ! command -v psql >/dev/null 2>&1; then
  echo "psql not found in PATH. Install postgresql-client first." >&2
  exit 1
fi

# Wait for the DB to accept connections (the compose healthcheck is faster,
# but when someone runs this against an arbitrary URL we poll directly).
for i in $(seq 1 30); do
  if PGPASSWORD=yapbay psql "$TEST_DB_URL" -c 'SELECT 1' >/dev/null 2>&1; then
    break
  fi
  sleep 1
  if [ "$i" -eq 30 ]; then
    echo "DB at $TEST_DB_URL not reachable after 30s." >&2
    exit 1
  fi
done

# Refuse anything but a local *_test database before touching it. migrate.js
# has no such check, and every path below ends in it.
node -e 'require("./scripts/register-schema-migrations").assertLocalTestDb(process.argv[1])' \
  "$TEST_DB_URL"

psql_scalar() {
  PGPASSWORD=yapbay psql "$TEST_DB_URL" -X -tA -v ON_ERROR_STOP=1 -c "$1"
}

# schema.sql only loads into an empty database, so pick the path from what the
# database already holds: nothing (bootstrap it), a migrations table with
# records (bootstrapped before: only run newer migrations), or anything else
# (a partial or foreign schema: refuse rather than guess).
public_tables=$(psql_scalar \
  "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'")
# Postgres resolves every table a query names before running it, so the count
# needs its own query once the table is known to exist.
recorded_migrations=0
if [ "$(psql_scalar "SELECT to_regclass('public.migrations') IS NOT NULL")" = "t" ]; then
  recorded_migrations=$(psql_scalar "SELECT COUNT(*) FROM public.migrations")
fi

if [ "$public_tables" -eq 0 ]; then
  echo "bootstrap: applying schema.sql"
  PGPASSWORD=yapbay psql "$TEST_DB_URL" -v ON_ERROR_STOP=1 -f schema.sql

  # Record the migrations schema.sql already contains, or migrate.js finds the
  # core tables with an empty migrations table and refuses to run.
  echo "bootstrap: recording migrations contained in schema.sql"
  PGPASSWORD=yapbay node scripts/register-schema-migrations.js "$TEST_DB_URL"
elif [ "$recorded_migrations" -gt 0 ]; then
  echo "bootstrap: already bootstrapped ($recorded_migrations migrations recorded); skipping schema.sql"
else
  echo "bootstrap: $TEST_DB_URL has $public_tables tables but no recorded migrations." >&2
  echo "Refusing to load schema.sql on top of it. Recreate the database (docker compose -f docker-compose.test.yml down -v) and rerun." >&2
  exit 1
fi

# The migration runner handles idempotency + drift detection. Point it at the
# test DB via POSTGRES_URL so it doesn't touch anything else.
echo "bootstrap: running migrations via scripts/migrate.js"
YAPBAY_TEST_DB_OVERRIDE=1 POSTGRES_URL="$TEST_DB_URL" node scripts/migrate.js

echo "bootstrap: ready at $TEST_DB_URL"
