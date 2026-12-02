import { PayoutRequest, RailAdapter } from '@finxjs/core-domain';
import { Ledger, MemoryLedgerStore, PayoutLedger } from '@finxjs/ledger';
import { PayoutRouter } from '@finxjs/orchestration';
import { applyFixes, reconcilePayouts } from './reconcile';
import { rowsFromCsv } from './csv';
import { toMinorUnits } from './money';
import { SettlementRow } from './types';

it('a missed webhook is caught by the sweep, a settlement CSV confirms the day, and nothing is settled twice', async () => {
  let clock = Date.parse('2026-12-02T09:00:00Z');
  const ledger = new Ledger(new MemoryLedgerStore());
  await ledger.openAccounts([
    { id: 'wallet:ada', currency: 'NGN', type: 'liability', noOverdraft: true },
    { id: 'float:NGN', currency: 'NGN', type: 'asset' },
  ]);
  await ledger.record({ id: 'deposit', legs: [{ debit: 'float:NGN', credit: 'wallet:ada', amount: 5_000_000 }] });
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });

  const status: Record<string, string> = {};
  const flw = {
    key: 'flutterwave',
    createPayout: async (r: PayoutRequest) => ({ id: `flw-${r.reference}`, transactionId: 't', status: 'pending' }),
    getPayout: async (id: string) => ({ id, transactionId: 't', status: status[id] ?? 'processing' }),
  } as unknown as RailAdapter;
  const router = new PayoutRouter({ routes: [{ provider: 'flutterwave', adapter: flw, currencies: ['NGN'] }], now: () => new Date(clock) });

  for (const [ref, amount] of [['inv-1', 150_050], ['inv-2', 200_000], ['inv-3', 99_999]] as const) {
    await payouts.reserve({ reference: ref, fromAccountId: 'wallet:ada', amount, currency: 'NGN' });
    await router.payout({ reference: ref, amount, currency: 'NGN' });
  }
  await payouts.settle({ type: 'events.payout.completed', data: { reference: 'inv-1' } }); // webhook arrived

  // inv-2's webhook never came. Twenty minutes later the sweep asks Flutterwave.
  status['flw-inv-1'] = 'completed';
  status['flw-inv-2'] = 'completed';
  clock += 20 * 60 * 1000;
  for (const r of await router.sweep()) if (r.event) await payouts.settle(r.event);
  expect((await ledger.getEntry('payout:inv-2'))?.status).toBe('committed');

  // Next morning: the settlement export. inv-3 failed at the bank, and nobody told us.
  const csv = [
    'Reference,Amount,Currency,Status,Fee',
    'inv-1,"1,500.50",NGN,SUCCESSFUL,10.75',
    'inv-2,2000.00,NGN,SUCCESSFUL,10.75',
    'inv-3,999.99,NGN,FAILED,0',
  ].join('\r\n');
  const rows = rowsFromCsv<SettlementRow>(csv, (r) => ({
    reference: r['Reference'],
    amount: toMinorUnits(r['Amount'], r['Currency']),
    currency: r['Currency'],
    status: r['Status'] === 'SUCCESSFUL' ? 'completed' : 'failed',
    fee: toMinorUnits(r['Fee'], r['Currency']),
  }));
  const result = await reconcilePayouts({ provider: 'flutterwave', ledger, router, rows });
  expect(result.findings.map((f) => `${f.reference}:${f.kind}`)).toEqual(['inv-1:matched', 'inv-2:matched', 'inv-3:ledger_behind']);
  expect(result.totals['NGN']).toEqual({ paid: 350_050n, fees: 2_150n, rows: 3 });

  // Only provider, so nowhere to reroute: the reservation is released.
  expect(await applyFixes(result, { payouts, router })).toEqual({ applied: [{ reference: 'inv-3', outcome: 'failed' }], reroutable: [] });
  expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 4_649_950n, available: 4_649_950n });
  expect((await reconcilePayouts({ provider: 'flutterwave', ledger, router, rows })).bySeverity).toEqual({ ok: 3, fixable: 0, warning: 0, critical: 0 });
  expect(await router.sweep()).toEqual([]);
});
