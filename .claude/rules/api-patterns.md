---
paths:
  - "src/routes/**"
  - "src/schemas/**"
  - "src/middleware/**"
---

# API patterns

How an endpoint is built here. Copy the nearest existing route in the same domain before
inventing a new shape.

## Route shape

```ts
const schemas = { body: createThingSchema, params: idParams };

router.post(
  '/things',
  validate(schemas),                     // Zod-parse params, query, headers, body; 400 on failure
  businessValidation,                    // optional: DB-backed checks, in <domain>/businessValidation.ts
  validateResponse(thingResponseSchema), // response must match its schema
  withErrorHandling(
    handler(schemas, async (req, res) => {
      // req.body is typed from createThingSchema
    }),
  ),
);
```

- **One folder per domain** under `src/routes/<domain>/`: `index.ts` mounts the router,
  `crud.ts`/`operations.ts` hold handlers, `businessValidation.ts` holds DB-backed checks,
  `middleware.ts` holds access checks.
- **Validate every input with Zod** via `validate()` — no hand-parsing of `req.body`. Network-
  aware routes pass a factory: `validate((req) => ({ body: schemaFor(req.network!.networkFamily) }))`.
  There is no env flag to skip validation; a wrong schema is fixed in code.
- **Validate every response** with `validateResponse(schema)`.
- **Type handlers with `handler(schemas, …)`**, never by declaration-merging `Express.Request`.

## Schemas

- **Request and response schemas live in `src/schemas/<domain>.ts`.** Reuse the primitives in
  `src/schemas/primitives/` (addresses, amounts, ids, hashes, enums, states, pagination,
  headers) instead of redefining them.
- **Register every schema change in `src/openapi/registrations/<domain>.ts`.**
  `pnpm test:contract` fails when the OpenAPI document and the routes drift.
- **A response-shape change is a client contract change.** Update `docs/api-ref.md` in the same
  commit and say in the summary which clients (the `yapbay` frontend) must follow.

## Errors

- **Throw `AppError(status, code, message)`** (`src/utils/appError.ts`) from a
  `withErrorHandling` handler, pass it to `next()` from middleware, or send it with
  `sendAppError`. The global handler formats it.
- **`code` comes from the closed `ERROR_CODES` list.** Adding a code is a contract change;
  never rename or remove one.
- **The message goes to the client verbatim.** Never put driver errors, SQL, stack traces or
  upstream RPC text in it.

## Money and state

- **Amounts stay strings.** Do arithmetic and comparisons through `decimalMath`
  (BigInt micro-units, 6 decimals). Never `Number()`, `parseFloat()`, `parseInt()` or unary `+`
  on an amount — `pnpm check:coercion` fails CI on it.
- **State changes go through `src/utils/stateTransitions.ts`.** Never write a leg state or
  `overall_status` that the transition table does not allow.
- **Money mutations run in one `withTransaction`** and lock the rows they read
  (`SELECT … FOR UPDATE`) before deciding.
- **Idempotency:** `escrows` and `transactions` routers require an `Idempotency-Key`
  (`idempotency({ required: true })`); `trades` accepts one. A new money-moving router mounts
  `idempotency({ required: true })`. See ADR 0005.
- **Ownership:** check the caller owns the resource (`src/middleware/ownership.ts`, the domain
  `middleware.ts`) before reading or changing it. Admin routes sit behind `requireAdmin`.

## Middleware

- **Order is load-bearing** — the global chain is in `src/server.ts` (request ID, then HTTPS
  enforcement, body limit, rate limit, routes, `globalErrorHandler` last); per-router auth is in
  `src/routes/index.ts`. Auth runs before ownership, validation before handlers.
- **Never weaken** auth, rate limiting, suspicious-pattern detection or HTTPS enforcement to
  make a test pass. Fix the test.
- **Logs carry no PII or secrets** (ADR 0004): no JWTs, private keys, full wallet-to-person
  mappings or request bodies at info level.
