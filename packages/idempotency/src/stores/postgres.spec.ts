import { PostgresIdempotencyStore } from './postgres';
import { IdempotencyService } from '../idempotency-service';
import { idempotencyStoreConformance } from '../testing/store-conformance';

const url = process.env['FINX_TEST_PG_URL'];
const table = `idem_${process.pid}_${Date.now().toString(36)}`;

if (!url) {
  describe('postgres idempotency store', () => {
    it.skip('set FINX_TEST_PG_URL to run against a real Postgres', () => undefined);
  });
} else {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 10 });
  let n = 0;
  beforeAll(() => new PostgresIdempotencyStore({ pool, table }).migrate());
  afterAll(async () => {
    await pool.query(`drop table if exists ${table}`);
    await pool.end();
  });
  idempotencyStoreConformance('postgres', { make: async () => new PostgresIdempotencyStore({ pool, table }), prefix: () => `t${++n}:` });

  it('backs IdempotencyService across two "servers"', async () => {
    const a = new IdempotencyService({ store: new PostgresIdempotencyStore({ pool, table }) });
    const b = new IdempotencyService({ store: new PostgresIdempotencyStore({ pool, table }) });
    const k = a.generateKey('POST', '/payouts', '{"amount":1}', 'org', `svc-${Date.now()}`);
    expect(await a.checkIdempotency(k)).toBeNull();
    await expect(b.checkIdempotency(k)).rejects.toMatchObject({ statusCode: 409 });
    await a.storeResponse(k, { statusCode: 201, headers: {}, body: { id: 'po_9' }, createdAt: '' });
    expect(await b.checkIdempotency(k)).toMatchObject({ body: { id: 'po_9' } });
  });
}
