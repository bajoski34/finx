import { FlutterwaveAdapter, ProviderError } from '@finxjs/adapters';
import { PayoutRequest } from '@finxjs/core-domain';
import { Ledger, MemoryLedgerStore, PayoutLedger } from '@finxjs/ledger';
import { MemoryInboxStore, WebhookInbox, handleWebhook } from '@finxjs/webhooks';
import { PayoutRouter } from './router';
import { fakeAdapter } from './testing/fake-adapter';

it('reserves, routes around a refusal, reroutes after a failure webhook, and settles once', async () => {
  // Ledger: Ada has ₦10,000.
  const ledger = new Ledger(new MemoryLedgerStore());
  await ledger.openAccounts([
    { id: 'wallet:ada', currency: 'NGN', type: 'liability', noOverdraft: true },
    { id: 'float:NGN', currency: 'NGN', type: 'asset' },
  ]);
  await ledger.record({ id: 'deposit', legs: [{ debit: 'float:NGN', credit: 'wallet:ada', amount: 1_000_000 }] });
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });

  // Providers: the cheapest is rate-limiting, Flutterwave is real (over a mock HTTP API), backup is last.
  const flwCalls: any[] = [];
  const flw = new FlutterwaveAdapter({
    secretKey: 'FLWSECK_TEST-x',
    webhookSecretHash: 'h',
    fetch: async (_url, init) => {
      flwCalls.push(JSON.parse(init!.body as string));
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'success', data: { id: 77, status: 'NEW', reference: 'po-1' } }) };
    },
  });
  const cheap = fakeAdapter('cheap', () => {
    throw new ProviderError('cheap', 429, null);
  });
  const backup = fakeAdapter('backup');
  const router = new PayoutRouter({
    routes: [
      { provider: 'cheap', adapter: cheap.adapter, currencies: ['NGN'], cost: () => 1_000 },
      { provider: 'flutterwave', adapter: flw, currencies: ['NGN'], cost: () => 2_000 },
      { provider: 'backup', adapter: backup.adapter, currencies: ['NGN'], cost: () => 5_000 },
    ],
  });

  const request: PayoutRequest = { amount: 400_000, currency: 'NGN', reference: 'po-1', beneficiary: { name: 'Ada', bank: { bankCode: '044', accountNumber: '0690000040' } } };
  await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 400_000, currency: 'NGN' });
  expect(await router.payout(request)).toMatchObject({ status: 'submitted', provider: 'flutterwave' });
  expect(flwCalls[0]).toMatchObject({ reference: 'po-1', amount: 4000, currency: 'NGN' });

  // Webhooks: a failure from Flutterwave means try the next provider, keeping the money reserved.
  const inbox = new WebhookInbox({ adapters: { flutterwave: flw }, store: new MemoryInboxStore() });
  const handle = async (e: any) => {
    const seen = await router.observe(e);
    if (seen.canReroute) {
      const next = await router.payout(request);
      if (next.status !== 'not_sent') return; // another provider has it: keep the reservation
    }
    await payouts.settle(e);
  };
  inbox.on('events.payout.completed', handle).on('events.payout.failed', handle);

  const failed = { rawBody: JSON.stringify({ event: 'transfer.completed', data: { id: 77, status: 'FAILED', reference: 'po-1', amount: 4000, currency: 'NGN' } }), headers: { 'verif-hash': 'h' } };
  await handleWebhook(inbox, 'flutterwave', failed);
  await handleWebhook(inbox, 'flutterwave', failed); // provider retry: dropped
  await inbox.process();

  expect(backup.calls).toHaveLength(1);
  expect(cheap.calls).toHaveLength(1);
  expect(flwCalls).toHaveLength(1);
  expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 1_000_000n, available: 600_000n }); // still held

  // The backup provider confirms. Settled exactly once.
  await handle({ type: 'events.payout.completed', provider: 'backup', data: { reference: 'po-1', currency: 'NGN' } });
  expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 600_000n, available: 600_000n });
  expect((await router.getRecord('po-1'))?.attempts.map((a) => `${a.provider}:${a.outcome}`)).toEqual(['cheap:rejected', 'flutterwave:failed', 'backup:completed']);
  expect(await router.payout(request)).toMatchObject({ status: 'completed', provider: 'backup', reused: true });
});
