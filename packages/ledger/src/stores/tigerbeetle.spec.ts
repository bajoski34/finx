import { TigerBeetleLedgerStore, tbId, MemoryMetadataStore } from './tigerbeetle';
import { FakeTigerBeetle } from '../testing/fake-tigerbeetle';
import { ledgerConformance } from '../testing/conformance';
import { LedgerError } from '../errors';
import { PostgresMetadataStore } from './tigerbeetle-pg-metadata';

let clock = Date.now();

ledgerConformance('tigerbeetle (fake cluster)', {
  make: async () => new TigerBeetleLedgerStore({ client: new FakeTigerBeetle(() => clock), now: () => clock }),
  advance: async (ms) => {
    clock += ms;
  },
  releasesExpiredBalancesImmediately: true,
  concurrent: true,
  prefix: () => '',
});

/* The same suite with ids and metadata kept in Postgres, when FINX_TEST_PG_URL is set. */
const pgUrl = process.env['FINX_TEST_PG_URL'];
if (pgUrl) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: pgUrl, max: 10 });
  const prefix = `tbmeta_${process.pid}_${Date.now().toString(36)}_`;
  beforeAll(() => new PostgresMetadataStore({ pool, tablePrefix: prefix }).migrate());
  afterAll(async () => {
    await pool.query(`drop table if exists ${prefix}accounts, ${prefix}transfers`);
    await pool.end();
  });
  let m = 0;
  ledgerConformance('tigerbeetle (fake cluster, postgres metadata)', {
    make: async () => new TigerBeetleLedgerStore({ client: new FakeTigerBeetle(() => clock), now: () => clock, metadata: new PostgresMetadataStore({ pool, tablePrefix: prefix }) }),
    advance: async (ms) => {
      clock += ms;
    },
    releasesExpiredBalancesImmediately: true,
    concurrent: true,
    prefix: () => `pgm${++m}-`,
  });
}

/*
 * Runs against a real TigerBeetle when FINX_TEST_TB_ADDRESS is set (CI starts one). TigerBeetle
 * releases expired reservations on its own schedule, so that balance check is skipped there.
 */
const address = process.env['FINX_TEST_TB_ADDRESS'];
if (address) {
  const { createClient } = require('tigerbeetle-node');
  const client = createClient({ cluster_id: 0n, replica_addresses: address });
  const run = `${process.pid}-${Date.now().toString(36)}`;
  let n = 0;
  afterAll(() => client.destroy());
  ledgerConformance('tigerbeetle (real cluster)', {
    make: async () => new TigerBeetleLedgerStore({ client }),
    advance: (ms) => new Promise((r) => setTimeout(r, ms)),
    releasesExpiredBalancesImmediately: false,
    concurrent: true,
    prefix: () => `${run}-${++n}-`,
  });
}

describe('tigerbeetle store specifics', () => {
  it('maps the same Finx id to the same 128-bit id', () => {
    expect(tbId('wallet:cus_1')).toBe(tbId('wallet:cus_1'));
    expect(tbId('wallet:cus_1')).not.toBe(tbId('wallet:cus_2'));
    expect(tbId('x') > 0n && tbId('x') < (1n << 128n) - 1n).toBe(true);
  });

  it('needs a ledger number for currencies outside ISO 4217 and accepts custom ones', async () => {
    const fake = new FakeTigerBeetle();
    const store = new TigerBeetleLedgerStore({ client: fake });
    await expect(store.createAccounts([{ id: 'u', currency: 'USDC', type: 'asset' }])).rejects.toThrow(/currencies/);
    const withUsdc = new TigerBeetleLedgerStore({ client: fake, currencies: { USDC: 100001 } });
    await withUsdc.createAccounts([{ id: 'u', currency: 'USDC', type: 'asset' }]);
    expect([...fake.accounts.values()][0].ledger).toBe(100001);
  });

  it('uses ISO numeric codes as ledgers and TigerBeetle flags for overdraft limits', async () => {
    const fake = new FakeTigerBeetle();
    const store = new TigerBeetleLedgerStore({ client: fake });
    await store.createAccounts([
      { id: 'w', currency: 'NGN', type: 'liability', noOverdraft: true },
      { id: 'f', currency: 'NGN', type: 'asset', noOverdraft: true },
    ]);
    const w = fake.accounts.get(tbId('w'))!;
    const f = fake.accounts.get(tbId('f'))!;
    expect(w.ledger).toBe(566);
    expect(w.flags).toBe(2); // debits_must_not_exceed_credits
    expect(f.flags).toBe(4); // credits_must_not_exceed_debits
  });

  it('sends a batch as one linked chain and posts reservations with amount_max', async () => {
    const fake = new FakeTigerBeetle();
    const calls: any[] = [];
    const orig = fake.createTransfers.bind(fake);
    fake.createTransfers = async (b) => {
      calls.push(b.map((t) => ({ flags: t.flags, amount: t.amount })));
      return orig(b);
    };
    const store = new TigerBeetleLedgerStore({ client: fake });
    await store.createAccounts([
      { id: 'a', currency: 'NGN', type: 'asset' },
      { id: 'b', currency: 'NGN', type: 'liability' },
    ]);
    await store.createTransfers([
      { id: 'p1', kind: 'pending', debitAccountId: 'a', creditAccountId: 'b', amount: 5 },
      { id: 'p2', kind: 'pending', debitAccountId: 'a', creditAccountId: 'b', amount: 7 },
    ]);
    await store.createTransfers([{ id: 'p1:post', kind: 'post', pendingId: 'p1' }]);
    expect(calls[0]).toEqual([{ flags: 2 | 1, amount: 5n }, { flags: 2, amount: 7n }]);
    expect(calls[1]).toEqual([{ flags: 4, amount: (1n << 128n) - 1n }]);
    expect((await store.getTransfer('p1:post'))?.amount).toBe(5n);
  });

  it('recovers when metadata survived a batch TigerBeetle rejected', async () => {
    const fake = new FakeTigerBeetle();
    const metadata = new MemoryMetadataStore();
    await metadata.putAccount({ id: 'ghost', currency: 'NGN', type: 'asset', noOverdraft: false, normalBalance: 'debit' });
    const store = new TigerBeetleLedgerStore({ client: fake, metadata });
    await store.createAccounts([{ id: 'ghost', currency: 'NGN', type: 'asset' }]);
    expect(fake.accounts.has(tbId('ghost'))).toBe(true);
  });

  it('reports TigerBeetle rejections as LedgerErrors', async () => {
    const store = new TigerBeetleLedgerStore({ client: new FakeTigerBeetle() });
    await store.createAccounts([
      { id: 'a', currency: 'NGN', type: 'asset' },
      { id: 'b', currency: 'NGN', type: 'liability', noOverdraft: true },
    ]);
    const err = await store.createTransfers([{ id: 't', debitAccountId: 'b', creditAccountId: 'a', amount: 1 }]).catch((e) => e);
    expect(err).toBeInstanceOf(LedgerError);
    expect(err.code).toBe('insufficient_funds');
    expect(await store.getTransfer('t')).toBeUndefined();
  });
});
