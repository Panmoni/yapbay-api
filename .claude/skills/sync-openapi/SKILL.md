---
name: sync-openapi
description: Keep yapbay-api's OpenAPI document in sync with its Zod schemas and routes — register changes, dump the document before and after, review the diff, run the contract tests. Use after any change under src/schemas/ or src/routes/, or for "update the OpenAPI spec", "openapi drift".
---

# Sync OpenAPI

The OpenAPI 3.1 document is generated from the Zod schemas at server start
(`src/openapi.ts`, served at `/openapi.json`). Nothing generated is committed: "in sync"
means every schema the routes use is registered in `src/openapi/registrations/<domain>.ts`,
and the contract tests pass.

## Steps

1. **Dump the document before you change anything**, as the baseline. Put dumps in your
   scratchpad, never in the repo:

   ```bash
   pnpm exec ts-node scripts/dump-openapi.ts > <scratch>/openapi.before.json
   ```

2. **Register every schema change** in `src/openapi/registrations/<domain>.ts`: new or renamed
   schemas through `openApiRegistry.register(...)`, new paths through `registerPath`, with
   every request part and every response status the route can send. The `/health/*` paths
   are the exception: they register in `src/openapi.ts`.

3. **Dump again and diff:**

   ```bash
   pnpm exec ts-node scripts/dump-openapi.ts > <scratch>/openapi.after.json
   diff <scratch>/openapi.before.json <scratch>/openapi.after.json
   ```

   Read the diff as a client would: a removed field, a narrowed type, a new required field or
   a changed status code breaks the `yapbay` frontend. Name each such change in your summary.

4. **Run the contract tests.** They fail when a route handler has no registered path, a route
   skips `validate()` or `validateResponse()`, or `ErrorResponse` misses an error code. They
   skip every `index.ts` route file, so a route defined in one (today `src/routes/health/`)
   needs its registration checked by eye in the dump diff:

   ```bash
   pnpm test:contract
   ```

5. **Update `docs/api-ref.md`** for any shape change in the diff.

## Proof (matches `.claude/dod.md` § Every change and § API contract changes)

| Done when | Command |
|---|---|
| OpenAPI document matches the routes | `pnpm test:contract` |
| The document diff is the intended one | `diff` of the two dumps |
| The API reference describes the shape | `git diff main -- docs/api-ref.md` |
