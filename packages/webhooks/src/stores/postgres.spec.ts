import { PostgresInboxStore } from './postgres';
import { inboxStoreConformance } from '../testing/store-conformance';

const url = process.env['FINX_TEST_PG_URL'];
const table = `inbox_${process.pid}_${Date.now().toString(36)}`;

if (!url) {
  describe('postgres inbox store', () => {
    it.skip('set FINX_TEST_PG_URL to run against a real Postgres', () => undefined);
  });
} else {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 10 });
  let n = 0;
  beforeAll(() => new PostgresInboxStore({ pool, table }).migrate());
  afterAll(async () => {
    await pool.query(`drop table if exists ${table}`);
    await pool.end();
  });
  inboxStoreConformance('postgres', { make: async () => new PostgresInboxStore({ pool, table }), prefix: () => `t${++n}:`, concurrent: true });

  it('refuses unsafe table names', () => {
    expect(() => new PostgresInboxStore({ pool, table: 'x; drop table y' })).toThrow();
  });
}
