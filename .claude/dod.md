# Definition of done

A change is done when every line that applies holds, each proven by its command run fresh
in this session. CI (`.github/workflows/ci.yml`) reruns most of them; passing locally first
is still required.

## Every change

| Done when | Proof |
|---|---|
| Lint and format are clean | `pnpm lint` |
| The whole project type-checks | `pnpm exec tsc --noEmit` |
| No amount is coerced to a JS number in routes, schemas or middleware | `pnpm check:coercion` |
| Shell scripts pass shellcheck | `pnpm lint:shell` |
| No moderate-or-worse advisory in dependencies outside the allowlist | `pnpm run audit:gate --audit-level moderate` |
| Property tests pass | `pnpm test:property` |
| OpenAPI document matches the routes | `pnpm test:contract` |
| Only the intended files changed | `git status --short` and `git diff --stat main` |

## Code that touches the database

Run against the local `docker-compose.test.yml` Postgres (`yapbay_test`), set up as in
`CLAUDE.md` § "Test locally". Never against a shared or production database.

| Done when | Proof |
|---|---|
| Full mocha suite passes | `pnpm test` |
| Integration suite passes | `pnpm test:integration` |
| Every new or changed behaviour has a test that fails without the change | the named spec, e.g. `pnpm exec mocha src/tests/<file>.test.ts` |

## Migrations

| Done when | Proof |
|---|---|
| Every migration filename is valid and unique | `pnpm check:migrations` |
| No destructive statement, unindexed foreign key, long lock on a large table or missing `schema.sql` change goes unacknowledged | `pnpm check:pre-migration-audit` |
| The migration applies cleanly to a fresh test DB, twice | `scripts/test-db-bootstrap.sh`, run two times |
| `schema.sql` carries the same change | `git diff main -- schema.sql` shows it (George applies it; see `.claude/rules/database-migrations.md`) |

## API contract changes

| Done when | Proof |
|---|---|
| Request and response schemas are registered in OpenAPI | `pnpm test:contract` |
| `docs/api-ref.md` describes the new shape | `git diff main -- docs/api-ref.md` |

## Docs

| Done when | Proof |
|---|---|
| `docs/INDEX.md` lists every file in `docs/` | `ls -R docs` matches the index |
