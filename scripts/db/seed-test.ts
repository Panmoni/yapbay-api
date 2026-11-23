/**
 * Seeds the test database with a small, deterministic fixture set:
 * a seller and a buyer account, a SELL offer, an in-progress trade with a
 * FUNDED escrow and a PENDING transaction, and a COMPLETED trade with its
 * RELEASED escrow and SUCCESS transaction.
 *
 * Refuses to run unless POSTGRES_URL names a *_test database
 * (scripts/lib/requireTestDb.ts; YAPBAY_TEST_DB_OVERRIDE is not honoured).
 * Writes in one transaction. Running it twice is a no-op: it stops when the
 * seed seller account already exists.
 *
 *   pnpm db:seed:test
 */
import '../lib/requireTestDb';
import pool from '../../src/db';
import {
  insertAccount,
  insertEscrow,
  insertOffer,
  insertTrade,
  insertTransaction,
  networkId,
} from '../../src/tests/utils/dbFixtures';

const SEED_SELLER_WALLET = 'seedSellerWallet';
const SEED_BUYER_WALLET = 'seedBuyerWallet';

async function main(): Promise<void> {
  const client = await pool.connect();
  let failed: Error | undefined;
  try {
    await client.query('BEGIN');
    // Serialise concurrent seed runs so the existence check below is reliable.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('yapbay:seed-test'))");

    const existing = await client.query('SELECT 1 FROM accounts WHERE wallet_address = $1', [
      SEED_SELLER_WALLET,
    ]);
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      console.log('seed-test: already seeded, nothing to do');
      return;
    }

    const devnet = await networkId(client);
    const seller = await insertAccount(client, {
      wallet: SEED_SELLER_WALLET,
      username: 'seed_seller',
    });
    await insertAccount(client, { wallet: SEED_BUYER_WALLET, username: 'seed_buyer' });
    const offer = await insertOffer(client, { creatorAccountId: seller, networkId: devnet });

    const openTrade = await insertTrade(client, {
      networkId: devnet,
      leg1State: 'FUNDED',
      leg1OfferId: offer,
    });
    await insertEscrow(client, {
      tradeId: openTrade,
      networkId: devnet,
      state: 'FUNDED',
      onchainEscrowId: '1001',
    });
    await insertTransaction(client, {
      networkId: devnet,
      hash: 'seed-open-trade-fund',
      type: 'FUND_ESCROW',
      tradeId: openTrade,
    });

    // Inserted directly in its terminal state: the immutability triggers
    // guard UPDATE and DELETE, not INSERT.
    const doneTrade = await insertTrade(client, {
      networkId: devnet,
      overallStatus: 'COMPLETED',
      leg1State: 'RELEASED',
      leg1OfferId: offer,
    });
    await insertEscrow(client, {
      tradeId: doneTrade,
      networkId: devnet,
      state: 'RELEASED',
      onchainEscrowId: '1002',
    });
    await insertTransaction(client, {
      networkId: devnet,
      hash: 'seed-done-trade-release',
      status: 'SUCCESS',
      type: 'RELEASE_ESCROW',
      tradeId: doneTrade,
    });

    await client.query('COMMIT');
    console.log(`seed-test: seeded trades ${openTrade} (in progress) and ${doneTrade} (completed)`);
  } catch (err) {
    failed = err instanceof Error ? err : new Error(String(err));
    // Keep the original error if the connection is already gone.
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release(failed);
  }
}

main()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error('seed-test: failed:', err instanceof Error ? err.message : err);
    await pool.end();
    process.exit(1);
  });
