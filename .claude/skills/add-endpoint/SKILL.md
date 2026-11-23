---
name: add-endpoint
description: Add or change a yapbay-api HTTP endpoint end to end — Zod request/response schemas, the route with validate/validateResponse/handler, the OpenAPI registration, a test and the API reference. Use for "add an endpoint", "new route", "expose X over the API".
---

# Add an endpoint

Rules this skill follows: `.claude/rules/api-patterns.md`. Copy the nearest existing route in
the same domain (for example `src/routes/offers/crud.ts`) before inventing a shape.

## Steps

1. **Schemas** in `src/schemas/<domain>.ts`: one request schema per input part (`params`,
   `query`, `body`, documented headers) and one response schema. Build from
   `src/schemas/primitives/` (ids, addresses, amounts, states, pagination). Amounts are
   strings, never `z.number()`.

2. **Route** in `src/routes/<domain>/<file>.ts`, in this order:

   ```ts
   const schemas = { params: thingIdParamsSchema, body: createThingSchema } as const;
   router.post(
     '/:id/things',
     validate(schemas),
     validateResponse(createThingResponseSchema),
     withErrorHandling(handler(schemas, async (req, res) => { /* typed req */ })),
   );
   ```

   - DB-backed checks go in `<domain>/businessValidation.ts`, between `validate` and
     `validateResponse`.
   - Errors: `throw new AppError(status, code, message)` with a code from `ERROR_CODES`.
   - Ownership before reading or changing a resource; admin routes sit behind `requireAdmin`
     and admin writes run inside `runAdminWrite()`.
   - A money-moving route mounts `idempotency({ required: true })` and runs in one
     `withTransaction` with `SELECT … FOR UPDATE`; state changes go through
     `src/utils/stateTransitions.ts`.
   - A new router is mounted in `src/routes/index.ts`, and its file is added to
     `ROUTER_PREFIX` in `src/tests/openapi.contract.test.ts` with its mount prefix.
   - Put handlers in a named file (`crud.ts`, `operations.ts`), never in `index.ts`: the
     contract test skips every `index.ts`, so a route there is never checked.

3. **OpenAPI** in `src/openapi/registrations/<domain>.ts`: register the schemas and the path,
   method, request parts and every response (errors use `ErrorResponse` from `./shared`).
   Then run the `sync-openapi` skill to see the document diff.

4. **Test** the behaviour: a `*.integration.test.ts` for DB-backed routes (local `yapbay_test`
   only), or a schema test under `src/tests/schemas/`. Write it first and watch it fail.

5. **Docs**: a new or changed shape is a client contract change. Update `docs/api-ref.md` and
   name the clients that must follow (the `yapbay` frontend) in your summary.

## Proof (matches `.claude/dod.md` § Every change and § API contract changes)

| Done when | Command |
|---|---|
| Every route is registered and validates request and response | `pnpm test:contract` |
| No amount is coerced to a number | `pnpm check:coercion` |
| The new behaviour has a test | `pnpm exec mocha src/tests/<file>.test.ts` |
| Lint is clean | `pnpm lint` |
| The API reference describes the shape | `git diff main -- docs/api-ref.md` |
