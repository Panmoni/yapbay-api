# YapBay API Reference

## Authentication
All endpoints except those marked as public require a valid JWT token in the Authorization header:
```
Authorization: Bearer <jwt_token>
```

## Machine-readable spec (canonical)

- [`/openapi.json`](../openapi.json) — OpenAPI 3.1 document generated from Zod schemas at server start. **This is the source of truth.**
- [`/api-docs`](../api-docs) — Swagger UI. Includes "Try it out" against any registered endpoint.

Every route under `src/routes/` registers itself via `src/openapi/registrations/*.ts`. A contract test (`pnpm test:contract`) fails the build if a router handler ships without a matching OpenAPI path registration, so this doc cannot drift.

The sections below summarize contracts that Swagger doesn't render as readably (idempotency header semantics, response-field conventions). For specific request/response shapes, **read the spec** rather than this file.

## Request validation

Every JSON route validates its path params, query string and JSON body with Zod before the handler runs. (`/metrics`, `/openapi.json` and `/api-docs` serve Prometheus text, the spec and Swagger UI, and are outside this rule.) Input a route does not declare is rejected, not ignored: an unknown query parameter or body field, or any query string or body on a route that takes none, returns `400 validation_error`. The error body names the failing part (`Invalid request query`) and lists each problem in `error.issues`. Headers are validated only where a route documents them (for example `Idempotency-Key`).

Every 2xx response body is also checked against its schema. A mismatch is a server bug and returns `500 response_validation_error` instead of the malformed body.

## Idempotency

Mutating endpoints under `/transactions`, `/escrows`, and `/trades`:

- **`/transactions/*` and `/escrows/*`** mutating verbs (POST/PUT/PATCH/DELETE)
  **require** the `Idempotency-Key` header. Requests without it are rejected
  with `400 missing_idempotency_key`. These two surfaces are the
  highest-impact replay-vulnerable write paths (ledger row + escrow record
  creation), so the key is mandatory.
- **`/trades/*`** mutating verbs accept the header optionally. Recommended for
  state-transition mutations (e.g. MARK_FIAT_PAID) but not strictly required.

Contract:
- **Format**: a UUID v4, lowercased. Example: `Idempotency-Key: 9d6b9e4c-3a2f-4f1a-8b8d-2b5a6e0f5b21`.
- **Scope**: the key is keyed by `(key, user_sub)`. Two users may send the same
  key value without collision; a user may not reuse a key across different
  requests.
- **First call**: runs normally. The response body + status are cached for 24h.
- **Retry with same body**: server returns the cached response and sets
  `Idempotent-Replayed: true` on the response.
- **Retry with a different body**: server returns `409 idempotency_key_conflict`.
  The original is preserved — rotate the key to make a different request.
- **4xx/5xx responses are not cached.** If your first call fails validation
  (400), retrying with a corrected body executes normally.
- **Concurrency**: the first request claims the key before it runs. A
  concurrent request with the same key and body waits up to 5 s for the first
  to finish, then replays its response — the handler never runs twice. If the
  first is still running after the wait, the second gets
  `409 idempotency_request_in_progress` with `Retry-After: 1`; retry with the
  same key. If the first fails (4xx/5xx), the waiting request runs normally.
  **Never rotate the key on `idempotency_request_in_progress`** — that sends a
  second, distinct request. The 409 can last up to 5 minutes if the server
  crashed mid-request.
- **Storage outage**: on `/escrows` and `/transactions` the server answers
  `503 service_unavailable` (`Retry-After: 5`) rather than run the request
  unguarded; retry with the same key. On `/trades` the request runs without
  idempotency protection.
- **Limits**: a handler that runs longer than 5 minutes can be executed a
  second time by a retry; the server logs it.

Clients SHOULD generate a fresh UUID v4 per logical operation and reuse it
across all network-retry attempts of that operation.

## Public Endpoints

### Health Check
```http
GET /health
```
Full health report: database connectivity, table counts, active networks, RPC status, and API version. Use for humans/dashboards — expensive to call.

```http
GET /health/live
```
Liveness probe. Returns `200 { status: 'ok' }` as long as the process is up; no dependency checks. Use for systemd/Podman liveness.

```http
GET /health/ready
```
Readiness probe. Checks DB (uncached), event listener (5 s cache), and Solana RPC (30 s cache). Returns:
- `200` with `status: 'ok' | 'degraded'` — service can accept traffic
- `503` with `status: 'down'` — drain this instance

Response shape:
```json
{
  "status": "ok",
  "checks": {
    "db":       { "status": "ok", "latencyMs": 3 },
    "listener": { "status": "ok", "detail": "listenerCount=1" },
    "rpc":      { "status": "ok", "latencyMs": 87 }
  },
  "timestamp": "2026-04-12T00:00:00.000Z"
}
```
Error details are intentionally generic (`'database unreachable'`, `'rpc unreachable'`) — raw driver messages are logged server-side only.

### Metrics
```http
GET /metrics
```
Prometheus-format scrape endpoint. Returns default Node process metrics plus
application metrics (`yapbay_http_request_duration_seconds`,
`yapbay_blockchain_rpc_duration_seconds`, `yapbay_idempotency_cache_hits_total`,
`yapbay_escrow_state_total`, `yapbay_db_pool_connections`,
`yapbay_circuit_breaker_state`).

In production this endpoint is guarded: `METRICS_AUTH_TOKEN` must be set in
the environment, and the caller must send `Authorization: Bearer <token>`.
If the env var is unset in production, the endpoint returns `503` (fail
closed) rather than exposing metrics publicly.

### Prices
```http
GET /prices
```
Returns current USDC prices in various fiat currencies (USD, COP, EUR, NGN, VES).

## Account Management

### Create Account
```http
POST /accounts
Content-Type: application/json

{
  "wallet_address": "0x...",
  "username": "string",
  "email": "string"
}
```

### Get My Account
```http
GET /accounts/me
```

### Get Account by ID
```http
GET /accounts/:id
```

### Update Account
```http
PUT /accounts/:id
Content-Type: application/json

{
  "username": "string",
  "email": "string",
  "telegram_username": "string",
  "telegram_id": "string",
  "profile_photo_url": "string",
  "phone_country_code": "string",
  "phone_number": "string",
  "available_from": "string",
  "available_to": "string",
  "timezone": "string"
}
```

## Offers

### Create Offer
```http
POST /offers
Content-Type: application/json

{
  "creator_account_id": number,
  "offer_type": "BUY" | "SELL",
  "token": "USDC",
  "fiat_currency": "USD",
  "min_amount": "string (decimal, up to 6dp)",
  "max_amount": "string (decimal, optional)",
  "total_available_amount": "string (decimal, optional)",
  "rate_adjustment": "number (optional)",
  "terms": "string (optional)",
  "token": "USDC (optional)",
  "fiat_currency": "USD (3-letter ISO, optional)",
  "escrow_deposit_time_limit": "string (optional)",
  "fiat_payment_time_limit": "string (optional)"
}
```

### List Offers
```http
GET /offers
Query Parameters:
- owner: "me" (optional)
- type: "BUY" | "SELL" (optional)
```

### Get Offer Details
```http
GET /offers/:id
```

### Update Offer
```http
PUT /offers/:id
Content-Type: application/json

{
  "min_amount": number,
  "max_amount": number,
  "total_available_amount": number,
  "rate_adjustment": number,
  "terms": string,
  "escrow_deposit_time_limit": string,
  "fiat_payment_time_limit": string,
  "fiat_currency": string,
  "offer_type": "BUY" | "SELL",
  "token": string
}
```

### Delete Offer
```http
DELETE /offers/:id
```

## Trades

### Create Trade
```http
POST /trades
Content-Type: application/json

{
  "leg1_offer_id": "number (required)",
  "leg2_offer_id": "number (optional)",
  "leg1_crypto_amount": "string (decimal, optional)",
  "leg1_fiat_amount": "string (decimal 2dp, optional)",
  "from_fiat_currency": "string (3-letter ISO, optional)",
  "destination_fiat_currency": "string (3-letter ISO, optional)",
  "from_bank": "string (optional)",
  "destination_bank": "string (optional)"
}
```

### List My Trades
```http
GET /my/trades
```

### Get Trade Details
```http
GET /trades/:id
```

### Mark Fiat Paid
```http
PUT /trades/:id
Content-Type: application/json

{
  "fiat_paid": boolean
}
```

## Escrows

### Record Escrow
```http
POST /escrows/record
Content-Type: application/json

{
  // EVM variant:
  "trade_id": "number",
  "transaction_hash": "0x... (66 chars)",
  "escrow_id": "hex string",
  "seller": "0x... (EVM address)",
  "buyer": "0x... (EVM address)",
  "amount": "string (decimal, max 100.000000)",
  "sequential": "boolean (optional, default false)",
  "sequential_escrow_address": "0x... (optional, required if sequential=true)"

  // Solana variant:
  "trade_id": "number",
  "signature": "base58 (87-88 chars)",
  "escrow_id": "string (u64 decimal)",
  "seller": "base58 (Solana address)",
  "buyer": "base58 (Solana address)",
  "amount": "string (decimal, max 100.000000)",
  "program_id": "base58 (Solana program ID)",
  "escrow_pda": "base58 (Solana PDA)",
  "escrow_token_account": "base58 (Solana PDA)",
  "trade_onchain_id": "string (u64 decimal)",
  "sequential": "boolean (optional)",
  "sequential_escrow_address": "base58 (optional)"
}
```

### List My Escrows
```http
GET /escrows/my
```

### Get Escrow Balance
```http
GET /escrows/:onchainEscrowId/balance
```

### Get Stored Escrow Balance
```http
GET /escrows/:onchainEscrowId/stored-balance
```

### Get Calculated Escrow Balance
```http
GET /escrows/:onchainEscrowId/calculated-balance
```

### Get Sequential Escrow Info
```http
GET /escrows/:onchainEscrowId/sequential-info
```

### Check Auto-Cancel Eligibility
```http
GET /escrows/:onchainEscrowId/auto-cancel-eligible
```

## Transactions

### Record Transaction
```http
POST /transactions
Content-Type: application/json

{
  "trade_id": number,
  "escrow_id": number,
  "transaction_hash": "0x...",
  "transaction_type": "CREATE_ESCROW" | "FUND_ESCROW" | "MARK_FIAT_PAID" | "RELEASE_ESCROW" | "CANCEL_ESCROW" | "DISPUTE_ESCROW" | "OPEN_DISPUTE" | "RESPOND_DISPUTE" | "RESOLVE_DISPUTE" | "OTHER",
  "from_address": "0x...",
  "to_address": "0x...",
  "block_number": number,
  "metadata": object,
  "status": "PENDING" | "SUCCESS" | "FAILED"
}
```

### Get Trade Transactions
```http
GET /transactions/trade/:id
Query Parameters:
- type: string (optional) - Filter by transaction type
```

### Get User Transactions
```http
GET /transactions/user
Query Parameters:
- type: string (optional) - Filter by transaction type
- limit: number (default: 50) - Number of transactions to return
- offset: number (default: 0) - Number of transactions to skip
```

## Referrals

### Submit Divvi Referral
```http
POST /divvi-referrals
Content-Type: application/json

{
  "transactionHash": "0x...",
  "chainId": number,
  "tradeId": number
}
```

### List My Divvi Referrals
```http
GET /divvi-referrals
Query Parameters:
- page: number (default: 1)
- limit: number (default: 10)
```

### Get Divvi Referral Details
```http
GET /divvi-referrals/:id
```

## Admin Endpoints

### List Trades (Admin)
```http
GET /admin/trades
Query Parameters:
- page: number (default: 1)
- limit: number (default: 10)
```

## Network Support
Endpoints that require network context use the `X-Network-Name` header:
```
X-Network-Name: solana-devnet
```
Valid values: `celo-alfajores`, `celo-mainnet`, `solana-devnet`, `solana-mainnet`.

## Validation

All request inputs (body, query, params, headers) are validated using Zod 4 schemas. Strict mode is enforced — unknown fields in request bodies are rejected with a 400.

USDC amounts are **strings** (decimal format, up to 6 decimal places) to preserve precision. Sending numeric amounts will be rejected.

## Error Responses

### Validation Errors (400)
```json
{
  "error": {
    "code": "validation_error",
    "message": "Invalid request body",
    "details": {
      "request_id": "req_...",
      "timestamp": "2025-01-01T00:00:00.000Z",
      "path": "/offers",
      "method": "POST"
    },
    "issues": [
      {
        "path": "body.min_amount",
        "code": "invalid_string",
        "message": "USDC amount must be a decimal string with up to 6 fractional digits"
      }
    ]
  }
}
```

### General Errors
```json
{
  "error": {
    "code": "not_found",
    "message": "Trade not found",
    "details": {
      "request_id": "req_...",
      "timestamp": "...",
      "path": "...",
      "method": "...",
      "reason": "No trade found with ID 42"
    }
  }
}
```

Every error body uses this envelope. Branch on `error.code`, never on `message`:
messages may be reworded at any time, codes may not. `details` always carries the
request metadata and may add code-specific context (`reason`, `validNetworks`,
`allowedTransitions`, `active_trades`).

The codes form a closed set, defined in `src/utils/appError.ts` (`ERROR_CODES`) and
published as the `ErrorCode` schema in the OpenAPI spec. New codes are appended;
existing codes never change meaning.

| Code | Typical status | Meaning |
|---|---|---|
| `validation_error` | 400 | Request failed its Zod schema; see `issues` |
| `missing_field` / `invalid_value` | 400 | A required value is absent or malformed |
| `invalid_amount` | 400 | Trade amount outside the offer's limits |
| `invalid_network` | 400 | Unknown, missing, or malformed network |
| `invalid_state_transition` | 400 | Trade state change not allowed from the current state |
| `missing_idempotency_key` / `invalid_idempotency_key` | 400 | `Idempotency-Key` header absent or not a UUID v4 |
| `unauthorized` | 401 | Missing, malformed, or invalid credentials |
| `forbidden` | 403 | Authenticated, but not allowed to act on this resource |
| `wallet_claim_missing` | 403/404 | JWT carries no wallet address |
| `https_required` / `ip_blocked` | 403 | Transport or IP policy rejection |
| `not_found` | 404 | Resource does not exist (or is not visible to the caller) |
| `conflict` / `referenced_resource_missing` / `resource_finalized` / `retry_conflict` | 400/409 | Database constraint outcome |
| `idempotency_key_conflict` | 409 | Key reused with a different request body |
| `idempotency_request_in_progress` | 409 | A request with the same key is still running; retry after `Retry-After` |
| `offer_unavailable` / `offer_has_active_trades` / `self_trade` / `trade_not_cancellable` | 400 | Domain rule rejected the request |
| `rate_limit_exceeded` | 429 | Too many requests; see `retry_after` |
| `internal_error` | 500 | Unexpected failure. The message is generic; internals are logged, never returned |
| `response_validation_error` | 500 | The server's own response failed its schema |
| `network_unavailable` / `prices_unavailable` / `service_unavailable` | 5xx | A dependency is down or not configured |
| `invalid_host` | 400 | `Host` (or `X-Forwarded-Host`) is missing or not in the server's `ALLOWED_HOSTS` |

Common HTTP Status Codes:
- 200: Success
- 201: Created
- 400: Bad Request / Validation Error
- 401: Unauthorized
- 403: Forbidden
- 404: Not Found
- 500: Internal Server Error / Response Validation Error