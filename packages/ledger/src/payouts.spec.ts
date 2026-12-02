import { FlutterwaveAdapter } from '@finxjs/adapters';
import { Ledger } from './ledger';
import { PayoutLedger } from './payouts';
import { MemoryLedgerStore } from './stores/memory';
import { LedgerError } from './errors';

async function setup() {
  const ledger = new Ledger(new MemoryLedgerStore());
  await ledger.openAccounts([
    { id: 'wallet:ada', currency: 'NGN', type: 'liability', noOverdraft: true },
    { id: 'float:NGN', currency: 'NGN', type: 'asset' },
    { id: 'fees:NGN', currency: 'NGN', type: 'revenue' },
  ]);
  await ledger.record({ id: 'deposit-1', legs: [{ debit: 'float:NGN', credit: 'wallet:ada', amount: 1_000_000 }] });
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}`, feeAccount: (c) => `fees:${c}` });
  return { ledger, payouts };
}

const flw = new FlutterwaveAdapter({ secretKey: 'FLWSECK_TEST-x' });
const transferWebhook = (status: 'SUCCESSFUL' | 'FAILED', reference = 'po-1') =>
  flw.mapWebhook({ event: 'transfer.completed', data: { id: 9, status, reference, amount: 5000, currency: 'NGN' } });

describe('PayoutLedger', () => {
  it('holds the payout and fee while the payout is in flight', async () => {
    const { ledger, payouts } = await setup();
    await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'ngn', fee: 5_000 });
    expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 1_000_000n, available: 495_000n });
    await expect(payouts.reserve({ reference: 'po-2', fromAccountId: 'wallet:ada', amount: 495_001, currency: 'NGN' })).rejects.toMatchObject({
      code: 'insufficient_funds',
    });
  });

  it('posts on a real Flutterwave "transfer.completed" SUCCESSFUL webhook', async () => {
    const { ledger, payouts } = await setup();
    await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'NGN', fee: 5_000 });
    expect(await payouts.settle(transferWebhook('SUCCESSFUL'))).toEqual({ action: 'posted', reference: 'po-1' });
    expect(await payouts.settle(transferWebhook('SUCCESSFUL'))).toEqual({ action: 'posted', reference: 'po-1' }); // duplicate webhook
    expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 495_000n, available: 495_000n });
    expect((await ledger.balance('float:NGN')).posted).toBe(500_000n);
    expect((await ledger.balance('fees:NGN')).posted).toBe(5_000n);
  });

  it('gives the money back on a FAILED webhook', async () => {
    const { ledger, payouts } = await setup();
    await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'NGN', fee: 5_000 });
    expect(await payouts.settle(transferWebhook('FAILED'))).toEqual({ action: 'voided', reference: 'po-1' });
    expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 1_000_000n, available: 1_000_000n });
    expect((await ledger.balance('fees:NGN')).posted).toBe(0n);
  });

  it('reverses a payout returned after it completed, keeping the fee by default', async () => {
    const { ledger, payouts } = await setup();
    await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'NGN', fee: 5_000 });
    await payouts.settle(transferWebhook('SUCCESSFUL'));
    expect(await payouts.settle(transferWebhook('FAILED'))).toEqual({ action: 'reversed', reference: 'po-1' });
    expect(await payouts.settle(transferWebhook('FAILED'))).toEqual({ action: 'reversed', reference: 'po-1' }); // idempotent
    expect((await ledger.balance('wallet:ada')).posted).toBe(995_000n);
    expect((await ledger.balance('fees:NGN')).posted).toBe(5_000n);
  });

  it('can refund the fee on reversal', async () => {
    const { ledger } = await setup();
    const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}`, feeAccount: (c) => `fees:${c}`, refundFeeOnReversal: true });
    await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'NGN', fee: 5_000 });
    await payouts.settle(transferWebhook('SUCCESSFUL'));
    await payouts.settle(transferWebhook('FAILED'));
    expect((await ledger.balance('wallet:ada')).posted).toBe(1_000_000n);
    expect((await ledger.balance('fees:NGN')).posted).toBe(0n);
  });

  it('ignores unrelated and unknown events', async () => {
    const { payouts } = await setup();
    expect(await payouts.settle({ type: 'events.payment.succeeded', data: { reference: 'x' } })).toMatchObject({ action: 'ignored', reason: 'not_a_payout_event' });
    expect(await payouts.settle({ type: 'events.payout.completed', data: {} })).toMatchObject({ action: 'ignored', reason: 'no_reference' });
    expect(await payouts.settle(transferWebhook('SUCCESSFUL', 'never-reserved'))).toMatchObject({ action: 'ignored', reason: 'unknown_payout' });
  });

  it('releases a payout the provider rejected outright', async () => {
    const { ledger, payouts } = await setup();
    await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'NGN' });
    await payouts.release('po-1');
    expect((await ledger.balance('wallet:ada')).available).toBe(1_000_000n);
    expect((await ledger.getEntry('payout:po-1'))?.status).toBe('released');
  });

  it('takes fee legs to several accounts in the same entry, and refunds them all on reversal when asked', async () => {
    const { ledger } = await setup();
    await ledger.openAccount({ id: 'partner:NGN', currency: 'NGN', type: 'revenue' });
    const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}`, refundFeeOnReversal: true });
    await payouts.reserve({
      reference: 'po-9',
      fromAccountId: 'wallet:ada',
      amount: 500_000,
      currency: 'NGN',
      fees: [{ accountId: 'fees:NGN', amount: 4_000 }, { accountId: 'partner:NGN', amount: 1_000 }, { accountId: 'fees:NGN', amount: 0 }],
    });
    expect((await ledger.getEntry('payout:po-9'))?.legs).toHaveLength(3);
    expect((await ledger.balance('wallet:ada')).available).toBe(495_000n);
    await payouts.settle(transferWebhook('SUCCESSFUL', 'po-9'));
    expect((await ledger.balance('partner:NGN')).posted).toBe(1_000n);
    await payouts.settle(transferWebhook('FAILED', 'po-9'));
    expect((await ledger.balance('wallet:ada')).posted).toBe(1_000_000n);
    expect((await ledger.balance('partner:NGN')).posted).toBe(0n);
    expect((await ledger.balance('fees:NGN')).posted).toBe(0n);
  });

  it('needs a fee account to charge fees', async () => {
    const ledger = new Ledger(new MemoryLedgerStore());
    const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });
    await expect(payouts.reserve({ reference: 'r', fromAccountId: 'w', amount: 1, currency: 'NGN', fee: 1 })).rejects.toBeInstanceOf(LedgerError);
  });
});

describe('completion after the money was released', () => {
  it('books nothing and reports a conflict instead of failing', async () => {
    const ledger = new Ledger(new MemoryLedgerStore());
    await ledger.openAccounts([
      { id: 'w', currency: 'NGN', type: 'liability', noOverdraft: true },
      { id: 'float:NGN', currency: 'NGN', type: 'asset' },
    ]);
    await ledger.record({ id: 'dep', legs: [{ debit: 'float:NGN', credit: 'w', amount: 1_000 }] });
    const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });
    await payouts.reserve({ reference: 'r', fromAccountId: 'w', amount: 400, currency: 'NGN' });
    expect(await payouts.settle({ type: 'events.payout.failed', data: { reference: 'r' } })).toMatchObject({ action: 'voided' });
    expect(await payouts.settle({ type: 'events.payout.completed', data: { reference: 'r' } })).toEqual({ action: 'conflict', reason: 'completed_after_release', reference: 'r' });
    expect((await ledger.getEntry('payout:r'))?.status).toBe('released');
    expect(await ledger.balance('w')).toMatchObject({ posted: 1_000n, available: 1_000n });
  });
});

