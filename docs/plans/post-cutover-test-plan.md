# Post-Cutover Test Plan

Validates the post-75af040 frontend↔API alignment after the cutover landed
(yapbay-api `8dc78ed`, yapbay current main on tucker as of 2026-04-28).

This plan exists because the migration plan (`docs/frontend-migration-plan.md`)
listed 23 verification cases but never specified an executable order or
pass/fail criteria. Run sections in order; do not start B until A passes.

**Environment:** prod (`api.yapbay.com`, `app.yapbay.com`, solana-devnet).
**Tester:** anyone with two Dynamic wallets and a curl. Wallet flows need
funded devnet wallets (USDC + SOL).

---

## A. Curl-driven API tests (no wallet needed)

Run from any host. These confirm the deployed API contract before the
browser flows, so a failure here narrows the scope to the backend.

### A1 — Liveness probe
```
curl -is https://api.yapbay.com/health/live
```
**Pass:** `HTTP/2 200`, body `{"status":"ok","timestamp":"..."}`.
**Signal on fail:** API container down or wrong commit.

### A2 — Readiness probe
```
curl -s https://api.yapbay.com/health/ready | jq .
```
**Pass:** `status` is `"ok"` or `"degraded"`, `checks.{db,listener,rpc}`
present. `503` is acceptable only if `status === "down"` (then drain the
host).

### A3 — Full health
```
curl -s https://api.yapbay.com/health | jq .apiVersion.gitCommitHash
```
**Pass:** matches the latest deployed commit (`8dc78ed` or newer).

### A4 — `GET /offers` regression (the dd5881e PostgresInterval fix)
```
curl -s https://api.yapbay.com/offers \
  -H 'X-Network-Name: solana-devnet' | jq '.offers | length'
```
**Pass:** `200`, returns `{network, offers}` envelope with at least one
offer, no `response_validation_error` in body. Confirms the offers
schema fix is live.
**Fail signal:** `500` with `code: "response_validation_error"` and
`expected: "string"` for the interval fields → roll back to a build that
includes `dd5881e`.

### A5 — `GET /offers/:id`
Take an `id` from A4 and:
```
curl -s https://api.yapbay.com/offers/<id> \
  -H 'X-Network-Name: solana-devnet' | jq '.offer.id, .offer.min_amount'
```
**Pass:** `min_amount` is a **string** (e.g. `"22.220000"`), not a number.
Confirms Design Invariant 3 holds on the response side.

### A6 — Idempotency required on `/escrows/record`
```
curl -is -X POST https://api.yapbay.com/escrows/record \
  -H 'Content-Type: application/json' \
  -H 'X-Network-Name: solana-devnet' \
  -H 'Authorization: Bearer <jwt>' \
  -d '{}'
```
**Pass:** `400` with `error.code === "missing_idempotency_key"`.
**Fail signal:** anything else (especially `200`) — auth or middleware
ordering is broken.

### A7 — Idempotency required on `/transactions`
Same as A6 but `https://api.yapbay.com/transactions/`.
**Pass:** `400 missing_idempotency_key`.

### A8 — String-amount enforcement on `POST /offers`
With a valid JWT (substitute):
```
curl -is -X POST https://api.yapbay.com/offers \
  -H 'Content-Type: application/json' \
  -H 'X-Network-Name: solana-devnet' \
  -H 'Authorization: Bearer <jwt>' \
  -d '{"creator_account_id": 1, "offer_type":"BUY", "min_amount": 1.5}'
```
**Pass:** `400 validation_error` with `issues[].path === "body.min_amount"`,
`expected: "string"`. Frontend now sends `"1.5"` (string) — this curl
proves the backend would reject the old numeric form.

### A9 — Strict-object on `PUT /offers/:id`
Send a body containing `network_id` (which the schema doesn't accept):
```
curl -is -X PUT https://api.yapbay.com/offers/<id> \
  -H 'Content-Type: application/json' \
  -H 'X-Network-Name: solana-devnet' \
  -H 'Authorization: Bearer <jwt>' \
  -d '{"min_amount":"1.0", "network_id": 3}'
```
**Pass:** `400 validation_error` with an issue mentioning the unknown field.
**Note:** the frontend's M5 work strips `network_id` before sending —
this curl proves the backend would have rejected the old payload.

### A10 — Resource-finalized 409
Pick a trade with `overall_status === "COMPLETED"` and try to flip it:
```
curl -is -X PUT https://api.yapbay.com/trades/<id> \
  -H 'Content-Type: application/json' \
  -H 'X-Network-Name: solana-devnet' \
  -H 'Authorization: Bearer <jwt>' \
  -d '{"overall_status":"IN_PROGRESS"}'
```
**Pass:** `409` with `error.code === "resource_finalized"` and
`Retry-After: null`.
**Skip if no completed trade exists yet.**

---

## B. Browser-driven golden path (Dynamic wallet)

Two browsers / two wallets needed. Wallet A = offer creator, wallet B =
taker. Both need devnet SOL + devnet USDC.

### B1 — Anonymous front page
Open `https://app.yapbay.com/` in a clean session.
**Pass:** offers list visible, prices ticker shows currencies, no console
errors except known third-party referrer-policy warnings.
**Open DevTools → Network** before next steps. Filter to `api.yapbay.com`.

### B2 — Wallet connect (wallet A)
Click "Connect Wallet" → complete Dynamic flow.
**Pass:** JWT obtained, `GET /accounts/me` either returns `200` (existing
account) or `404` (and the create-account form appears).

### B3 — Create account (only if B2 returned 404)
Fill form → submit.
**Pass:** `POST /accounts` → `201`. Page reloads, dashboard visible.

### B4 — Create offer (wallet A)
Go to "Create Offer" → fill min/max/total amounts, rate adjustment,
terms. Submit.
**Pass:** `POST /offers` → `201`, response body `{network, offer}`.
**DevTools check:** request body has amounts as **strings** (e.g.
`"min_amount":"1.5"`), not numbers. `creator_account_id` is present
(numeric). No `network_id` in the body.

### B5 — Edit offer
Edit terms only. Submit.
**Pass:** `PUT /offers/:id` → `200`, request body has only the changed
fields plus the schema-allowed shape (no timestamps, no id, no
creator_account_id, no network_id). Display reflects the change.

### B6 — Take offer (wallet B)
In a second browser, connect wallet B. Open the offer A created. Click
"Start Trade" → fill amounts → submit.
**Pass:** `POST /trades` → `201` with `{network, trade}` envelope.
**DevTools check:** `Idempotency-Key` header is **present** (UUIDv4) on
the POST. Amounts in body are strings.

### B7 — Record escrow (wallet A — seller, on-chain)
Trade detail page → click "Create Escrow". Approve the Anchor
transaction in the wallet popup. Wait for confirmation.
**Pass:**
- On-chain TX confirmed (txHash visible in toast).
- `POST /escrows/record` follows → `201`. Body includes Solana fields
  (`signature`, `program_id`, `escrow_pda`, `escrow_token_account`,
  `trade_onchain_id`). `escrow_id` and `amount` are **strings**.
- `Idempotency-Key` header on the POST.
- `POST /transactions` follows with the `CREATE_ESCROW` type.

### B8 — Fund escrow
Same trade. Click "Fund". Approve. Wait.
**Pass:** on-chain `fundEscrow` ix confirms; `POST /transactions` with
`FUND_ESCROW` follows → `201`. `Idempotency-Key` present. Trade state
advances client-side.

### B9 — Mark fiat paid (whichever wallet is buyer)
**Pass:** on-chain `markFiatPaid` ix confirms; `POST /transactions`
with `MARK_FIAT_PAID` → `201`; `PUT /trades/:id` with `{fiat_paid:
true}` → `200`. `leg1_state` advances to `FIAT_PAID`.

### B10 — Release escrow (seller)
**Pass:** on-chain release ix confirms; `POST /transactions` with
`RELEASE_ESCROW` → `201`. The backend listener picks up the on-chain
`EscrowReleased` event and updates the escrow state to `RELEASED`
within ~30 seconds (poll `GET /escrows/my`).

---

## C. Idempotency replay tests

### C1 — Same key + same body → cached replay
In DevTools, **right-click** B7's `POST /escrows/record` → "Edit and
resend". Don't change anything. Send.
**Pass:** Response body identical to the first call. **Response
header** `Idempotent-Replayed: true` is set. No double row in
`GET /escrows/my`.

### C2 — Same key + different body → 409
Modify the body (e.g. change the buyer address) but keep the same
`Idempotency-Key`. Send.
**Pass:** `409` with `error.code === "idempotency_key_conflict"`. No
mutation to DB.

### C3 — Replay after token refresh
Force a JWT refresh between B7's chain confirm and the recording POST
(in DevTools: Application → Storage → clear `jwt_token`, then trigger
re-auth). The frontend should re-attempt the POST with the **same**
idempotency key.
**Pass:** `Idempotent-Replayed: true` on the second attempt. No double
record.
**This validates Design Invariant 1.**

---

## D. Money-string boundary tests

### D1 — Escrow cap (100.000000)
B6 / B7 with an offer set to `max_amount: "150.0"`. Try to record an
escrow with `amount: "100.000001"`.
**Pass:** `400 validation_error`, `issues[].message` mentions the
`<= 100.000000` cap.

### D2 — Zero / negative
A8 again with `min_amount: "0"`.
**Pass:** `400 validation_error`, `issues[].message` requires `> 0`.

### D3 — Decimal precision
Create an offer with `min_amount: "0.000001"` (1 micro-USDC).
**Pass:** `201`. Confirms 6dp precision is honored.

### D4 — Solana u64 escrow_id precision
Synthetic: pick a `trade_onchain_id` near `2^63 - 1` (e.g. `9223372036854775000`).
Send via `POST /escrows/record`.
**Pass:** stored value matches exactly when read back via
`GET /escrows/my`. **Validates Design Invariant 4.** Skip if no test
data permits.

---

## E. Header / CORS tests

### E1 — Idempotency-Key in request headers
DevTools → Network → click any of B7/B8/B9's POSTs → Request Headers.
**Pass:** `idempotency-key` header is present (UUID v4 lowercase).

### E2 — Idempotent-Replayed in response headers
DevTools on a C1 replay → Response Headers.
**Pass:** `idempotent-replayed: true` is readable from JS.

### E3 — X-Network-Name in request headers
DevTools on any non-public route.
**Pass:** `x-network-name: solana-devnet` is present.

### E4 — Preflight allow-list
External curl:
```
curl -iX OPTIONS https://api.yapbay.com/escrows/record \
  -H 'Origin: https://app.yapbay.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: idempotency-key,content-type,authorization'
```
**Pass:**
- `access-control-allow-headers` includes `Idempotency-Key`.
- `access-control-expose-headers` includes `Idempotent-Replayed,Retry-After`.

---

## F. Failure-mode tests (manual injection)

### F1 — Wallet disconnect mid-sign
Start B8 (fund). When the wallet popup appears, click "Reject" or
disconnect Dynamic via DevTools.
**Pass:** No `POST /transactions` fires. Toast says "Transaction
cancelled" or similar. Trade state unchanged.

### F2 — Concurrent submit from two tabs
Open B6 in two tabs of the same browser. Click "Start Trade" in both
within the same second.
**Pass:** Both tabs show the same final result (same trade ID, same
state). Only one trade is created in DB. No duplicate
`leg1_offer_id` rows.

### F3 — Rate-limit toast (`429`)
Hammer `/prices` from a browser console (`for(let i=0;i<600;i++)
fetch('/prices')`).
**Pass:** Eventually a toast appears: "Rate limit hit — try again in N
seconds." `Retry-After` header readable from JS.

### F4 — Validation error display
Submit B4 with `min_amount: ""` (empty) — bypass the form's client-side
check by editing the input value via DevTools.
**Pass:** ErrorBanner appears with the field-level issue ("amount must
be a decimal string..." or similar). `ref: req_xxx` line visible in the
banner.

### F5 — Tab refresh mid-flight
After B7's on-chain confirm but **before** the `POST /escrows/record`
response, refresh the tab (Ctrl-R).
**Per Open Question 4 in the plan:** the chosen behavior is "abandon
and resubmit with new key" for pre-record intents, OR "resume with
same key" for post-on-chain intents. **Document the actual observed
behavior.** No double-submit of the on-chain TX is the hard
requirement; that's guarded by the on-chain side.

---

## G. CI / drift / regression checks

Run from the directory that holds both the `yapbay` and `yapbay-api` checkouts:

### G1 — API spec drift
```
(cd yapbay && npm run check:api-drift)
```
**Pass:** zero diff.
**Fail signal:** the deployed API has drifted from the snapshot since
M1.

### G2 — Money-coercion guard
```
(cd yapbay && bash scripts/check-money-coercion.sh)
```
**Pass:** "Money/id coercion guard: OK".

### G3 — TS build
```
(cd yapbay-api && pnpm build)
(cd yapbay && tsc -b)
```
**Pass:** both succeed.

### G4 — Lint
```
(cd yapbay-api && pnpm lint)
(cd yapbay && npm run lint)
```
**Pass:** no new errors versus baseline.

---

## H. Observability spot-checks

### H1 — Backend log freedom from errors during golden path
On tucker, during B6→B10:
```
podman logs --tail 200 -f yapbay-api-server | grep -iE 'error|warn'
```
**Pass:** no error logs. Warnings about missing JWT on public routes
are acceptable.

### H2 — `X-Request-Id` round-trips to error UI
Force any error in the UI (e.g. submit invalid form). The ErrorBanner
should display a small `ref: req_xxx` line. Copy it. Find the same
request id in the backend logs.
**Pass:** match. Confirms support correlation works.

### H3 — Listener reconciliation
Force B10's `POST /transactions` to fail (DevTools "Block request URL"
on `/transactions/`). Confirm on-chain release. Wait 60 seconds.
**Pass:** `GET /transactions/trade/:id` shows the `RELEASE_ESCROW`
record (inserted by the listener even though the client never
recorded). **Validates Design Invariant 2.**

---

## Pass/fail summary

This plan has **42 numbered tests** across 8 sections. The minimum
acceptable cutover validation is:

- **A1, A2, A3, A4, A5** — API surface + offers regression.
- **B1, B2, B4, B6, B7, B8, B9, B10** — full trade lifecycle.
- **C1, C3** — idempotency replay including token refresh.
- **E1, E2, E4** — header transport.
- **G1, G2** — CI drift + coercion clean.

The other tests are nice-to-have and can be triaged into a follow-up
sprint.

## Known limitations

- **D4 (u64 precision)** requires manufactured test data — skip if not
  feasible right now; the runtime test would have to forge a near-max
  u64 escrow_id, which the Anchor program won't naturally produce on
  devnet trades under 100 USDC.
- **F5 (tab refresh mid-flight)** depends on Open Question 4 from the
  migration plan (in-flight idempotency persistence). Document the
  observed behavior; spec follows.
- **Production smoke** is solana-devnet only — EVM (Celo) paths remain
  un-tested by this plan; if EVM is in scope, parallel-author B-section
  tests against the EVM variant.

## Owners

- **Plan owner:** George Donnelly
- **Test runs:** any Dynamic-wallet-equipped operator
- **Failure escalation:** rollback the most recently deployed component
  per the plan's "Rollback Strategy" section (all-or-nothing front-end
  revert; backend never relaxes schemas to absorb a frontend bug).
