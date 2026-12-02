/*
 * The payout lifecycle every adapter must support, end to end.
 *
 * For each registered adapter, real signed webhooks go through the inbox, the router and the ledger,
 * for every outcome the provider reports: completed, failed, cancelled, reversed (after completion),
 * pending, and duplicate deliveries. An adapter that reports payouts with non-standard event names, or
 * without the reference, fails here.
 *
 * Adding an adapter? Add a fixture below. The suite fails while any registered adapter has neither a
 * fixture nor an exemption with a reason.
 */
import * as crypto from 'node:crypto';
import { PAYOUT_EVENTS, PayoutRequest, RailAdapter, WebhookHeaders } from '@finxjs/core-domain';
import { createAdapter, listAdapters } from '@finxjs/adapters';
import { Ledger, MemoryLedgerStore, PayoutLedger } from '@finxjs/ledger';
import { MemoryInboxStore, WebhookInbox, handleWebhook } from '@finxjs/webhooks';
import { PayoutRouter } from './router';

type Outcome = 'completed' | 'failed' | 'cancelled' | 'reversed' | 'pending';

interface Fixture {
  config: Record<string, unknown>;
  /** Headers that make `body` verify, as the provider would send them. */
  sign(body: string): WebhookHeaders;
  /** The provider's webhook body for a payout with this reference reaching this state, or null if the provider has no such webhook. */
  payload(outcome: Outcome, reference: string): object | null;
  /** False when the provider's webhooks don't echo your reference; those payouts are settled by the sweep instead. */
  webhooksCarryReference?: boolean;
}

const bridgeKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

const fixtures: Record<string, Fixture> = {
  flutterwave: {
    config: { secretKey: 'FLWSECK_TEST-x', webhookSecretHash: 'flw-hash' },
    sign: () => ({ 'verif-hash': 'flw-hash' }),
    payload: (o, reference) => {
      const status = { completed: 'SUCCESSFUL', failed: 'FAILED', pending: 'NEW' }[o as string];
      return status ? { event: 'transfer.completed', data: { id: 501, status, reference, amount: 1000, currency: 'NGN' } } : null;
    },
  },
  bridge: {
    config: { apiKey: 'sk-test', webhookPublicKey: bridgeKeys.publicKey.export({ type: 'spki', format: 'pem' }) },
    sign: (body) => {
      const t = String(Date.now());
      const digest = crypto.createHash('sha256').update(`${t}.${body}`).digest();
      return { 'x-webhook-signature': `t=${t},v0=${crypto.sign('sha256', digest, bridgeKeys.privateKey).toString('base64')}` };
    },
    payload: (o, reference) => {
      const state = { completed: 'payment_processed', failed: 'error', cancelled: 'canceled', reversed: 'returned', pending: 'payment_submitted' }[o];
      return {
        event_id: `wh_${o}`,
        event_category: 'transfer',
        event_object: { id: 'tr_1', state, client_reference_id: reference, amount: '10.00', currency: 'usd', source: { payment_rail: 'bridge_wallet' }, destination: { payment_rail: 'ach' } },
      };
    },
  },
  nuvion: {
    config: { apiKey: 'nv-test', webhookSecret: 'nv-secret' },
    sign: (body) => {
      const ts = new Date().toISOString();
      return { 'x-nuvion-event-timestamp': ts, 'x-nuvion-event-signature': crypto.createHmac('sha256', 'nv-secret').update(`${ts}.${body}`).digest('hex') };
    },
    payload: (o, reference) => {
      const event = { completed: 'outflows.completed', failed: 'outflows.failed', cancelled: 'outflows.cancelled', pending: 'outflows.created' }[o as string];
      return event ? { id: `evt_${o}`, event, data: { id: 'out_1', unique_reference: reference, amount: 1000, currency: 'NGN' } } : null;
    },
  },
  sokin: {
    config: { clientId: 'c', clientSecret: 's', webhookAuthKey: 'sokin-key' },
    sign: () => ({ 'x-api-key': 'sokin-key' }),
    payload: (o) => {
      const type = { completed: 'instruction.instructions.processed', failed: 'instruction.instructions.rejected' }[o as string];
      return type ? { id: `n_${o}`, notificationType: type, instruction_reference: 'I-Payment-1' } : null;
    },
    webhooksCarryReference: false,
  },
  sandbox: {
    config: {},
    sign: () => ({}),
    payload: (o, reference) => ({ type: `payout.${o}`, data: { reference } }),
  },
};

const exempt: Record<string, string> = {
  jeeves: 'placeholder: no payout or webhook implementation yet',
};

it('every registered adapter has a lifecycle fixture or a stated exemption', () => {
  const missing = listAdapters()
    .map((m) => m.key)
    .filter((k) => !fixtures[k] && !exempt[k]);
  expect(missing).toEqual([]);
});

describe.each(Object.keys(fixtures))('%s payout lifecycle', (key) => {
  const f = fixtures[key];

  async function world() {
    const ledger = new Ledger(new MemoryLedgerStore());
    await ledger.openAccounts([
      { id: 'wallet', currency: 'NGN', type: 'liability', noOverdraft: true },
      { id: 'float:NGN', currency: 'NGN', type: 'asset' },
    ]);
    await ledger.record({ id: 'deposit', legs: [{ debit: 'float:NGN', credit: 'wallet', amount: 10_000 }] });
    const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });

    // Sending is stubbed (provider HTTP isn't what's under test); receiving uses the real adapter.
    let providerStatus = 'processing';
    const sender = {
      key,
      createPayout: async (r: PayoutRequest) => ({ id: `${key}-payout-1`, transactionId: r.reference, status: 'pending' }),
      getPayout: async (id: string) => ({ id, transactionId: id, status: providerStatus }),
    } as unknown as RailAdapter;
    let now = Date.now();
    const router = new PayoutRouter({ routes: [{ provider: key, adapter: sender, currencies: ['NGN'] }], now: () => new Date(now) });
    const inbox = new WebhookInbox({ adapters: { [key]: createAdapter(key, f.config) }, store: new MemoryInboxStore() });
    for (const type of Object.values(PAYOUT_EVENTS)) {
      inbox.on(type, async (e) => {
        await router.observe(e);
        await payouts.settle(e);
      });
    }

    await payouts.reserve({ reference: 'po-1', fromAccountId: 'wallet', amount: 4_000, currency: 'NGN' });
    expect((await router.payout({ reference: 'po-1', amount: 4_000, currency: 'NGN' })).status).toBe('submitted');

    const deliver = async (o: Outcome, times = 2) => {
      const body = JSON.stringify(f.payload(o, 'po-1'));
      for (let i = 0; i < times; i++) {
        const res = await handleWebhook(inbox, key, { rawBody: body, headers: f.sign(body) });
        expect(res.statusCode).toBe(200); // signed correctly, and a repeat is "duplicate", not an error
      }
      await inbox.process();
      expect(await inbox.deadLetters()).toEqual([]);
    };
    const state = async () => ({
      entry: (await ledger.getEntry('payout:po-1'))?.status,
      reversal: Boolean(await ledger.getEntry('payout:po-1:reversal')),
      attempt: (await router.getRecord('po-1'))?.attempts[0].outcome,
      balance: await ledger.balance('wallet'),
    });
    const sweepLater = async (status: string) => {
      providerStatus = status;
      now += 60 * 60 * 1000;
      for (const r of await router.sweep()) if (r.event) await payouts.settle(r.event);
    };
    const monitorLater = async (status: string) => {
      providerStatus = status;
      now += 24 * 60 * 60 * 1000;
      const { results } = await router.monitorSettled();
      for (const r of results) if (r.event) await payouts.settle(r.event);
      return results;
    };
    return { deliver, state, sweepLater, monitorLater };
  }

  const has = (o: Outcome) => f.payload(o, 'po-1') !== null;
  const viaWebhook = f.webhooksCarryReference !== false;

  if (viaWebhook) {
    it('reports every payout event with the standard name and the reference', () => {
      const adapter = createAdapter(key, f.config);
      for (const o of ['completed', 'failed', 'cancelled', 'reversed', 'pending'] as Outcome[]) {
        const p = f.payload(o, 'po-1');
        if (!p) continue;
        const e = adapter.mapWebhook(p);
        expect({ o, type: e.type, reference: e.data?.reference }).toEqual({ o, type: PAYOUT_EVENTS[o], reference: 'po-1' });
      }
    });

    if (has('completed')) {
      it('completed: posts the payout, once', async () => {
        const w = await world();
        await w.deliver('completed');
        expect(await w.state()).toMatchObject({ entry: 'committed', reversal: false, attempt: 'completed', balance: { posted: 6_000n, available: 6_000n } });
      });
    }

    for (const o of ['failed', 'cancelled'] as Outcome[]) {
      if (!has(o)) continue;
      it(`${o}: gives the money back, once`, async () => {
        const w = await world();
        await w.deliver(o);
        expect(await w.state()).toMatchObject({ entry: 'released', attempt: 'failed', balance: { posted: 10_000n, available: 10_000n } });
      });
    }

    if (has('reversed') && has('completed')) {
      it('reversed after completion: books the reversal, once, and never frees the payout for rerouting', async () => {
        const w = await world();
        await w.deliver('completed');
        await w.deliver('reversed');
        expect(await w.state()).toMatchObject({ entry: 'committed', reversal: true, attempt: 'reversed', balance: { posted: 10_000n, available: 10_000n } });
      });
    }

    if (has('pending')) {
      it('pending: changes nothing', async () => {
        const w = await world();
        await w.deliver('pending');
        expect(await w.state()).toMatchObject({ entry: 'pending', attempt: 'submitted', balance: { posted: 10_000n, available: 6_000n } });
      });
    }
  } else {
    it('webhooks without the reference are ignored safely, and the sweep settles the payout', async () => {
      const w = await world();
      for (const o of ['completed', 'failed'] as Outcome[]) if (has(o)) await w.deliver(o);
      expect(await w.state()).toMatchObject({ entry: 'pending', attempt: 'submitted', balance: { available: 6_000n } });
      await w.sweepLater('completed');
      expect(await w.state()).toMatchObject({ entry: 'committed', attempt: 'completed', balance: { posted: 6_000n } });
    });
  }

  it('the sweep releases a payout the provider reports as reversed before any completion was recorded', async () => {
    const w = await world();
    await w.sweepLater('reversed');
    expect(await w.state()).toMatchObject({ entry: 'released', reversal: false, attempt: 'reversed', balance: { available: 10_000n } });
  });

  it('the settled monitor books a return the provider never sent a webhook for: submitted, completed, committed, returned, reversed', async () => {
    const w = await world();
    // Completed, by webhook where the provider's webhooks can be matched, otherwise by the sweep.
    if (viaWebhook && has('completed')) await w.deliver('completed');
    else await w.sweepLater('completed');
    expect(await w.state()).toMatchObject({ entry: 'committed', reversal: false, attempt: 'completed', balance: { posted: 6_000n } });

    // A day later the provider shows it returned, and says nothing.
    expect((await w.monitorLater('reversed')).map((r) => r.outcome)).toEqual(['reversed']);
    expect(await w.state()).toMatchObject({ entry: 'committed', reversal: true, attempt: 'reversed', balance: { posted: 10_000n, available: 10_000n } });

    // Checked again: booked once, and no longer monitored.
    expect((await w.monitorLater('reversed')).length).toBe(0);
    expect((await w.state()).balance).toMatchObject({ posted: 10_000n });
  });
});
