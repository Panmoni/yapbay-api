# yapbay-api

Backend API for YapBay, a peer-to-peer crypto–fiat trading platform. Node.js + Express +
PostgreSQL. Buyers and sellers trade USDC through on-chain escrow (Solana devnet today; Celo is
disabled, see `docs/CELO_RE_ENABLEMENT.md`). The API records offers, trades, escrows and
transactions, and runs the jobs that watch escrow balances and auto-cancel expired trades.

**This is a money system.** Rows here mirror user funds held in escrow. Read
`.claude/rules/intent.md` before changing anything under `src/`, `migrations/` or `schema.sql`.

## Layout

| Path | What lives there |
|---|---|
| `src/server.ts` | Express app entry point |
| `src/routes/<domain>/` | Route handlers per domain (`accounts`, `offers`, `trades`, `escrows`, `transactions`, `admin`, `auth`, `health`) |
| `src/schemas/` | Zod request/response schemas; shared primitives in `src/schemas/primitives/` |
| `src/middleware/` | `validate`, `validateResponse`, `handler`, `idempotency`, auth, rate limits, error handling |
| `src/openapi/registrations/` | OpenAPI registrations, generated from the Zod schemas |
| `src/services/`, `src/listener/`, `src/jobs/` | Blockchain services, the on-chain event listener, scheduled jobs |
| `src/utils/decimalMath.ts` | BigInt micro-unit arithmetic for every amount |
| `src/utils/stateTransitions.ts` | The one source of valid trade state transitions |
| `migrations/` | Append-only SQL migrations; `schema.sql` is the full schema |
| `src/tests/` | Mocha suites; `setup.ts` refuses any database not named `*_test` |
| `docs/` | References, ADRs, runbooks — start at `docs/INDEX.md` |

## Run locally

```bash
corepack enable                 # once per machine; pnpm version is pinned in package.json
pnpm install
cp env.example .env             # then fill in values; never commit .env
pnpm start:dev                  # nodemon + ts-node on src/server.ts
pnpm test:connection            # checks the blockchain RPC connection
```

## Test locally

Unit-level suites need no database:

```bash
pnpm test:property              # property tests (decimal math, safe JSON)
pnpm test:contract              # OpenAPI contract tests
```

DB-backed suites run against the ephemeral Postgres in `docker-compose.test.yml` (port 55432):

```bash
docker compose -f docker-compose.test.yml up -d
scripts/test-db-bootstrap.sh    # applies schema.sql + migrations to yapbay_test
pnpm test                       # full mocha suite
pnpm test:integration           # *.integration.test.ts only
docker compose -f docker-compose.test.yml down -v
```

Put the test database URL in `.env.local` first:
`POSTGRES_URL=postgres://yapbay:yapbay@127.0.0.1:55432/yapbay_test`. The app loads `.env`,
`.env.<NODE_ENV>` and `.env.local` with override, so a `POSTGRES_URL=… pnpm test` shell prefix
loses to them.

The test-DB guard (`src/tests/utils/testDbGuard.ts`) aborts any run whose database name lacks
`_test`, whose `host` or `host:port` is in `YAPBAY_PROD_DB_HOSTS`, whose host is not local while
that list is empty, or with `NODE_ENV=production`. Never point a test or script at a production
database. Details: `src/tests/TESTING.md`.

## Migrate locally

```bash
pnpm migration:new <words>      # new UTC-timestamped migration file
pnpm check:migrations           # validates every migration filename
pnpm check:pre-migration-audit  # audits migrations added since main before they run
pnpm migrate:status             # pending vs applied
pnpm migrate:dry-run            # what would run
pnpm migrate                    # apply pending migrations to the database in POSTGRES_URL
pnpm migrate:health             # verify schema matches migration expectations
```

Production migrations are George's, run by hand before a deploy (`docs/migrations/MIGRATION_POLICY.md`).
An agent adds the migration file and stops there. Rules: `.claude/rules/database-migrations.md`.

## Checks before a commit

`.claude/dod.md` lists each done-condition with the command that proves it. CI
(`.github/workflows/ci.yml`) runs lint, `tsc --noEmit`, `pnpm run audit:gate`, `check:coercion`,
property, contract, integration and full mocha suites.

## Rules for agents

- `.claude/rules/intent.md` — what wins when values conflict (correctness over speed).
- `.claude/rules/database-migrations.md` — `migrations/**`, `schema.sql`.
- `.claude/rules/api-patterns.md` — `src/routes/**`, `src/schemas/**`, `src/middleware/**`.
- `.claude/skills/` — step-by-step skills for routine work: `generate-migration`,
  `pre-migration-audit`, `check-schema-sync`, `add-endpoint`, `sync-openapi`,
  `diagnose-test-failure`. Each ends with its proof commands from `.claude/dod.md`.
- `.claude/hooks/` — guardrails described in `README.md` § "Claude Code Hooks". `schema.sql`,
  `.env*` and existing migrations are blocked from agent edits.
- Pushing `main` deploys production (`.github/workflows/deploy.yml`). Never push `main`,
  run `pnpm deploy*` or touch the production host without George.
- Never send a transaction to mainnet. Devnet or a local validator only.
- Commit subjects follow commitlint (`.commitlintrc.json`): conventional type plus a required
  scope. Linear-tracked work puts the key first in the subject, e.g.
  `fix(auth): PAN-158 send the admin login rate limit as rate_limit_exceeded`.
- `docs/scratch/notes.md` is George's scratchpad. Never write to it.
