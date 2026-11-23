import { expect } from 'chai';

// src/db validates env on load and exits when a required var is missing. The
// tests-fast CI job sets none, so give it placeholders before loading db. No
// test opens a real connection: each one replaces pool.connect first.
process.env.POSTGRES_URL ??= 'postgres://yapbay:yapbay@localhost:5432/x_test';
process.env.JWT_SECRET ??= 'unit-test-placeholder';
const db: typeof import('../db') = require('../db');
const { default: pool, isReplaySafeRead, query } = db;

// A fake connection whose query always fails as if the socket reset after the
// statement went out, tagged with code ECONNRESET as pg 8.23+ does (8.20
// rejects with no code, so nothing retries there). Counts how
// many times each statement reached the "server".
function installResettingPool() {
  const sent: string[] = [];
  const released: (Error | undefined)[] = [];
  const original = pool.connect.bind(pool);
  (pool as unknown as { connect: () => Promise<unknown> }).connect = async () => ({
    query: async (text: string) => {
      sent.push(text);
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    },
    release: (err?: Error) => {
      released.push(err);
    },
  });
  return {
    sent,
    released,
    restore: () => {
      (pool as unknown as { connect: typeof original }).connect = original;
    },
  };
}

describe('query() retry after a connection reset', () => {
  let fake: ReturnType<typeof installResettingPool>;

  beforeEach(() => {
    fake = installResettingPool();
  });
  afterEach(() => {
    fake.restore();
  });

  it('sends a write exactly once', async () => {
    const insert = 'INSERT INTO offers (creator_account_id) VALUES ($1) RETURNING *';
    const err = await query(insert, [1]).catch((e: unknown) => e);
    expect((err as { code?: string }).code).to.equal('ECONNRESET');
    expect(fake.sent).to.deep.equal([insert]);
    // The dead client is destroyed, not returned to the pool.
    expect(fake.released).to.have.length(1);
    expect(fake.released[0]).to.equal(err);
  });

  it('re-sends a read up to 3 times', async () => {
    const select = 'SELECT * FROM offers WHERE id = $1';
    const err = await query(select, [1]).catch((e: unknown) => e);
    expect((err as { code?: string }).code).to.equal('ECONNRESET');
    expect(fake.sent).to.have.length(3);
  });

  it('re-sends a write the caller marks idempotent', async () => {
    const update = 'UPDATE escrows SET current_balance = $1 WHERE onchain_escrow_id = $2';
    await query(update, ['1', '2'], { idempotent: true }).catch(() => undefined);
    expect(fake.sent).to.have.length(3);
  });
});

describe('isReplaySafeRead', () => {
  it('accepts plain reads', () => {
    expect(isReplaySafeRead('SELECT 1')).to.equal(true);
    expect(isReplaySafeRead('  -- note\n  select id from offers')).to.equal(true);
    expect(isReplaySafeRead('WITH t AS (SELECT 1) SELECT * FROM t')).to.equal(true);
    expect(isReplaySafeRead('SELECT updated_at FROM escrows')).to.equal(true);
  });

  it('rejects writes, including ones hidden in a CTE or SELECT INTO', () => {
    expect(isReplaySafeRead('INSERT INTO offers VALUES (1)')).to.equal(false);
    expect(isReplaySafeRead('UPDATE escrows SET state = $1')).to.equal(false);
    expect(isReplaySafeRead('DELETE FROM offers')).to.equal(false);
    expect(
      isReplaySafeRead('WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x'),
    ).to.equal(false);
    expect(isReplaySafeRead('SELECT * INTO backup FROM offers')).to.equal(false);
    expect(isReplaySafeRead('SELECT * FROM escrows WHERE id = 1 FOR UPDATE')).to.equal(false);
    expect(isReplaySafeRead('/* SELECT */ INSERT INTO t VALUES (1)')).to.equal(false);
    // A comment marker inside a string literal must not hide a later write.
    expect(isReplaySafeRead("SELECT '--'; DELETE FROM offers")).to.equal(false);
    expect(isReplaySafeRead("SELECT '/*'; DELETE FROM offers")).to.equal(false);
    expect(isReplaySafeRead("SELECT nextval('offers_id_seq')")).to.equal(false);
    expect(isReplaySafeRead("SELECT set_config('x', 'y', false)")).to.equal(false);
    expect(isReplaySafeRead('SELECT pg_advisory_lock(1)')).to.equal(false);
    expect(isReplaySafeRead('SELECT pg_try_advisory_lock(1, 2)')).to.equal(false);
    expect(isReplaySafeRead('SELECT lo_unlink(1)')).to.equal(false);
    expect(isReplaySafeRead('SELECT pg_terminate_backend(1)')).to.equal(false);
  });
});
