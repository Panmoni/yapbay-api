---
paths:
  - "src/**"
  - "scripts/**"
  - "migrations/**"
  - "schema.sql"
---

# Intent — what wins when values conflict

yapbay-api records money held in escrow. When two goals pull in opposite directions, the
higher one on this list wins. Flag the tension in your summary; never trade it away silently.

1. **Funds safety.** Never move, lock or release funds the user did not authorise. Never send
   a transaction to mainnet from a test, script or agent session. Arbitrator and signer keys
   never land in the repo, a log, a commit or an issue.
2. **Correctness of money state.** Amounts stay as strings or BigInt micro-units
   (`src/utils/decimalMath.ts`), never JS numbers. State changes follow
   `src/utils/stateTransitions.ts`. A row that disagrees with the chain is a bug, not a
   rounding note.
3. **Auditability.** Every state change is reconstructable: keep history rows, transaction
   records and contract events. Never drop, prune or overwrite audit data to save space or
   code. Finalized rows are immutable (migrations 0037–0038).
4. **Safe to retry.** Mutations that touch money are idempotent (`Idempotency-Key`, ADR 0005)
   and run inside one transaction with row locks (`withTransaction`, `SELECT … FOR UPDATE`).
   A retry must never double-record.
5. **Fail closed.** On doubt — unknown state, failed validation, unreachable RPC — reject or
   stop. Never fall back to a default that lets money move.
6. **Security and privacy.** Validate every input at the boundary (Zod), keep PII out of logs
   (ADR 0004), and never weaken auth, rate limits or the test-DB guard.
7. **Operability.** Clear errors, structured logs, metrics and a runbook path
   (`docs/runbooks/`) for anything that can page.
8. **Simplicity.** The least code that is correct. Simplicity never removes items 1–7.
9. **Speed.** Delivery speed and runtime performance come last. Never skip a check above to
   ship faster.
