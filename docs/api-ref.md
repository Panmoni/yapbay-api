# YapBay API Reference

The one human-readable reference for the YapBay HTTP API. It covers every endpoint the
server exposes, the cross-cutting rules (auth, network selection, idempotency, amounts,
errors), and the trade and transaction vocabularies.

## Machine-readable spec

- **`GET /openapi.json`** — the OpenAPI 3.1 document, generated from the Zod schemas at
  server start. Use it for exact field types, patterns and response schemas.
- **`GET /api-docs`** — Swagger UI over the same document, with "Try it out".
- **Offline dump** — `pnpm exec ts-node scripts/dump-openapi.ts > openapi.json` writes the
  same document without starting the server.

Base URLs: `https://api.yapbay.com` (production), `http://localhost:3011` (local dev).

### How this file stays current

Two contract tests run in `pnpm test:contract` (`src/tests/openapi.contract.test.ts`):

1. Every router handler under `src/routes/` must have an OpenAPI path registration.
2. Every operation in the OpenAPI document must appear in the [endpoint index](#endpoint-index)
   below as `METHOD /path`, with path parameters written `:name`.

So a new endpoint fails CI until it is registered in `src/openapi/registrations/` **and**
listed here. A request or response shape change also updates the matching section here
(`.claude/rules/api-patterns.md`).

## Endpoint index

Auth: **public** needs nothing; **JWT** needs a user token; **admin** needs a JWT with the
`admin` role. Network: **yes** means the route reads `X-Network-Name` (see
[Network selection](#network-selection)).

| Method | Path | Auth | Network | Purpose |
|---|---|---|---|---|
| GET | `/health` | public | optional | Full health report |
| GET | `/health/live` | public | — | Liveness probe |
| GET | `/health/ready` | public | — | Readiness probe |
| GET | `/metrics` | token in prod | — | Prometheus scrape |
| GET | `/openapi.json` | public | — | OpenAPI document |
| GET | `/api-docs` | public | — | Swagger UI |
| GET | `/prices` | public | — | USDC fiat prices |
| POST | `/admin/login` | public | — | Admin credentials → JWT |
| GET | `/offers` | public | yes | List offers |
| GET | `/offers/:id` | public | yes | Get one offer |
| POST | `/offers` | JWT | yes | Create offer |
| PUT | `/offers/:id` | JWT (owner) | yes | Update offer |
| DELETE | `/offers/:id` | JWT (owner) | yes | Delete offer |
| POST | `/accounts` | JWT | — | Create account |
| GET | `/accounts/me` | JWT | — | My account |
| GET | `/accounts/:id` | JWT | — | Account by id |
| PUT | `/accounts/:id` | JWT (owner) | — | Update account |
| POST | `/trades` | JWT | yes | Create trade |
| GET | `/trades/my` | JWT | yes | My trades |
| GET | `/trades/:id` | JWT | yes | Get one trade |
| PUT | `/trades/:id` | JWT | yes | Trade state transition |
| POST | `/escrows/record` | JWT | yes | Record on-chain escrow |
| GET | `/escrows/my` | JWT | yes | My escrows |
| GET | `/escrows/:onchainEscrowId/balance` | JWT | yes | On-chain balance |
| GET | `/escrows/:onchainEscrowId/stored-balance` | JWT | yes | Stored balance |
| GET | `/escrows/:onchainEscrowId/calculated-balance` | JWT | yes | Calculated balance |
| GET | `/escrows/:onchainEscrowId/sequential-info` | JWT | yes | Sequential escrow info |
| GET | `/escrows/:onchainEscrowId/auto-cancel-eligible` | JWT | yes | Auto-cancel check |
| POST | `/transactions` | JWT | yes | Record transaction |
| GET | `/transactions/trade/:id` | JWT | — | Transactions for a trade |
| GET | `/transactions/user` | JWT | — | My transactions |
| GET | `/admin/trades` | admin | — | All trades |
| GET | `/admin/escrows/:trade_id` | admin | — | Escrow by trade id |
| GET | `/admin/deadline-stats` | admin | — | Deadline stats, all networks |
| GET | `/admin/deadline-stats/:networkId` | admin | — | Deadline stats, one network |

## Conventions

### Authentication

Authenticated routes need a bearer token:

```
Authorization: Bearer <jwt>
```

User tokens come from Dynamic.xyz; the API reads the wallet address from the token.
Admin tokens come from `POST /admin/login`. A missing or invalid token returns `401`; a
non-admin token on an `/admin/*` data route returns `403`.

### Network selection

Network-aware routes read the `X-Network-Name` header:

```
X-Network-Name: solana-devnet
```

Valid values: `celo-alfajores`, `celo-mainnet`, `solana-devnet`, `solana-mainnet`. Without
the header the server uses its default network. An unknown name returns
`400 invalid_network` with the accepted names in `details.validNetworks`, and an inactive
network returns `503 network_unavailable`. Responses on these routes carry
a `network` field naming the network used.

### Idempotency

Mutating endpoints under `/transactions`, `/escrows` and `/trades` take an
`Idempotency-Key` header (design: [ADR 0005](adr/0005-idempotency-keys.md)).

- **`/transactions/*` and `/escrows/*`** mutating verbs (POST/PUT/PATCH/DELETE)
  **require** it. A request without it is rejected with `400 missing_idempotency_key`.
  These two surfaces create ledger rows and escrow records, the most replay-sensitive
  writes, so the key is mandatory.
- **`/trades/*`** mutating verbs accept it optionally. Send it on state transitions such as
  marking fiat paid.

Contract:

- **Format**: a UUID v4, lowercased. Example: `Idempotency-Key: 9d6b9e4c-3a2f-4f1a-8b8d-2b5a6e0f5b21`.
- **Scope**: keyed by `(key, user_sub)`. Two users may send the same key value without
  collision; one user may not reuse a key across different requests.
- **First call**: runs normally. The response body and status are cached for 24h.
- **Retry with the same body**: returns the cached response with `Idempotent-Replayed: true`.
- **Retry with a different body**: returns `409 idempotency_key_conflict`. The original
  stands; rotate the key to make a different request.
- **4xx/5xx responses are not cached.** A first call that fails validation (400) can be
  retried with a corrected body and executes normally.
- **Concurrency**: the first request claims the key before it runs. A concurrent request
  with the same key and body waits up to 5 s for the first to finish, then replays its
  response — the handler never runs twice. If the first is still running after the wait,
  the second gets `409 idempotency_request_in_progress` with `Retry-After: 1`; retry with
  the same key. If the first fails (4xx/5xx), the waiting request runs normally.
  **Never rotate the key on `idempotency_request_in_progress`** — that sends a second,
  distinct request. The 409 can last up to 5 minutes if the server crashed mid-request.
- **Storage outage**: on `/escrows` and `/transactions` the server answers
  `503 service_unavailable` (`Retry-After: 5`) rather than run the request unguarded; retry
  with the same key. On `/trades` the request runs without idempotency protection.
- **Limits**: a handler that runs longer than 5 minutes can be executed a second time by a
  retry; the server logs it.

Clients generate a fresh UUID v4 per logical operation and reuse it across every network
retry of that operation.

### Amounts and validation

- **USDC amounts are strings** — decimal, up to 6 fractional digits (`"12.5"`,
  `"0.000001"`). A JSON number is rejected. This keeps precision end to end; the server
  does its arithmetic in BigInt micro-units.
- **Escrow amounts are capped at `100.000000`** USDC, matching the escrow table's check.
- **Fiat amounts** (`leg1_fiat_amount`) are decimal strings with up to 2 fractional digits.
- **Currency codes** are 3-letter ISO strings (`USD`, `COP`, `EUR`, `NGN`, `VES`).

### Request and response validation

Every JSON route validates its path params, query string and JSON body with Zod before the
handler runs. (`/metrics`, `/openapi.json` and `/api-docs` serve Prometheus text, the spec
and Swagger UI, and are outside this rule.) Input a route does not declare is rejected, not
ignored: an unknown query parameter or body field, or any query string or body on a route
that takes none, returns `400 validation_error`. The error body names the failing part
(`Invalid request query`) and lists each problem in `error.issues`. Headers are validated
only where a route documents them (for example `Idempotency-Key`).

Every 2xx response body is also checked against its schema. A mismatch is a server bug and
returns `500 response_validation_error` instead of the malformed body.

### Pagination

List routes built on the shared pagination schema take `limit` (default 25, max 100) and
`offset` (default 0, max 100000): `/offers`, `/trades/my`, `/escrows/my`,
`/transactions/user`. `/admin/trades` uses `page` (default 1) and `limit` (default 10,
max 100) instead.

### Errors

Errors use one envelope:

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

Other errors drop `issues` and may add context to `details`:

```json
{
  "error": {
    "code": "not_found",
    "message": "Trade not found",
    "details": {
      "request_id": "req_...",
      "timestamp": "...",
      "path": "/trades/42",
      "method": "GET",
      "reason": "No trade found with ID 42"
    }
  }
}
```

Every error body uses this envelope. `issues` appears only on validation errors. Quote
`details.request_id` when reporting a problem; it matches the server logs.

Branch on `error.code`, never on `message`: messages may be reworded at any time, codes may
not. `details` always carries the request metadata and may add code-specific context
(`reason`, `validNetworks`, `allowedTransitions`, `active_trades`).

The codes form a closed set, defined in `src/utils/appError.ts` (`ERROR_CODES`) and
published as the `ErrorCode` schema in the OpenAPI spec. New codes are appended; existing
codes never change meaning.

| Code | Typical status | Meaning |
|---|---|---|
| `validation_error` | 400 | Request failed its Zod schema; see `issues` |
| `missing_field` / `invalid_value` | 400 | A required value is absent or malformed |
| `invalid_amount` | 400 | Trade amount outside the offer's limits |
| `invalid_network` | 400 | Unknown, missing, or malformed network |
| `invalid_state_transition` | 400 | Trade state change not allowed from the current state |
| `missing_idempotency_key` / `invalid_idempotency_key` | 400 | `Idempotency-Key` header absent or not a UUID v4 |
| `invalid_host` | 400 | `Host` (or `X-Forwarded-Host`) is missing or not in the server's `ALLOWED_HOSTS` |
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

## Health and operations

### `GET /health`

Full health report: database connectivity, active networks and their RPC status, and API
version. When a valid JWT is present it also includes the caller's wallet address. It does
real work on every call, so use it for humans and dashboards, not probes. Optional
`X-Network-Name`.

The endpoint is public, so it withholds internal detail. Networks carry no `rpcUrl` or
`wsUrl`. A failed RPC check sets `error` to the fixed string `"RPC check failed"`; the
provider's own message goes only to the server log. `database.counts` keeps its five keys,
each `null`, so existing clients that read them do not break.

### `GET /health/live`

Liveness probe. `200 { "status": "ok", "timestamp": "..." }` while the process is up; no
dependency checks. Use it for systemd/Podman liveness.

### `GET /health/ready`

Readiness probe. Checks the database (uncached), the event listener (5 s cache) and the
Solana RPC (30 s cache).

- `200` with `status: "ok"` or `"degraded"` — the instance can take traffic.
- `503` with `status: "down"` — drain this instance.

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

Error details stay generic (`"database unreachable"`, `"rpc unreachable"`); raw driver
messages go to the server log only.

### `GET /metrics`

Prometheus text format: default Node process metrics plus
`yapbay_http_request_duration_seconds`, `yapbay_blockchain_rpc_duration_seconds`,
`yapbay_idempotency_cache_hits_total`, `yapbay_escrow_state_total`,
`yapbay_db_pool_connections` and `yapbay_circuit_breaker_state`.

In production it needs `Authorization: Bearer <metrics token>`. If no metrics token is
configured in production it returns `503` (fail closed) rather than serving metrics
publicly.

### `GET /openapi.json`, `GET /api-docs`

The OpenAPI document and its Swagger UI. Both are public and generated once at startup.

## Public data

### `GET /prices`

Current USDC price in each supported fiat currency. Optional `?fiat=COP` narrows the result
to one code. Returns `500` when the pricing service is unreachable.

```json
{ "status": "success", "data": { "USDC": { "USD": { "price": "1.00", "timestamp": 1700000000 } } } }
```

## Admin login

### `POST /admin/login`

Exchanges admin credentials for a short-lived admin JWT. Rate-limited to 5 attempts per
15 minutes per IP (`429` beyond that). Regular users never call this; their tokens come
from Dynamic.xyz.

```json
{ "username": "string", "password": "string" }
```

Response: `{ "token": "<jwt>", "expiresIn": <seconds> }`. Wrong credentials return `401`.

## Offers

An offer is a standing BUY or SELL quote for USDC against a fiat currency. Reads are
public; writes need the creator's JWT.

### `GET /offers`

Query: `owner` (`me` for your own offers), `type` (`BUY` | `SELL`), `token`, plus
`limit`/`offset`. Returns `{ network, offers: [...] }`.

### `GET /offers/:id`

Returns `{ network, offer }`, or `404`.

### `POST /offers`

```json
{
  "creator_account_id": 1,
  "offer_type": "SELL",
  "min_amount": "10",
  "max_amount": "100",
  "total_available_amount": "500",
  "rate_adjustment": 1.02,
  "terms": "Bank transfer only",
  "token": "USDC",
  "fiat_currency": "COP",
  "escrow_deposit_time_limit": "15 minutes",
  "fiat_payment_time_limit": "30 minutes"
}
```

Required: `creator_account_id`, `offer_type`, `min_amount`. `creator_account_id` must be the
caller's own account (`403` otherwise). The time limits are Postgres intervals and default
to 15 and 30 minutes. Returns `201 { network, offer }`.

### `PUT /offers/:id`

Owner only. Any subset of the create fields except `creator_account_id`. Returns
`{ network, offer }`; `403` for a non-owner, `404` for an unknown id.

### `DELETE /offers/:id`

Owner only. Returns `{ "message": "Offer deleted" }`.

## Accounts

One account per wallet. The wallet comes from the JWT.

### `POST /accounts`

```json
{ "wallet_address": "0x... or base58", "username": "string", "email": "string" }
```

All three required. Returns `201 { "id": 1 }`; `409` if the wallet already has an account.

### `GET /accounts/me`

The caller's full account record: `id`, `wallet_address`, `username`, `email`, `role`
(`user` | `admin`), `telegram_username`, `telegram_id`, `profile_photo_url`,
`phone_country_code`, `phone_number`, `available_from`, `available_to`, `timezone`,
`created_at`, `updated_at`. `404` if the wallet has no account yet.

### `GET /accounts/:id`

The owner gets the full record; anyone else gets the public profile (no `email`,
`phone_country_code`, `phone_number`, `role` or `updated_at`).

### `PUT /accounts/:id`

Owner only. Any subset of `username`, `email`, `telegram_username`, `telegram_id`,
`profile_photo_url`, `phone_country_code`, `phone_number`, `available_from`,
`available_to`, `timezone`. Returns `{ "id": 1 }`.

## Trades

A trade takes an offer. Each leg moves through the leg states below; `overall_status`
summarizes the trade.

### `POST /trades`

```json
{
  "leg1_offer_id": 12,
  "leg2_offer_id": 34,
  "leg1_crypto_amount": "25.5",
  "leg1_fiat_amount": "100000.00",
  "from_fiat_currency": "COP",
  "destination_fiat_currency": "USD",
  "from_bank": "string",
  "destination_bank": "string"
}
```

Only `leg1_offer_id` is required. `Idempotency-Key` optional. Returns
`201 { network, trade }`.

### `GET /trades/my`

Trades where the caller is a participant. `limit`/`offset`. Returns `{ network, trades }`.

### `GET /trades/:id`

Returns `{ network, trade }`, or `404`.

### `PUT /trades/:id`

Moves the trade to a new state. Body (all optional, at least one in practice):

```json
{ "fiat_paid": true, "leg1_state": "FIAT_PAID", "overall_status": "IN_PROGRESS" }
```

Send `Idempotency-Key` so a retry cannot mark fiat paid twice. An illegal transition
returns `400`; a finalized trade returns `409`. Returns `{ "id": 12 }`.

Legal transitions (`src/utils/stateTransitions.ts`):

| Leg state | Can move to |
|---|---|
| `CREATED` | `FUNDED`, `CANCELLED` |
| `FUNDED` | `FIAT_PAID`, `CANCELLED`, `DISPUTED` |
| `FIAT_PAID` | `RELEASED`, `CANCELLED`, `DISPUTED` |
| `DISPUTED` | `RESOLVED`, `RELEASED`, `CANCELLED` |
| `RELEASED` | `COMPLETED` |
| `RESOLVED` | `COMPLETED` |
| `CANCELLED`, `COMPLETED` | — (final) |

| Overall status | Can move to |
|---|---|
| `IN_PROGRESS` | `COMPLETED`, `CANCELLED`, `DISPUTED` |
| `DISPUTED` | `COMPLETED`, `CANCELLED` |
| `COMPLETED`, `CANCELLED` | — (final) |

## Escrows

Escrows live on-chain; the API records them and reports balances. `:onchainEscrowId` is
the escrow id on the chain, not the database id.

### `POST /escrows/record`

Tells the API about an escrow the client created on-chain. `Idempotency-Key` **required**.
The body shape depends on the network family.

Solana:

```json
{
  "trade_id": 12,
  "signature": "<base58 transaction signature>",
  "escrow_id": "<u64 as decimal string>",
  "trade_onchain_id": "<u64 as decimal string>",
  "seller": "<base58 address>",
  "buyer": "<base58 address>",
  "amount": "25.5",
  "program_id": "<base58 program id>",
  "escrow_pda": "<base58 PDA>",
  "escrow_token_account": "<base58 PDA>",
  "sequential": false,
  "sequential_escrow_address": "<base58 address>"
}
```

EVM (Celo):

```json
{
  "trade_id": 12,
  "transaction_hash": "0x<64 hex>",
  "escrow_id": "<hex string>",
  "seller": "0x<address>",
  "buyer": "0x<address>",
  "amount": "25.5",
  "sequential": false,
  "sequential_escrow_address": "0x<address>"
}
```

`sequential` defaults to `false`; `sequential_escrow_address` is required when it is `true`.
`amount` is capped at `100.000000`. Returns
`201 { success, escrowId, escrowDbId, txHash, blockExplorerUrl, networkFamily }`.

### `GET /escrows/my`

The caller's escrows on the selected network, with `limit`/`offset`. Each row carries
`id`, `trade_id`, `escrow_address`, `onchain_escrow_id`, `seller_address`,
`buyer_address`, `arbitrator_address`, `amount`, `current_balance`, `state`,
`sequential`, `sequential_escrow_address`, `fiat_paid`, deadlines, `network_family` and the
Solana fields (`program_id`, `escrow_pda`, `escrow_token_account`, `trade_onchain_id`).

### `GET /escrows/:onchainEscrowId/balance`

Reads the balance from the chain over RPC. `{ escrowId, balance, network }`. Returns `503`
when the RPC circuit breaker is open.

### `GET /escrows/:onchainEscrowId/stored-balance`

The balance last stored in the database: `{ escrowId, storedBalance }`. No RPC call.

### `GET /escrows/:onchainEscrowId/calculated-balance`

The stored balance plus recorded adjustments: `{ escrowId, calculatedBalance }`.

### `GET /escrows/:onchainEscrowId/sequential-info`

For a sequential escrow, the linked escrow chain: `{ escrowId, network, sequentialInfo }`.

### `GET /escrows/:onchainEscrowId/auto-cancel-eligible`

Whether the escrow has passed its deadline and qualifies for automatic cancellation:
`{ escrowId, isEligibleForAutoCancel }`.

## Transactions

Transactions are the API's ledger of on-chain actions taken on a trade's escrow.

### `POST /transactions`

Records a confirmed on-chain transaction. `Idempotency-Key` **required**: a retry without
it would write a duplicate ledger row.

```json
{
  "trade_id": 12,
  "escrow_id": "7",
  "transaction_type": "FUND_ESCROW",
  "signature": "<base58 signature, Solana>",
  "transaction_hash": "0x<64 hex, EVM>",
  "from_address": "<sender>",
  "to_address": "<recipient>",
  "block_number": 123456,
  "status": "SUCCESS",
  "metadata": {}
}
```

Required: `trade_id`, `transaction_type`, `from_address`, and at least one of `signature`
(Solana) or `transaction_hash` (EVM). Returns
`201 { success, transactionId, txHash, blockNumber }`.

Transaction types:

| Type | Meaning |
|---|---|
| `CREATE_ESCROW` | Escrow created |
| `FUND_ESCROW` | Escrow funded |
| `MARK_FIAT_PAID` | Buyer marked fiat paid |
| `RELEASE_ESCROW` | Funds released to the buyer |
| `CANCEL_ESCROW` | Escrow cancelled, funds back to the seller |
| `DISPUTE_ESCROW` | Dispute opened (legacy name) |
| `OPEN_DISPUTE` | Dispute opened |
| `RESPOND_DISPUTE` | Counterparty responded to a dispute |
| `RESOLVE_DISPUTE` | Arbitrator resolved a dispute |
| `OTHER` | Anything else |

Statuses: `PENDING` (submitted, not confirmed), `SUCCESS` (confirmed), `FAILED`.

### `GET /transactions/trade/:id`

Every transaction recorded for a trade, newest first. Optional `?type=<transaction type>`.
Each row: `id`, `trade_id`, `escrow_id`, `transaction_hash`, `transaction_type`, `status`,
`from_address`, `to_address`, `amount`, `token_type`, `gas_used`, `error_message`,
`network`, `metadata`, `created_at`.

### `GET /transactions/user`

The caller's transactions across trades, same row shape. Optional `type`, plus
`limit`/`offset`.

## Admin

Every route here needs an admin JWT (`401` without a token, `403` for a non-admin).

### `GET /admin/trades`

Every trade, paginated with `page`/`limit`. Returns `{ data: [...], meta }`.

### `GET /admin/escrows/:trade_id`

The escrow row for a trade. `404` if the trade has none.

### `GET /admin/deadline-stats`

Deadline-expiry statistics across every network: `{ success, data, timestamp }`.

### `GET /admin/deadline-stats/:networkId`

The same for one network; `404` for an unknown network id.
