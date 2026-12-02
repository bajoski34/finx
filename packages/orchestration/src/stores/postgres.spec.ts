import { PostgresRouteStore } from './postgres';
import { routeStoreConformance } from '../testing/store-conformance';

const url = process.env['FINX_TEST_PG_URL'];
const table = `routes_${process.pid}_${Date.now().toString(36)}`;

if (!url) {
  describe('postgres route store', () => {
    it.skip('set FINX_TEST_PG_URL to run against a real Postgres', () => undefined);
  });
} else {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 10 });
  let n = 0;
  beforeAll(() => new PostgresRouteStore({ pool, table }).migrate());
  afterAll(async () => {
    await pool.query(`drop table if exists ${table}`);
    await pool.end();
  });
  routeStoreConformance('postgres', { make: async () => new PostgresRouteStore({ pool, table }), prefix: () => `t${++n}:` });

  it('refuses unsafe table names', () => {
    expect(() => new PostgresRouteStore({ pool, table: 'x;drop' })).toThrow();
  });
}
