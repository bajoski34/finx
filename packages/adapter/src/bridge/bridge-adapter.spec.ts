import * as crypto from 'node:crypto';
import { BridgeAdapter, mapTransferState } from './bridge-adapter';
import { mockFetch } from '../testing/mock-fetch';
import { ConfigError, NotSupportedError, ProviderError } from '../common/errors';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function sign(payload: string, t = Date.now()): string {
  const digest = crypto.createHash('sha256').update(`${t}.${payload}`).digest();
  const sig = crypto.sign('sha256', digest, privateKey).toString('base64');
  return `t=${t},v0=${sig}`;
}

describe('BridgeAdapter', () => {
  it('requires an api key', () => {
    expect(() => new BridgeAdapter({} as any)).toThrow(ConfigError);
  });

  it('creates a payout from a Bridge wallet to an external account', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /transfers', { status: 201, body: { id: 'tr_1', state: 'awaiting_funds', client_reference_id: 'ref-1' } }],
    ]);
    const bridge = new BridgeAdapter({ apiKey: 'sk_test', customerId: 'cus_1', fetch });

    const payout = await bridge.createPayout({
      amount: 12550,
      currency: 'USD',
      reference: 'ref-1',
      sourceAccountId: 'wallet_1',
      beneficiary: { id: 'ea_1' },
    });

    expect(payout).toMatchObject({ id: 'tr_1', transactionId: 'ref-1', status: 'pending' });
    expect(calls[0].url).toBe('https://api.sandbox.bridge.xyz/v0/transfers');
    expect(calls[0].headers['Api-Key']).toBe('sk_test');
    expect(calls[0].headers['Idempotency-Key']).toBe('ref-1');
    expect(calls[0].body).toMatchObject({
      amount: '125.50',
      on_behalf_of: 'cus_1',
      source: { payment_rail: 'bridge_wallet', currency: 'usdc', bridge_wallet_id: 'wallet_1' },
      destination: { payment_rail: 'ach', currency: 'usd', external_account_id: 'ea_1' },
    });
  });

  it('pays out to a wallet address', async () => {
    const { fetch, calls } = mockFetch([['POST /transfers', { body: { id: 'tr_2', state: 'payment_submitted' } }]]);
    const bridge = new BridgeAdapter({ apiKey: 'k', customerId: 'cus_1', fetch, environment: 'production' });
    const payout = await bridge.createPayout({
      amount: 1000,
      currency: 'USDC',
      reference: 'ref-2',
      sourceAccountId: 'w',
      beneficiary: { wallet: { address: '0xabc', network: 'base' } },
    });
    expect(calls[0].url.startsWith('https://api.bridge.xyz/v0')).toBe(true);
    expect(calls[0].body.destination).toEqual({ payment_rail: 'base', currency: 'usdc', to_address: '0xabc' });
    expect(calls[0].body.amount).toBe('10.00');
    expect(payout.status).toBe('processing');
  });

  it('returns deposit instructions for a payment intent', async () => {
    const instructions = { bank_account_number: '123', bank_routing_number: '021000021', amount: '50.00' };
    const { fetch } = mockFetch([['POST /transfers', { body: { id: 'tr_3', state: 'awaiting_funds', source_deposit_instructions: instructions } }]]);
    const bridge = new BridgeAdapter({ apiKey: 'k', customerId: 'cus_1', fetch });
    const intent = await bridge.createPaymentIntent({
      amount: 5000,
      currency: 'USD',
      providerOptions: { destination: { payment_rail: 'base', currency: 'usdc', to_address: '0x1' } },
    });
    expect(intent.status).toBe('pending');
    expect(intent.nextAction).toEqual({ type: 'bank_transfer', instructions });
  });

  it('creates and closes a virtual account', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /deactivate', { body: { id: 'va_1', status: 'deactivated' } }],
      [
        'POST /virtual_accounts',
        {
          body: {
            id: 'va_1',
            status: 'activated',
            source_deposit_instructions: { currency: 'usd', bank_account_number: '900', bank_routing_number: '101', bank_name: 'Lead Bank' },
          },
        },
      ],
    ]);
    const bridge = new BridgeAdapter({ apiKey: 'k', fetch });
    const va = await bridge.createVA({
      name: 'Ada',
      customerId: 'cus_9',
      providerOptions: { destination: { payment_rail: 'base', currency: 'usdc', address: '0x1' } },
    });
    expect(va).toMatchObject({ id: 'cus_9:va_1', status: 'active', accountNumber: '900', routingNumber: '101', currency: 'USD' });
    await bridge.closeVA(va.id);
    expect(calls[1].url).toContain('/customers/cus_9/virtual_accounts/va_1/deactivate');
  });

  it('surfaces provider errors with status and body', async () => {
    const { fetch } = mockFetch([['GET /transfers', { status: 400, body: { message: 'bad id' } }]]);
    const bridge = new BridgeAdapter({ apiKey: 'k', fetch });
    await expect(bridge.getPayout('x')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('bad id') });
    await expect(bridge.getPayout('x')).rejects.toBeInstanceOf(ProviderError);
  });

  it('refuses a payout without a reference, so a retry can never pay twice', async () => {
    const { fetch, calls } = mockFetch([]);
    const bridge = new BridgeAdapter({ apiKey: 'k', customerId: 'cus_1', fetch });
    await expect(bridge.createPayout({ amount: 100, currency: 'USD', sourceAccountId: 'w', beneficiary: { id: 'ea' } })).rejects.toBeInstanceOf(ConfigError);
    expect(calls).toHaveLength(0);
  });

  it('never exposes the api key when logged or serialised', () => {
    const bridge = new BridgeAdapter({ apiKey: 'sk_live_TOPSECRET', webhookPublicKey: publicPem });
    expect(require('node:util').inspect(bridge, { depth: 10, showHidden: true })).not.toContain('TOPSECRET');
    expect(JSON.stringify(bridge)).not.toContain('TOPSECRET');
  });

  it('does not support refunds', async () => {
    const bridge = new BridgeAdapter({ apiKey: 'k' });
    await expect(bridge.refund()).rejects.toBeInstanceOf(NotSupportedError);
  });

  describe('webhooks', () => {
    const payload = JSON.stringify({ event_id: 'wh_1', event_category: 'transfer', event_object: { id: 'tr_1', state: 'payment_processed', source: { payment_rail: 'bridge_wallet' }, destination: { payment_rail: 'ach' } } });

    it('accepts a valid signature', () => {
      const bridge = new BridgeAdapter({ apiKey: 'k', webhookPublicKey: publicPem });
      expect(bridge.verifyWebhook(sign(payload), payload)).toBe(true);
    });

    it('rejects a tampered body, a stale timestamp and garbage', () => {
      const bridge = new BridgeAdapter({ apiKey: 'k', webhookPublicKey: publicPem });
      expect(bridge.verifyWebhook(sign(payload), payload + ' ')).toBe(false);
      expect(bridge.verifyWebhook(sign(payload, Date.now() - 60 * 60 * 1000), payload)).toBe(false);
      expect(bridge.verifyWebhook('nonsense', payload)).toBe(false);
    });

    it('maps events to core events', () => {
      const bridge = new BridgeAdapter({ apiKey: 'k' });
      expect(bridge.mapWebhook(JSON.parse(payload))).toMatchObject({ type: 'events.payout.completed', id: 'wh_1', provider: 'bridge' });
      const transfer = (state: string) =>
        bridge.mapWebhook({
          event_id: 'w',
          event_category: 'transfer',
          event_object: { id: 'tr_1', state, client_reference_id: 'po-1', source: { payment_rail: 'bridge_wallet' }, destination: { payment_rail: 'ach' } },
        });
      expect(
        ['payment_processed', 'error', 'undeliverable', 'canceled', 'returned', 'refunded', 'payment_submitted', 'awaiting_funds'].map((st) => transfer(st).type),
      ).toEqual([
        'events.payout.completed',
        'events.payout.failed',
        'events.payout.failed',
        'events.payout.cancelled',
        'events.payout.reversed',
        'events.payout.reversed',
        'events.payout.pending',
        'events.payout.pending',
      ]);
      expect(transfer('returned').data).toMatchObject({ reference: 'po-1', payout_id: 'tr_1' });

      // Collections use transfers too: fiat in to crypto is a payment, not a payout.
      const moving = (source: string, destination: string, state = 'payment_processed') =>
        bridge.mapWebhook({ event_id: 'w', event_category: 'transfer', event_object: { id: 'tr_2', state, client_reference_id: 'r', source: { payment_rail: source }, destination: { payment_rail: destination } } }).type;
      expect(moving('ach_push', 'ethereum')).toBe('events.payment.succeeded');
      expect(moving('wire', 'bridge_wallet', 'returned')).toBe('events.payment.refunded');
      expect(moving('sepa', 'solana', 'error')).toBe('events.payment.failed');
      expect(moving('sepa', 'solana', 'awaiting_funds')).toBe('events.payment.pending');
      expect(moving('base', 'wire')).toBe('events.payout.completed');
      // Not clear which way: reported raw, so nothing settles on a guess.
      expect(moving('ethereum', 'solana')).toBe('events.bridge.transfer.payment_processed');
      expect(moving('ach', 'wire')).toBe('events.bridge.transfer.payment_processed');
      expect(moving('some_new_rail', 'ach')).toBe('events.bridge.transfer.payment_processed');
      expect(bridge.mapWebhook({ event_id: 'w', event_category: 'transfer', event_object: { id: 'x', state: 'payment_processed' } }).type).toBe('events.bridge.transfer.payment_processed');

      // You can say which way your own transfers go.
      const mine = new BridgeAdapter({ apiKey: 'k', classifyTransfer: (t) => (t.client_reference_id?.startsWith('po-') ? 'payout' : 'collection') });
      expect(mine.mapWebhook({ event_id: 'w', event_category: 'transfer', event_object: { state: 'payment_processed', client_reference_id: 'po-9', source: { payment_rail: 'ethereum' }, destination: { payment_rail: 'solana' } } }).type).toBe('events.payout.completed');
      expect(
        bridge.mapWebhook({
          event_category: 'virtual_account.activity',
          event_object: { type: 'funds_received', virtual_account_id: 'va_1', amount: '25.10', currency: 'usd' },
        }),
      ).toMatchObject({ type: 'events.virtual_account.credit', data: { virtual_account_id: 'va_1', amount: 2510, currency: 'USD' } });
      expect(bridge.mapWebhook({ event_category: 'customer', event_type: 'customer.updated' }).type).toBe('events.bridge.customer.updated');
    });
  });

  it('maps transfer states', () => {
    expect(mapTransferState('payment_processed')).toBe('completed');
    expect(mapTransferState('returned')).toBe('reversed');
    expect(mapTransferState('error')).toBe('failed');
    expect(mapTransferState('awaiting_funds')).toBe('pending');
  });
});
