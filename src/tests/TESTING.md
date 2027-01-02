# YapBay API Testing Guide

## Overview

This document provides comprehensive guidance for testing the YapBay API, with a focus on Solana network integration and multi-network testing capabilities.

## Test-Database Safeguard

The rules live in [src/tests/utils/testDbGuard.ts](./utils/testDbGuard.ts). Mocha runs them from [src/tests/setup.ts](./setup.ts), registered via `.mocharc.json`; the standalone scripts `scripts/test-deadline.ts`, `scripts/test-escrow-monitoring.ts`, `scripts/test-events.ts` and `scripts/test-multi-network.ts` run them through their first import, `scripts/lib/requireTestDb.ts`, before any DB or chain connection. The guard aborts the run unless **all** of these hold:

- `POSTGRES_URL` is set and parseable.
- `NODE_ENV` is not `production`, neither in the shell that launched the run nor after the `.env` files load.
- The DB host and port (as pg resolves them, including a `?host=` parameter or a `PGHOST`/`PGPORT` fallback) match no entry in the comma-separated `YAPBAY_PROD_DB_HOSTS` blocklist. A `host` entry blocks every port; a `host:port` entry blocks only that port, so `127.0.0.1:5432` leaves the fixture on `127.0.0.1:55432` usable. Write IPv6 with a port as `[::1]:5432`. Every local address, Unix sockets included, counts as one host. A `.env` file can add entries to a list set in the shell, not remove them. An entry the guard cannot parse aborts the run.
- If `YAPBAY_PROD_DB_HOSTS` is empty, the DB host is `127.0.0.1`, `::1` or `localhost`. To use a remote test database, list the production hosts first.
- The database name ends in `_test` (e.g. `yapbay_test`).

To bypass the `_test` suffix requirement during local experimentation, set `YAPBAY_TEST_DB_OVERRIDE=1` in the shell (`YAPBAY_TEST_DB_OVERRIDE=1 <cmd>`). Setting it in a `.env` file does nothing. A loud warning is logged. The other checks cannot be bypassed. The standalone scripts ignore the override: they write to the database, so they always require a `_test` one.

In a test database, keep mainnet `networks` rows inactive (`is_active = false`, as `schema.sql` seeds them): scripts connect to the RPC URLs stored there.

Note that `.env`, `.env.<NODE_ENV>` and `.env.local` are loaded with override, so a `POSTGRES_URL=... <cmd>` shell prefix loses to them; put the test URL in `.env.local` (or a `.env.test` with `NODE_ENV=test`).

The guard runs for every Mocha entrypoint that loads `.mocharc.json` or `.mocharc.integration.json` (`npm test`, `npm run test:integration`, `npm run test:blockchain`), and for the four standalone scripts above. Profiles run with `--no-config` (`test:property`, `test:contract`, Stryker) skip it and must not touch the DB.

## Coverage

`pnpm test:coverage` runs the CI-required suites under [c8](https://github.com/bcoe/c8): pure unit tests, property tests, the OpenAPI contract test and the Postgres integration tests (`.mocharc.coverage.json`). The legacy Solana suites stay out because they need live devnet. It needs the same `_test` database as the integration profile, prints a summary and writes `coverage/` (HTML, lcov, `coverage-summary.json`).

- **Thresholds** live in `.c8rc.json` and sit just below the measured baseline. The run fails below them. Raise them as coverage grows; never lower them to make a PR pass.
- **Changed-files gate.** After the coverage run, `pnpm check:changed-coverage --base <ref>` fails when a `src/` file the branch added or modified has zero coverage: no line covered, or functions that no test calls. Type-only files are skipped. CI runs it in the `tests-integration` job against the PR base, and uploads `coverage/` as the `coverage-report` artifact.
- **Local runs.** `src/config/env.ts` loads `.env` with `override: true`, so a local `.env` replaces the `POSTGRES_URL` you export, and the guard above then refuses to run. Run from a checkout with no `.env`, or point `.env.local` at the test DB.


## Migration Tests and Test Data

Every migration that installs a guard (a CHECK, unique index, foreign key, or a trigger that rejects or locks rows) has a test in [migrationGuards.integration.test.ts](./migrationGuards.integration.test.ts). The status history migration's test is [statusHistory.integration.test.ts](./statusHistory.integration.test.ts), and the admin audit log's is [adminAudit.integration.test.ts](./adminAudit.integration.test.ts). Plain `updated_at` triggers are not guards and have no test. Each test asserts the path the guard allows and the path it rejects, against the canonical schema (schema.sql plus later migrations). A new guard migration adds a `describe` there.

- **Harness:** [utils/migrationHarness.ts](./utils/migrationHarness.ts). `useRollbackClient()` gives a `describe` one client and wraps every test in `BEGIN`/`ROLLBACK`, so nothing persists — finalized and history rows cannot be deleted afterwards. `expectRejected` asserts the SQLSTATE inside a savepoint, so the test transaction stays usable.
- **Fixtures:** [utils/dbFixtures.ts](./utils/dbFixtures.ts) builds minimal valid accounts, offers, trades, escrows and transactions. Tests and the seed script share it.
- **Seed:** `pnpm db:seed:test` writes a small fixed data set (two accounts, an offer, one in-progress and one completed trade). Running it again does nothing.
- **Clean:** `pnpm db:clean:test` truncates every table except `networks`, `migrations` and `schema_migrations`. It lifts the status history tables' TRUNCATE block for its own transaction only and restores each trigger's mode.

Both scripts refuse any database whose name does not end in `_test` and exit non-zero. `YAPBAY_TEST_DB_OVERRIDE` is not honoured for them. `.env`, `.env.<NODE_ENV>` and `.env.local` override the shell's `POSTGRES_URL`, so check which URL those files set before you run them.

## Table of Contents

1. [Test Environment Setup](#test-environment-setup)
2. [Solana Network Testing](#solana-network-testing)
3. [Test Utilities](#test-utilities)
4. [Database Testing](#database-testing)
5. [Multi-Network Testing](#multi-network-testing)
6. [Environment Variables](#environment-variables)
7. [Best Practices](#best-practices)
8. [Troubleshooting](#troubleshooting)

## Test Environment Setup

### Prerequisites

- Node.js 18+
- PostgreSQL 13+
- TypeScript 4.9+
- Mocha test framework
- Chai assertion library

### Database Setup

The test suite requires a PostgreSQL database with the complete schema. Use the provided `schema.sql` file:

```bash
# Reset database to clean state
psql -h localhost -U your_user -d your_database -f schema.sql
```

### Environment Variables

Create a `.env.test` file with the following variables:

```bash
# Database
POSTGRES_URL=postgresql://user:password@localhost:5432/yapbay_test

# Solana Networks
SOLANA_DEVNET_RPC_URL=https://api.devnet.solana.com
SOLANA_MAINNET_RPC_URL=https://api.mainnet-beta.solana.com

# Solana Program Configuration
SOLANA_PROGRAM_ID=4PonUp1nPEzDPnRMPjTqufLT3f37QuBJGk1CVnsTXx7x
SOLANA_USDC_MINT_DEVNET=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
SOLANA_USDC_MINT_MAINNET=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
SOLANA_ARBITRATOR_ADDRESS=GGrXhNVxUZXaA2uMopsa5q23aPmoNvQF14uxqo8qENUr

# Test Configuration
NODE_ENV=test
LOG_LEVEL=error
```

## Solana Network Testing

### Network Configuration

The test suite supports two Solana networks:

1. **Solana Devnet** (ID: 1, Chain ID: 101)

   - Active for testing
   - Uses test USDC mint
   - RPC: `https://api.devnet.solana.com`

2. **Solana Mainnet** (ID: 2, Chain ID: 102)
   - Inactive by default
   - Uses real USDC mint
   - RPC: `https://api.mainnet-beta.solana.com`

### Solana-Specific Test Scenarios

#### Address Validation

```typescript
import { SolanaBlockchainService } from '../services/blockchainService';

const service = new SolanaBlockchainService();
const validAddress = '11111111111111111111111111111112'; // Solana System Program
const invalidAddress = 'invalid-address';

expect(service.validateAddress(validAddress)).to.be.true;
expect(service.validateAddress(invalidAddress)).to.be.false;
```

#### Transaction Signature Validation

```typescript
const validSignature =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjJfq4MZWMbbKyggtKVEznR3W3HoqKMMyRkACdzh54smHiBJRUxDi';
const invalidSignature = 'invalid-signature';

expect(service.validateTransactionHash(validSignature)).to.be.true;
expect(service.validateTransactionHash(invalidSignature)).to.be.false;
```

## Test Utilities

### Solana Test Utilities (`src/tests/utils/solanaTestUtils.ts`)

The test utilities provide comprehensive functions for creating and managing test data:

#### Account Creation

```typescript
import { createTestAccount } from './utils/solanaTestUtils';

const account = await createTestAccount(client, {
  username: 'testuser',
  email: 'test@example.com',
});
```

#### Complete Test Scenario

```typescript
import { createCompleteTestScenario } from './utils/solanaTestUtils';

const scenario = await createCompleteTestScenario(client, 1, {
  sellerAccount: { username: 'seller' },
  buyerAccount: { username: 'buyer' },
  offer: { token: 'USDC', fiat_currency: 'USD' },
});
```

#### Data Cleanup

```typescript
import { cleanupTestData } from './utils/solanaTestUtils';

await cleanupTestData(client, {
  accountIds: [account.id],
  offerIds: [offer.id],
  tradeIds: [trade.id],
  escrowIds: [escrow.id],
});
```

## Database Testing

### Network Isolation

All database operations must respect network isolation:

```typescript
// Correct: Filter by network_id
const offers = await client.query('SELECT * FROM offers WHERE network_id = $1', [networkId]);

// Incorrect: Cross-network data access
const offers = await client.query('SELECT * FROM offers');
```

### Address Format Compatibility

Solana addresses are 44 characters, EVM addresses are 42 characters:

```typescript
// Solana address (44 chars)
const solanaAddress = '11111111111111111111111111111112';

// EVM address (42 chars)
const evmAddress = '0x1234567890123456789012345678901234567890';

// Database columns support both formats
const wallet_address VARCHAR(44) -- Supports both EVM (42) and Solana (44)
```

## Multi-Network Testing

### Network Service Integration

```typescript
import { NetworkService } from '../services/networkService';

const networkService = new NetworkService();

// Get all active networks
const networks = await networkService.getActiveNetworks();
expect(networks).to.have.length.greaterThan(0);

// Get Solana networks
const solanaNetworks = await networkService.getNetworksByFamily('solana');
expect(solanaNetworks.every(n => n.networkFamily === 'solana')).to.be.true;
```

### Cross-Network Data Isolation

```typescript
// Create data on different networks
const devnetOffer = await createTestOffer(client, {
  creator_account_id: account.id,
  network_id: 1, // Solana Devnet
});

const mainnetOffer = await createTestOffer(client, {
  creator_account_id: account.id,
  network_id: 2, // Solana Mainnet
});

// Verify isolation
const devnetOffers = await client.query('SELECT * FROM offers WHERE network_id = $1', [1]);
expect(devnetOffers.rows).to.have.length(1);
expect(devnetOffers.rows[0].id).to.equal(devnetOffer.id);
```

## Environment Variables

### Required Variables

| Variable                    | Description                 | Example                                        |
| --------------------------- | --------------------------- | ---------------------------------------------- |
| `POSTGRES_URL`              | Database connection string  | `postgresql://user:pass@localhost:5432/db`     |
| `SOLANA_DEVNET_RPC_URL`     | Solana Devnet RPC endpoint  | `https://api.devnet.solana.com`                |
| `SOLANA_MAINNET_RPC_URL`    | Solana Mainnet RPC endpoint | `https://api.mainnet-beta.solana.com`          |
| `SOLANA_PROGRAM_ID`         | YapBay program ID           | `4PonUp1nPEzDPnRMPjTqufLT3f37QuBJGk1CVnsTXx7x` |
| `SOLANA_USDC_MINT_DEVNET`   | Devnet USDC mint address    | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |
| `SOLANA_USDC_MINT_MAINNET`  | Mainnet USDC mint address   | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| `SOLANA_ARBITRATOR_ADDRESS` | Arbitrator wallet address   | `GGrXhNVxUZXaA2uMopsa5q23aPmoNvQF14uxqo8qENUr` |

## Best Practices

### 1. Network Isolation

Always filter database queries by `network_id`:

```typescript
// ✅ Good
const offers = await client.query(
  'SELECT * FROM offers WHERE network_id = $1 AND creator_account_id = $2',
  [networkId, accountId]
);

// ❌ Bad
const offers = await client.query('SELECT * FROM offers WHERE creator_account_id = $1', [
  accountId,
]);
```

### 2. Address Validation

Always validate addresses before database operations:

```typescript
import { SolanaBlockchainService } from '../services/blockchainService';

const service = new SolanaBlockchainService();
if (!service.validateAddress(address)) {
  throw new Error('Invalid Solana address');
}
```

### 3. Test Data Management

```typescript
describe('Test Suite', function () {
  let testData: {
    accountIds: number[];
    offerIds: number[];
    tradeIds: number[];
    escrowIds: number[];
  };

  beforeEach(async function () {
    testData = {
      accountIds: [],
      offerIds: [],
      tradeIds: [],
      escrowIds: [],
    };
  });

  afterEach(async function () {
    // Clean up all test data
    await cleanupTestData(client, testData);
  });
});
```

## Troubleshooting

### Common Issues

#### 1. Database Connection Errors

**Error**: `Connection terminated unexpectedly`

**Solution**: Check PostgreSQL is running and connection string is correct:

```bash
# Test connection
psql -h localhost -U your_user -d your_database -c "SELECT 1;"
```

#### 2. Network Configuration Errors

**Error**: `Network with ID X not found`

**Solution**: Verify network exists in database:

```sql
SELECT * FROM networks WHERE id = 1;
```

#### 3. Address Validation Errors

**Error**: `Invalid Solana address`

**Solution**: Use valid Solana addresses (44 characters, base58):

```typescript
// Valid Solana System Program address
const validAddress = '11111111111111111111111111111112';
```

#### 4. Database Constraint Violations

**Error**: `null value in column "network_id" violates not-null constraint`

**Solution**: Always provide required fields:

```typescript
const transaction = await createTestTransaction(client, {
  network_id: 1, // Always provide network_id
  transaction_hash: '...',
  status: 'SUCCESS',
  type: 'CREATE_ESCROW',
});
```

## Test Execution

### Running All Tests

```bash
npm test
```

### Running Specific Test Suites

```bash
# Solana network tests
npm test -- --grep "Solana Network"

# Multi-network tests
npm test -- --grep "Multi-Network"
```

### Escrow Auto-Cancel End to End (`test:escrow-monitoring`)

`npm run test:escrow-monitoring` (`scripts/test-escrow-monitoring.ts`) proves the monitor cancels and refunds expired Solana escrows against the real escrow program, not a stub. It:

1. Seeds three escrows and their trades in the test database: one funded past its fiat deadline, one created past its deposit deadline, and one funded only 10 minutes past its fiat deadline (inside `AUTO_CANCEL_DELAY_HOURS`).
2. Starts a throwaway `solana-test-validator` on 127.0.0.1 with the compiled program and matching escrow, vault, mint and seller token accounts preloaded.
3. Runs the monitor's Solana auto-cancel (`runSolanaAutoCancel`, what `EscrowMonitoringService` calls each tick) with a per-run arbitrator keypair.
4. Checks on-chain that both expired escrows are closed and the seller's token account holds amount + fee, and in the DB that each has `PENDING` then `SUCCESS` rows in `contract_auto_cancellations`, an `AUTO_CANCELLED` escrow row, a cancelled trade and a `trade_cancellations` row. The escrow inside the delay must be untouched.
5. Runs the monitor again and checks it sends and records nothing.

It then stops the validator and deletes the rows it seeded, except those the finalized-row triggers (migrations 0037/0038) protect: the `AUTO_CANCELLED` escrows, their `CANCELLED` trades, and the offers and accounts those reference. A cleanup error makes the run exit non-zero even if every check passed. Ctrl-C also cleans up. No transaction goes to devnet or mainnet.

Prerequisites:

- A `_test` database (the guard above), for example the `docker-compose.test.yml` fixture with `schema.sql` loaded.
- `solana-test-validator` on `PATH` (Solana CLI).
- The compiled program from `anchor build` in yapbay-solana. The default path is `../yapbay-solana/target/deploy/localsolana_contracts.so` next to this checkout; set `YAPBAY_SOLANA_PROGRAM_SO` to use another.

On Linux with systemd, the script runs the validator as a transient user unit that blocks `io_uring_setup`. Agave 3 otherwise fails to unpack its genesis under the default 8 MB `RLIMIT_MEMLOCK` (`Cannot allocate memory (os error 12)`).

## Conclusion

This testing guide provides comprehensive coverage for Solana network integration and multi-network testing. Follow the best practices and use the provided utilities to ensure robust, maintainable tests.
