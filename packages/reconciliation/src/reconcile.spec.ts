import { Ledger, MemoryLedgerStore, PayoutLedger } from '@finxjs/ledger';
import { PayoutRouter } from '@finxjs/orchestration';
import { RailAdapter } from '@finxjs/core-domain';
import { applyFixes, reconcilePayouts } from './reconcile';
import { SettlementRow } from './types';

async function world() {
  const ledger = new Ledger(new MemoryLedgerStore());
  await ledger.openAccounts([
    { id: 'wallet:ada', currency: 'NGN', type: 'liability', noOverdraft: true },
    { id: 'float:NGN', currency: 'NGN', type: 'asset' },
  ]);
  await ledger.record({ id: 'deposit', legs: [{ debit: 'float:NGN', credit: 'wallet:ada', amount: 10_000_000 }] });
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });
  const reserve = (reference: string, amount = 100_000) => payouts.reserve({ reference, fromAccountId: 'wallet:ada', amount, currency: 'NGN' });
  const ev = (type: string, reference: string) => ({ type: `events.payout.${type}`, data: { reference } });
  return { ledger, payouts, reserve, ev };
}

const row = (reference: string, status: SettlementRow['status'], amount: number | bigint = 100_000, currency = 'NGN'): SettlementRow => ({ reference, status, amount, currency, fee: 1_000 });

describe('reconcilePayouts', () => {
  it('classifies every case', async () => {
    const { ledger, payouts, reserve, ev } = await world();
    for (const r of ['ok-paid', 'ok-failed', 'flight', 'behind-paid', 'behind-failed', 'wrong-amount', 'wrong-ccy', 'released-paid', 'reversed-paid', 'ahead', 'dup']) await reserve(r);
    await payouts.settle(ev('completed', 'ok-paid'));
    await payouts.settle(ev('failed', 'ok-failed'));
    await payouts.settle(ev('failed', 'released-paid'));
    await payouts.settle(ev('completed', 'reversed-paid'));
    await payouts.settle(ev('failed', 'reversed-paid'));
    await payouts.settle(ev('completed', 'ahead'));
    await payouts.settle(ev('completed', 'dup'));

    const result = await reconcilePayouts({
      provider: 'flutterwave',
      ledger,
      expected: ['ok-paid', 'never-reported'],
      rows: [
        row('ok-paid', 'completed'),
        row('ok-failed', 'failed'),
        row('flight', 'pending'),
        row('behind-paid', 'completed'),
        row('behind-failed', 'reversed'),
        row('wrong-amount', 'completed', 100_001),
        row('wrong-ccy', 'completed', 100_000, 'GHS'),
        row('released-paid', 'completed'),
        row('reversed-paid', 'completed'),
        row('ghost', 'completed'),
        row('ghost-failed', 'failed'),
        row('ahead', 'pending'),
        row('dup', 'completed'),
        row('dup', 'completed'),
      ],
    });
    expect(result.findings.map((f) => `${f.reference}:${f.kind}:${f.severity}`)).toEqual([
      'ok-paid:matched:ok',
      'ok-failed:matched:ok',
      'flight:in_flight:ok',
      'behind-paid:ledger_behind:fixable',
      'behind-failed:ledger_behind:fixable',
      'wrong-amount:amount_mismatch:critical',
      'wrong-ccy:amount_mismatch:critical',
      'released-paid:paid_but_ledger_released:critical',
      'reversed-paid:paid_but_ledger_released:critical',
      'ghost:missing_in_ledger:critical',
      'ahead:ledger_ahead:warning',
      'dup:matched:ok',
      'dup:duplicate_in_report:critical',
      'never-reported:missing_at_provider:warning',
    ]);
    expect(result.bySeverity).toEqual({ ok: 4, fixable: 2, warning: 2, critical: 6 });
    expect(result.counts.amount_mismatch).toBe(2);
    expect(result.totals).toEqual({ NGN: { paid: 800_001n, fees: 13_000n, rows: 13 }, GHS: { paid: 100_000n, fees: 1_000n, rows: 1 } });
    expect(result.findings[3].fix).toEqual({ type: 'events.payout.completed', provider: 'flutterwave', id: 'recon:flutterwave:behind-paid:completed', data: { reference: 'behind-paid' } });
    expect(result.findings[5].detail).toContain('100001 NGN');
  });

  it('flags a payout made by a provider the router never left it with', async () => {
    const { ledger, reserve } = await world();
    const adapter = (key: string) => ({ key, createPayout: async (r: any) => ({ id: `${key}-${r.reference}`, transactionId: 't', status: 'pending' }) }) as unknown as RailAdapter;
    const router = new PayoutRouter({
      routes: [
        { provider: 'a', adapter: adapter('a'), currencies: ['NGN'], cost: () => 1 },
        { provider: 'b', adapter: adapter('b'), currencies: ['NGN'], cost: () => 2 },
      ],
    });
    await reserve('po-1');
    await router.payout({ reference: 'po-1', amount: 100_000, currency: 'NGN' });
    const fromB = await reconcilePayouts({ provider: 'b', ledger, router, rows: [row('po-1', 'completed')] });
    expect(fromB.findings[0]).toMatchObject({ kind: 'unexpected_provider', severity: 'critical' });
    expect(fromB.findings[0].detail).toContain('a (submitted)');
    const fromA = await reconcilePayouts({ provider: 'a', ledger, router, rows: [row('po-1', 'completed')] });
    expect(fromA.findings[0].kind).toBe('ledger_behind');
  });
});

describe('applyFixes', () => {
  it('fixes only ledger_behind, and is safe to run twice', async () => {
    const { ledger, payouts, reserve } = await world();
    await reserve('paid');
    await reserve('bounced');
    await reserve('wrong');
    const rows = [row('paid', 'completed'), row('bounced', 'failed'), row('wrong', 'completed', 5)];
    const first = await reconcilePayouts({ provider: 'p', ledger, rows });
    expect(await applyFixes(first, { payouts })).toEqual({ applied: [{ reference: 'paid', outcome: 'completed' }, { reference: 'bounced', outcome: 'failed' }], reroutable: [] });
    expect((await ledger.getEntry('payout:paid'))?.status).toBe('committed');
    expect((await ledger.getEntry('payout:bounced'))?.status).toBe('released');
    expect((await ledger.getEntry('payout:wrong'))?.status).toBe('pending'); // critical: left alone

    const again = await reconcilePayouts({ provider: 'p', ledger, rows });
    expect(again.bySeverity).toEqual({ ok: 2, fixable: 0, warning: 0, critical: 1 });
    expect((await applyFixes(again, { payouts })).applied).toEqual([]);
    expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 9_900_000n, available: 9_800_000n });
  });

  it('keeps the money reserved when the router can send a failed payout elsewhere', async () => {
    const { ledger, payouts, reserve } = await world();
    const adapter = (key: string) => ({ key, createPayout: async (r: any) => ({ id: `${key}-${r.reference}`, transactionId: 't' }) }) as unknown as RailAdapter;
    const router = new PayoutRouter({ routes: [{ provider: 'a', adapter: adapter('a'), currencies: ['NGN'], cost: () => 1 }, { provider: 'b', adapter: adapter('b'), currencies: ['NGN'], cost: () => 2 }] });
    await reserve('po-1');
    await router.payout({ reference: 'po-1', amount: 100_000, currency: 'NGN' });
    const result = await reconcilePayouts({ provider: 'a', ledger, router, rows: [row('po-1', 'failed')] });
    expect(await applyFixes(result, { payouts, router })).toEqual({ applied: [], reroutable: ['po-1'] });
    expect((await ledger.getEntry('payout:po-1'))?.status).toBe('pending');
    expect(await router.payout({ reference: 'po-1', amount: 100_000, currency: 'NGN' })).toMatchObject({ status: 'submitted', provider: 'b' });
  });
});
