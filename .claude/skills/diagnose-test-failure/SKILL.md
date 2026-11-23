---
name: diagnose-test-failure
description: Chase a failing yapbay-api test to its root cause — pick the right mocha profile, reproduce one file, check the test-DB guard and fixtures, fix the code or the test without weakening a guard. Use for "this test fails", "CI is red on tests", "mocha error".
---

# Diagnose a test failure

Test setup and the test-DB guard: `src/tests/TESTING.md` and `CLAUDE.md` § "Test locally".

## Steps

1. **Find the profile.** The file name decides which mocha config runs it and whether it
   needs a database:

   | File | Command | Database |
   |---|---|---|
   | `*.unit.test.ts` | `pnpm test:unit` | no |
   | `*.property.test.ts` | `pnpm test:property` | no |
   | `*.contract.test.ts` | `pnpm test:contract` | no |
   | `*.integration.test.ts` | `pnpm test:integration` | local `yapbay_test` |
   | any other `*.test.ts` | `pnpm test` (`.mocharc.json`) | local `yapbay_test` |

2. **Reproduce that one file**, never the whole suite first:

   ```bash
   pnpm exec mocha --no-config -r ts-node/register src/tests/<file>.test.ts   # no-DB profiles
   pnpm exec mocha src/tests/<file>.test.ts                                   # DB profiles
   ```

   Narrow further with `--grep '<test name>'`.

3. **Check the usual causes first:**
   - **`Cannot find module '…/src/…' imported from …test.ts`** with an ESM stack
     (`esm-utils.js`) — misleading. ts-node failed to compile, and mocha retried the file as
     ESM. See the real error:
     `NODE_ENV=test node -r ts-node/register -e "require('./src/tests/<file>.test.ts')"`.
     `Cannot find module '<package>'` there means a stale install: when
     `cmp -s node_modules/.pnpm/lock.yaml pnpm-lock.yaml` fails, run
     `pnpm install --frozen-lockfile`.
   - **The guard aborts the run** — `POSTGRES_URL` is not a `*_test` database. `.env`,
     `.env.<NODE_ENV>` and `.env.local` load with override, so a shell prefix loses to them:
     put `POSTGRES_URL=postgres://yapbay:yapbay@127.0.0.1:55432/yapbay_test` in `.env.local`.
     Agent sessions cannot write `.env*` files (a hook blocks it): ask George to add that line.
   - **Database missing or stale** — start `docker compose -f docker-compose.test.yml up -d`,
     then `scripts/test-db-bootstrap.sh`. A new migration that is not yet in `schema.sql`
     breaks the bootstrap the same way.
   - **Contract test** — a route or schema changed without its OpenAPI registration: run the
     `sync-openapi` skill.
   - **Order dependence** — the file passes alone and fails in the suite: look for shared
     rows, module state or timers that an earlier file leaves behind.
   - **Legacy Solana suites** need live devnet and are outside the CI-required set; never
     point them at mainnet.

4. **Fix the root cause.** For a hard or intermittent failure, follow the `diagnose` loop:
   reproduce, minimise, hypothesise, instrument, fix, add a regression test. Never loosen an
   assertion, skip a test, or weaken the test-DB guard, auth, rate limits or validation to get
   green. Fix the code, or fix a test that asserts the wrong thing and say why.

5. **Rerun the file, then its whole profile.**

## Proof (matches `.claude/dod.md`)

| Done when | Command |
|---|---|
| The failing spec passes | `pnpm exec mocha src/tests/<file>.test.ts` (add `--no-config -r ts-node/register` for no-DB profiles) |
| Its profile passes | the profile command from step 1 |

Never run any test against a shared or production database.
