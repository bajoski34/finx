import { createGateway } from './app';
import { createApiKey } from './auth';
import { buildFromEnv } from './config';

const url = process.env['FINX_TEST_PG_URL'];

if (!url) {
  describe('gateway on Postgres', () => {
    it.skip('set FINX_TEST_PG_URL to run against a real Postgres', () => undefined);
  });
} else {
  it('runs the payout lifecycle on Postgres, across two gateway instances', async () => {
    const { Pool } = require('pg');
    const schema = `gw_${process.pid}_${Date.now().toString(36)}`;
    const admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`create schema ${schema}`);
    const pool = new Pool({ connectionString: url, max: 10, options: `-c search_path=${schema}` });
    const { token, record } = await createApiKey('acme', ['*']);
    const env = {
      FINX_API_KEYS: JSON.stringify([record]),
      FINX_PROVIDERS: JSON.stringify([{ provider: 'sandbox', currencies: ['NGN'], config: { delayMs: 0 } }]),
      FINX_LOG: 'false',
    };
    try {
      const one = await buildFromEnv(env, { pgPool: pool });
      const two = await buildFromEnv(env, { pgPool: pool });
      expect(one.storage).toBe('postgres');
      const apps = [await createGateway(one.options), await createGateway(two.options)];
      const [a, b] = await Promise.all(apps.map((app) => app.listen({ port: 0, host: '127.0.0.1' })));
      const call = (base: string, method: string, path: string, body?: unknown, idem = Math.random().toString(36).slice(2) + 'abcdefgh') =>
        fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': idem }, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

      expect((await call(a, 'POST', '/v1/accounts', { id: 'w', currency: 'NGN' })).status).toBe(201);
      expect((await call(b, 'POST', '/v1/accounts/w/fundings', { amount: 100_000, reference: 'f1' })).body.posted).toBe(100_000);

      // The same payout sent to both instances at once: one payout, one hold.
      const body = { reference: 'po-1', account_id: 'w', amount: 30_000, currency: 'NGN', beneficiary: { bank: { bank_code: '044', account_number: '0690000040' } } };
      const results = await Promise.all([call(a, 'POST', '/v1/payouts', body), call(b, 'POST', '/v1/payouts', body)]);
      expect(results.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
      for (const r of results) if (r.status !== 201) expect(r.body.error.code).toBe('in_progress');
      expect((await call(b, 'GET', '/v1/payouts/po-1')).body).toMatchObject({ status: 'submitted', provider: 'sandbox' });
      expect((await call(a, 'GET', '/v1/accounts/w')).body).toMatchObject({ posted: 100_000, available: 70_000 });

      // Replay with the same idempotency key on the other instance.
      const first = await call(a, 'POST', '/v1/payouts', { ...body, reference: 'po-2' }, 'shared-idem-key-1');
      const replay = await call(b, 'POST', '/v1/payouts', { ...body, reference: 'po-2' }, 'shared-idem-key-1');
      expect(replay.body).toEqual(first.body);

      await one.service.handlePayoutEvent({ type: 'events.payout.completed', provider: 'sandbox', data: { reference: 'acme_po-1' } });
      expect((await call(b, 'GET', '/v1/payouts/po-1')).body.status).toBe('completed');
      expect((await call(b, 'GET', '/v1/accounts/w')).body).toMatchObject({ posted: 70_000, available: 40_000 });
      await Promise.all(apps.map((app) => app.close()));
    } finally {
      await pool.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    }
  }, 60_000);
}
