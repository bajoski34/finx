import { PostgresLedgerStore } from './postgres';
import { ledgerConformance } from '../testing/conformance';

/*
 * Runs against a real Postgres when FINX_TEST_PG_URL is set, e.g.
 *   FINX_TEST_PG_URL=postgres://finx:finx@127.0.0.1:5432/finx_test npx nx test ledger
 * CI provides one through a service container.
 */
const url = process.env['FINX_TEST_PG_URL'];
const suffix = `${process.pid}_${Date.now().toString(36)}`;
const prefix = `t_${suffix}_`;

if (!url) {
  describe('postgres ledger store', () => {
    it.skip('set FINX_TEST_PG_URL to run against a real Postgres', () => undefined);
  });
} else {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 20 });
  let n = 0;

  beforeAll(async () => {
    await new PostgresLedgerStore({ pool, tablePrefix: prefix }).migrate();
  });
  afterAll(async () => {
    await pool.query(`drop table if exists ${prefix}transfers; drop table if exists ${prefix}accounts;`);
    await pool.end();
  });

  ledgerConformance('postgres', {
    make: async () => new PostgresLedgerStore({ pool, tablePrefix: prefix }),
    advance: (ms) => new Promise((r) => setTimeout(r, ms)),
    releasesExpiredBalancesImmediately: true,
    concurrent: true,
    prefix: () => `t${++n}-`,
  });

  describe('postgres store specifics', () => {
    it('migrates idempotently and rejects unsafe table prefixes', async () => {
      await new PostgresLedgerStore({ pool, tablePrefix: prefix }).migrate();
      expect(() => new PostgresLedgerStore({ pool, tablePrefix: 'x; drop table users;--' })).toThrow(/tablePrefix/);
    });

    it('lets the database itself refuse a second settlement of the same reservation', async () => {
      const store = new PostgresLedgerStore({ pool, tablePrefix: prefix });
      await store.createAccounts([
        { id: 'db-a', currency: 'NGN', type: 'asset' },
        { id: 'db-b', currency: 'NGN', type: 'liability' },
      ]);
      await store.createTransfers([{ id: 'db-p', kind: 'pending', debitAccountId: 'db-a', creditAccountId: 'db-b', amount: 5 }]);
      await store.createTransfers([{ id: 'db-p:post', kind: 'post', pendingId: 'db-p' }]);
      await expect(
        pool.query(
          `insert into ${prefix}transfers (id, kind, debit_account_id, credit_account_id, amount, currency, pending_id, code) values ('db-p:void','void','db-a','db-b',5,'NGN','db-p',1)`,
        ),
      ).rejects.toThrow(/one_settlement/);
    });
  });
}
