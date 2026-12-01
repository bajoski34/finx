import { FlutterwaveAdapter } from '@finxjs/adapters';
import { Ledger, MemoryLedgerStore, PayoutLedger } from '@finxjs/ledger';
import { Pricing } from './pricing';
import { payoutReservation } from './ledger';

const pricing = new Pricing({
  plans: [
    {
      id: 'standard',
      version: 1,
      rules: [
        { name: 'processing', fee: { type: 'percent', bps: 150, plus: 10_000 }, max: 500_000 },
        { name: 'instant', match: { rail: 'instant' }, fee: { type: 'fixed', amount: 5_000 }, split: [{ account: 'platform', weight: 80 }, { account: 'partner:acme', weight: 20 }] },
      ],
    },
    { id: 'net', version: 1, rules: [{ name: 'processing', fee: { type: 'percent', bps: 100 }, bearer: 'recipient' }] },
  ],
  defaultPlanId: 'standard',
});

async function setup() {
  const ledger = new Ledger(new MemoryLedgerStore());
  await ledger.openAccounts([
    { id: 'wallet:ada', currency: 'NGN', type: 'liability', noOverdraft: true },
    { id: 'float:NGN', currency: 'NGN', type: 'asset' },
    { id: 'revenue:platform:NGN', currency: 'NGN', type: 'revenue' },
    { id: 'revenue:partner:acme:NGN', currency: 'NGN', type: 'revenue' },
  ]);
  await ledger.record({ id: 'deposit', legs: [{ debit: 'float:NGN', credit: 'wallet:ada', amount: 20_000_000 }] });
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });
  const feeAccount = (account: string, currency: string) => `revenue:${account}:${currency}`;
  return { ledger, payouts, feeAccount };
}

const flw = new FlutterwaveAdapter({ secretKey: 'FLWSECK_TEST-x' });

describe('quote → ledger → webhook', () => {
  it('holds exactly the quoted debit, splits revenue, and settles on the webhook', async () => {
    const { ledger, payouts, feeAccount } = await setup();
    const quote = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', rail: 'instant' });
    const reservation = payoutReservation(quote, { reference: 'po-7', fromAccountId: 'wallet:ada', feeAccount });
    expect(reservation.fees).toEqual([
      { accountId: 'revenue:platform:NGN', amount: 164_000n },
      { accountId: 'revenue:partner:acme:NGN', amount: 1_000n },
    ]);

    await payouts.reserve(reservation);
    expect((await ledger.balance('wallet:ada')).available).toBe(20_000_000n - quote.debitAmount);

    await payouts.settle(flw.mapWebhook({ event: 'transfer.completed', data: { id: 1, status: 'SUCCESSFUL', reference: 'po-7', amount: 100_000, currency: 'NGN' } }));
    expect((await ledger.balance('wallet:ada')).posted).toBe(20_000_000n - 10_165_000n);
    expect((await ledger.balance('float:NGN')).posted).toBe(20_000_000n - 10_000_000n);
    expect((await ledger.balance('revenue:platform:NGN')).posted).toBe(164_000n);
    expect((await ledger.balance('revenue:partner:acme:NGN')).posted).toBe(1_000n);
    expect((await ledger.getEntry('payout:po-7'))?.legs[0].metadata).toMatchObject({ quoteId: quote.id, planId: 'standard', planVersion: 1 });
  });

  it('sends the net amount when the recipient pays the fee', async () => {
    const { ledger, payouts, feeAccount } = await setup();
    const quote = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', planId: 'net' });
    await payouts.reserve(payoutReservation(quote, { reference: 'po-8', fromAccountId: 'wallet:ada', feeAccount }));
    await payouts.settle({ type: 'events.payout.completed', data: { reference: 'po-8' } });
    expect((await ledger.balance('wallet:ada')).posted).toBe(10_000_000n);
    expect((await ledger.balance('float:NGN')).posted).toBe(20_000_000n - 9_900_000n);
    expect((await ledger.balance('revenue:platform:NGN')).posted).toBe(100_000n);
  });

  it('only turns payout quotes into payout reservations', () => {
    const quote = pricing.quote({ kind: 'collection', amount: 1_000, currency: 'NGN' });
    expect(() => payoutReservation(quote, { reference: 'x', fromAccountId: 'w', feeAccount: (a) => a })).toThrow(/not a payout/);
  });
});
