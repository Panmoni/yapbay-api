// Integration tests for the admin audit log
// (migrations/20261123-135856-add-admin-audit-log.sql, src/services/adminAudit.ts).
//
// Requires a live Postgres with schema.sql + migrations applied — run via
// `pnpm test:integration`. The append-only tests run inside a rolled-back
// transaction. The runAdminWrite tests must commit to prove their point, so
// they leave audit rows behind (the table is append-only) and find their own
// rows by a request id unique to each test.

import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import type { PoolClient } from 'pg';
import pool, { query } from '../db';
import type { AuthenticatedRequest } from '../middleware/auth';
import { type AdminActor, adminActor, runAdminWrite } from '../services/adminAudit';
import { AppError } from '../utils/appError';

interface PgErr {
  code?: string;
  detail?: string;
}

async function expectPgError(p: Promise<unknown>, code: string): Promise<PgErr> {
  try {
    await p;
  } catch (err) {
    expect((err as PgErr).code).to.equal(code);
    return err as PgErr;
  }
  throw new Error(`expected Postgres error ${code}`);
}

describe('admin audit log (integration)', function adminAudit() {
  this.timeout(10_000);

  let networkId: number;

  before(async () => {
    const res = await query(`SELECT id FROM networks WHERE name = 'solana-devnet'`);
    networkId = res[0].id;
  });

  describe('append-only table', () => {
    let client: PoolClient;
    let entryId: number;

    beforeEach(async () => {
      client = await pool.connect();
      await client.query('BEGIN');
      const res = await client.query(
        `INSERT INTO admin_audit_log (actor_id, action, target_type, target_id, before, after)
         VALUES ('admin', 'test.action', 'trade', '1', '{"a":1}', '{"a":2}') RETURNING id`,
      );
      entryId = res.rows[0].id;
    });

    afterEach(async () => {
      await client.query('ROLLBACK');
      client.release();
    });

    it('rejects UPDATE', async () => {
      const err = await expectPgError(
        client.query(`UPDATE admin_audit_log SET action = 'x' WHERE id = $1`, [entryId]),
        'YB002',
      );
      expect(err.detail).to.equal('append_only_audit');
    });

    it('rejects DELETE', async () => {
      await expectPgError(
        client.query('DELETE FROM admin_audit_log WHERE id = $1', [entryId]),
        'YB002',
      );
    });

    it('rejects TRUNCATE', async () => {
      await expectPgError(client.query('TRUNCATE admin_audit_log'), 'YB002');
    });

    it('still rejects UPDATE under session_replication_role = replica', async () => {
      await client.query(`SET LOCAL session_replication_role = 'replica'`);
      await expectPgError(
        client.query(`UPDATE admin_audit_log SET action = 'x' WHERE id = $1`, [entryId]),
        'YB002',
      );
    });

    it('rejects an entry with neither before nor after', async () => {
      await expectPgError(
        client.query(
          `INSERT INTO admin_audit_log (actor_id, action, target_type, target_id)
           VALUES ('admin', 'test.action', 'trade', '1')`,
        ),
        '23514',
      );
    });
  });

  describe('runAdminWrite', () => {
    const tradeIds: number[] = [];

    async function insertTrade(fromBank: string): Promise<number> {
      const res = await query(
        `INSERT INTO trades (
           overall_status, from_fiat_currency, destination_fiat_currency, from_bank,
           leg1_state, leg1_crypto_amount, leg1_fiat_currency, network_id
         ) VALUES ('IN_PROGRESS', 'USD', 'USD', $1, 'CREATED', 1.0, 'USD', $2) RETURNING id`,
        [fromBank, networkId],
      );
      tradeIds.push(res[0].id);
      return res[0].id;
    }

    // A representative admin write: lock the row, change one field, return
    // both images. Real admin routes follow this shape.
    function updateFromBank(tradeId: number, bank: string) {
      return async (client: PoolClient) => {
        const before = await client.query('SELECT * FROM trades WHERE id = $1 FOR UPDATE', [
          tradeId,
        ]);
        const after = await client.query(
          'UPDATE trades SET from_bank = $1 WHERE id = $2 RETURNING *',
          [bank, tradeId],
        );
        return {
          result: after.rows[0],
          audit: {
            action: 'trade.update_from_bank',
            targetType: 'trade',
            targetId: tradeId,
            before: before.rows[0],
            after: after.rows[0],
          },
        };
      };
    }

    async function auditRows(requestId: string) {
      return query('SELECT * FROM admin_audit_log WHERE request_id = $1 ORDER BY id', [requestId]);
    }

    function actor(): AdminActor {
      return { actorId: 'admin-user', requestId: randomUUID() };
    }

    after(async () => {
      // Non-final trades may be deleted; their audit rows stay, by design.
      if (tradeIds.length > 0) {
        await query('DELETE FROM trades WHERE id = ANY($1::int[])', [tradeIds]);
      }
    });

    it('commits the write and exactly one audit entry with before and after', async () => {
      const tradeId = await insertTrade('Bank A');
      const a = actor();

      const result = await runAdminWrite(a, updateFromBank(tradeId, 'Bank B'));
      expect(result.from_bank).to.equal('Bank B');

      const rows = await auditRows(a.requestId as string);
      expect(rows).to.have.length(1);
      const [row] = rows;
      expect(row.actor_id).to.equal('admin-user');
      expect(row.action).to.equal('trade.update_from_bank');
      expect(row.target_type).to.equal('trade');
      expect(row.target_id).to.equal(String(tradeId));
      expect(row.before.from_bank).to.equal('Bank A');
      expect(row.after.from_bank).to.equal('Bank B');
      expect(row.before.id).to.equal(tradeId);
      // Decimal columns keep their exact string form in the JSON image.
      expect(row.after.leg1_crypto_amount).to.equal('1.000000');
    });

    it('attributes the status history row to the admin', async () => {
      const tradeId = await insertTrade('Bank A');
      await runAdminWrite(actor(), updateFromBank(tradeId, 'Bank C'));

      const history = await query(
        `SELECT actor, source FROM trade_status_history
         WHERE trade_id = $1 AND operation = 'UPDATE' ORDER BY id DESC LIMIT 1`,
        [tradeId],
      );
      expect(history[0]).to.deep.equal({ actor: 'admin-user', source: 'admin' });
    });

    it('leaves no audit entry and no change when the write fails', async () => {
      const tradeId = await insertTrade('Bank A');
      const a = actor();

      let caught: unknown;
      try {
        await runAdminWrite(a, async (client) => {
          await updateFromBank(tradeId, 'Bank D')(client);
          throw new Error('write failed after the update');
        });
      } catch (err) {
        caught = err;
      }
      expect((caught as Error).message).to.equal('write failed after the update');

      expect(await auditRows(a.requestId as string)).to.have.length(0);
      const trade = await query('SELECT from_bank FROM trades WHERE id = $1', [tradeId]);
      expect(trade[0].from_bank).to.equal('Bank A');
    });

    it('rolls the write back when the audit entry cannot be recorded', async () => {
      const tradeId = await insertTrade('Bank A');
      const a = actor();

      // An empty action fails the table's CHECK, after the UPDATE ran.
      const write = async (client: PoolClient) => {
        const out = await updateFromBank(tradeId, 'Bank E')(client);
        return { ...out, audit: { ...out.audit, action: '' } };
      };
      await expectPgError(runAdminWrite(a, write), '23514');

      expect(await auditRows(a.requestId as string)).to.have.length(0);
      const trade = await query('SELECT from_bank FROM trades WHERE id = $1', [tradeId]);
      expect(trade[0].from_bank).to.equal('Bank A');
    });

    // An undefined image (rows[0] of a query that matched nothing) or a
    // missing id must not be logged as a create, a delete or target 'undefined'.
    const badAudits: [string, Record<string, unknown>][] = [
      ['an undefined before image', { before: undefined }],
      ['an undefined after image', { after: undefined }],
      ['an undefined target id', { targetId: undefined }],
      ['a NaN target id', { targetId: Number.NaN }],
      ['an empty target id', { targetId: '' }],
    ];
    for (const [name, override] of badAudits) {
      it(`refuses ${name} and rolls the write back`, async () => {
        const tradeId = await insertTrade('Bank A');
        const a = actor();
        const write = async (client: PoolClient) => {
          const out = await updateFromBank(tradeId, 'Bank F')(client);
          return { ...out, audit: { ...out.audit, ...override } as typeof out.audit };
        };

        let caught: unknown;
        try {
          await runAdminWrite(a, write);
        } catch (err) {
          caught = err;
        }
        expect((caught as Error)?.message).to.match(/^admin audit: /);

        expect(await auditRows(a.requestId as string)).to.have.length(0);
        const trade = await query('SELECT from_bank FROM trades WHERE id = $1', [tradeId]);
        expect(trade[0].from_bank).to.equal('Bank A');
      });
    }
  });

  describe('adminActor', () => {
    function req(user: unknown, requestId?: string): AuthenticatedRequest {
      return { user, requestId } as unknown as AuthenticatedRequest;
    }

    it('takes the actor from the admin JWT subject and the request id', () => {
      expect(adminActor(req({ sub: 'admin', role: 'admin' }, 'req-1'))).to.deep.equal({
        actorId: 'admin',
        requestId: 'req-1',
      });
    });

    it('refuses a request without an admin subject', () => {
      for (const user of [undefined, { role: 'admin' }, { sub: '', role: 'admin' }, { sub: 'u' }]) {
        expect(() => adminActor(req(user)))
          .to.throw(AppError)
          .with.property('status', 403);
      }
    });
  });
});
