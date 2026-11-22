# Docs index

Every file under `docs/`. Add a line here when you add a doc.

## Reference

| Doc | What it covers |
|---|---|
| [api-ref.md](api-ref.md) | Human-readable API contract, including idempotency semantics |
| [transaction-api.md](transaction-api.md) | Endpoints for recording and reading blockchain transactions |
| [divvi-referrals-api.md](divvi-referrals-api.md) | Divvi referral submission and tracking endpoints |
| [reqs.md](reqs.md) | Project requirements and specification |
| [migrations.md](migrations.md) | How the migration system works |
| [migrations/MIGRATION_POLICY.md](migrations/MIGRATION_POLICY.md) | Run migrations by hand before deploying code |
| [dependency-security.md](dependency-security.md) | The four layers of dependency-vulnerability defence |
| [ESCROW_BALANCE_INTEGRATION.md](ESCROW_BALANCE_INTEGRATION.md) | Escrow balance checks, monitoring and auto-cancellation |
| [MULTI_NETWORK_IMPLEMENTATION.md](MULTI_NETWORK_IMPLEMENTATION.md) | Multi-network support design |
| [CELO_RE_ENABLEMENT.md](CELO_RE_ENABLEMENT.md) | How to turn the disabled Celo networks back on |

## Architecture decisions — `adr/`

| Doc | Decision |
|---|---|
| [adr/README.md](adr/README.md) | ADR format and index |
| [adr/0001-biome-rule-exemptions.md](adr/0001-biome-rule-exemptions.md) | Biome rule exemptions |
| [adr/0002-dual-chain-solana-celo.md](adr/0002-dual-chain-solana-celo.md) | Dual-chain Solana and Celo support |
| [adr/0003-bigint-micro-unit-decimals.md](adr/0003-bigint-micro-unit-decimals.md) | BigInt micro-units for amounts |
| [adr/0004-pino-pii-redaction.md](adr/0004-pino-pii-redaction.md) | PII redaction in pino logs |
| [adr/0005-idempotency-keys.md](adr/0005-idempotency-keys.md) | Idempotency keys on mutations |
| [adr/0006-graceful-shutdown.md](adr/0006-graceful-shutdown.md) | Graceful shutdown |

## Runbooks — `runbooks/`

| Doc | When to use it |
|---|---|
| [runbooks/README.md](runbooks/README.md) | Runbook index |
| [runbooks/escrow-recovery.md](runbooks/escrow-recovery.md) | An escrow is stuck between states |
| [runbooks/reconciliation-breach.md](runbooks/reconciliation-breach.md) | DB and chain balances disagree |
| [runbooks/rpc-failover.md](runbooks/rpc-failover.md) | The RPC provider is failing |
| [runbooks/db-health.md](runbooks/db-health.md) | Database health checks |
| [runbooks/deploy-rollback.md](runbooks/deploy-rollback.md) | Roll back a bad deploy |
| [runbooks/repo-hardening.md](runbooks/repo-hardening.md) | Repository hardening settings |

## Plans in progress — `plans/`

| Doc | What it plans |
|---|---|
| [plans/frontend-migration-plan.md](plans/frontend-migration-plan.md) | Align the `yapbay` frontend with the hardened API |
| [plans/post-cutover-test-plan.md](plans/post-cutover-test-plan.md) | Validate the frontend–API alignment after cutover |

## Code examples — `examples/`

| File | What it shows |
|---|---|
| [examples/api.ts](examples/api.ts) | A type-safe client for this API |
| [examples/event-listener.ts](examples/event-listener.ts) | A Solana event listener for the escrow program |

## Archive — `archive/`

Finished plans and summaries, kept for history. Not maintained.

| Doc | What it was |
|---|---|
| [archive/solana-sdk-migration.md](archive/solana-sdk-migration.md) | Plan to move from Celo-only to multi-network |
| [archive/startup-errors-fix-plan.md](archive/startup-errors-fix-plan.md) | Plan to fix startup errors during the Solana move |
| [archive/test020.md](archive/test020.md) | Test update plan for the multi-network migration |
| [archive/REFACTORING_SUMMARY.md](archive/REFACTORING_SUMMARY.md) | Summary of the split of the monolithic `routes.ts` |

## Scratch — `scratch/`

| Doc | Note |
|---|---|
| [scratch/notes.md](scratch/notes.md) | George's working notes. Agents never write here. |
