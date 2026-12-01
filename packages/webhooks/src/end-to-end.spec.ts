import { FlutterwaveAdapter } from '@finxjs/adapters';
import { Ledger, MemoryLedgerStore, PayoutLedger } from '@finxjs/ledger';
import { WebhookInbox } from './inbox';
import { MemoryInboxStore } from './stores/memory';
import { handleWebhook } from './http';

it('a provider webhook settles the ledger exactly once, however often it is delivered', async () => {
  const ledger = new Ledger(new MemoryLedgerStore());
  await ledger.openAccounts([
    { id: 'wallet:ada', currency: 'NGN', type: 'liability', noOverdraft: true },
    { id: 'float:NGN', currency: 'NGN', type: 'asset' },
  ]);
  await ledger.record({ id: 'deposit', legs: [{ debit: 'float:NGN', credit: 'wallet:ada', amount: 1_000_000 }] });
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });
  await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet:ada', amount: 400_000, currency: 'NGN' });

  const inbox = new WebhookInbox({
    adapters: { flutterwave: new FlutterwaveAdapter({ secretKey: 'FLWSECK_TEST-x', webhookSecretHash: 'h' }) },
    store: new MemoryInboxStore(),
  });
  const outcomes: string[] = [];
  inbox.on('events.payout.completed', async (e) => void outcomes.push((await payouts.settle(e)).action));

  const delivery = { rawBody: JSON.stringify({ event: 'transfer.completed', data: { id: 5, status: 'SUCCESSFUL', reference: 'po-1', amount: 4000, currency: 'NGN' } }), headers: { 'verif-hash': 'h' } };
  for (let i = 0; i < 3; i++) expect((await handleWebhook(inbox, 'flutterwave', delivery)).statusCode).toBe(200);
  await inbox.process();
  await inbox.process();

  expect(outcomes).toEqual(['posted']);
  expect(await ledger.balance('wallet:ada')).toMatchObject({ posted: 600_000n, available: 600_000n });
});
