// Row builders for the test database, shared by the migration tests and
// scripts/db/seed-test.ts. Each builder inserts the smallest valid row and
// returns its id; callers override only the columns a test cares about.
//
// Amounts are passed as strings so they reach Postgres DECIMAL columns
// without a JS-number round trip.

interface Queryable {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

async function insertReturningId(db: Queryable, sql: string, params: unknown[]): Promise<number> {
  const res = await db.query(sql, params);
  const row = res.rows[0];
  if (!row) {
    throw new Error(`INSERT ... RETURNING id returned no row: ${sql}`);
  }
  return row.id as number;
}

export async function networkId(db: Queryable, name = 'solana-devnet'): Promise<number> {
  const res = await db.query('SELECT id FROM networks WHERE name = $1', [name]);
  const row = res.rows[0];
  if (!row) {
    throw new Error(`network ${name} not found; is the test DB bootstrapped?`);
  }
  return row.id as number;
}

export async function insertAccount(
  db: Queryable,
  fields: { wallet: string; username?: string; email?: string; role?: string },
): Promise<number> {
  return insertReturningId(
    db,
    `INSERT INTO accounts (wallet_address, username, email, role)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [
      fields.wallet,
      fields.username ?? `user_${fields.wallet}`,
      fields.email ?? `${fields.wallet}@example.test`,
      fields.role ?? 'user',
    ],
  );
}

export async function insertOffer(
  db: Queryable,
  fields: { creatorAccountId: number; networkId: number; offerType?: 'BUY' | 'SELL' },
): Promise<number> {
  return insertReturningId(
    db,
    `INSERT INTO offers (
       creator_account_id, network_id, offer_type, min_amount, max_amount,
       total_available_amount, rate_adjustment
     ) VALUES ($1, $2, $3, '1.000000', '10.000000', '100.000000', '1.0000') RETURNING id`,
    [fields.creatorAccountId, fields.networkId, fields.offerType ?? 'SELL'],
  );
}

export async function insertTrade(
  db: Queryable,
  fields: {
    networkId: number;
    overallStatus?: string;
    leg1State?: string;
    leg1EscrowDepositDeadline?: Date | null;
    leg1FiatPaymentDeadline?: Date | null;
    leg1OfferId?: number | null;
  },
): Promise<number> {
  return insertReturningId(
    db,
    `INSERT INTO trades (
       overall_status, from_fiat_currency, destination_fiat_currency,
       leg1_state, leg1_crypto_amount, leg1_fiat_currency,
       leg1_escrow_deposit_deadline, leg1_fiat_payment_deadline, leg1_offer_id, network_id
     ) VALUES ($1, 'USD', 'USD', $2, '1.000000', 'USD', $3, $4, $5, $6) RETURNING id`,
    [
      fields.overallStatus ?? 'IN_PROGRESS',
      fields.leg1State ?? 'CREATED',
      fields.leg1EscrowDepositDeadline ?? null,
      fields.leg1FiatPaymentDeadline ?? null,
      fields.leg1OfferId ?? null,
      fields.networkId,
    ],
  );
}

export async function insertEscrow(
  db: Queryable,
  fields: {
    tradeId: number;
    networkId: number;
    state?: string;
    onchainEscrowId?: string | null;
    amount?: string;
  },
): Promise<number> {
  return insertReturningId(
    db,
    `INSERT INTO escrows (
       trade_id, network_id, escrow_address, seller_address, buyer_address,
       arbitrator_address, amount, state, sequential, onchain_escrow_id
     ) VALUES ($1, $2, 'fixtureEscrowAddr', 'fixtureSellerAddr', 'fixtureBuyerAddr',
               'fixtureArbitratorAddr', $3, $4, false, $5)
     RETURNING id`,
    [
      fields.tradeId,
      fields.networkId,
      fields.amount ?? '10.000000',
      fields.state ?? 'CREATED',
      fields.onchainEscrowId ?? null,
    ],
  );
}

export async function insertTransaction(
  db: Queryable,
  fields: {
    networkId: number;
    hash: string;
    status?: 'PENDING' | 'SUCCESS' | 'FAILED';
    type?: string;
    tradeId?: number | null;
  },
): Promise<number> {
  return insertReturningId(
    db,
    `INSERT INTO transactions (network_id, transaction_hash, status, type, related_trade_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      fields.networkId,
      fields.hash,
      fields.status ?? 'PENDING',
      fields.type ?? 'OTHER',
      fields.tradeId ?? null,
    ],
  );
}
