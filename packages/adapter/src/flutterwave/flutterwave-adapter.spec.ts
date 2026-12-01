import * as crypto from 'node:crypto';
import { FlutterwaveAdapter, mapTransferStatus } from './flutterwave-adapter';
import { mockFetch } from '../testing/mock-fetch';
import { ConfigError, ProviderError } from '../common/errors';

const KEY = 'FLWSECK_TEST-abc-X';

describe('FlutterwaveAdapter', () => {
  it('requires a secret key and detects test mode', () => {
    expect(() => new FlutterwaveAdapter({} as any)).toThrow(ConfigError);
    expect(new FlutterwaveAdapter({ secretKey: KEY }).isTestMode).toBe(true);
    expect(new FlutterwaveAdapter({ secretKey: 'FLWSECK-live' }).isTestMode).toBe(false);
  });

  it('creates a hosted checkout and returns the link', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /payments', { body: { status: 'success', data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/abc' } } }],
    ]);
    const flw = new FlutterwaveAdapter({ secretKey: KEY, redirectUrl: 'https://shop.test/done', fetch });

    const intent = await flw.createPaymentIntent({
      amount: 250000,
      currency: 'ngn',
      reference: 'order-7',
      customer: { email: 'ada@example.com', name: 'Ada' },
    });

    expect(intent).toMatchObject({ id: 'order-7', status: 'pending', nextAction: { type: 'redirect', url: 'https://checkout.flutterwave.com/v3/hosted/pay/abc' } });
    expect(calls[0].url).toBe('https://api.flutterwave.com/v3/payments');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].body).toMatchObject({
      tx_ref: 'order-7',
      amount: '2500.00',
      currency: 'NGN',
      redirect_url: 'https://shop.test/done',
      customer: { email: 'ada@example.com', name: 'Ada' },
    });
  });

  it('needs a customer email and redirect url for checkout', async () => {
    const flw = new FlutterwaveAdapter({ secretKey: KEY, fetch: mockFetch([]).fetch });
    await expect(flw.createPaymentIntent({ amount: 100, currency: 'NGN', customer: { email: 'a@b.c' } })).rejects.toBeInstanceOf(ConfigError);
    await expect(
      flw.createPaymentIntent({ amount: 100, currency: 'NGN', providerOptions: { redirectUrl: 'https://x' } }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  describe('confirmPaymentIntent', () => {
    const verified = (amount: number, currency = 'NGN', status = 'successful') =>
      mockFetch([['GET /transactions/verify_by_reference', { body: { status: 'success', data: { id: 4321, status, amount, currency } } }]]);

    it('verifies by tx_ref', async () => {
      const { fetch, calls } = verified(2500);
      const ref = await new FlutterwaveAdapter({ secretKey: KEY, fetch }).confirmPaymentIntent('order-7');
      expect(calls[0].url).toBe('https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=order-7');
      expect(ref).toMatchObject({ id: 'order-7', providerId: '4321', status: 'completed' });
    });

    it('fails an underpayment or wrong currency', async () => {
      const flw = (amount: number, currency?: string) => new FlutterwaveAdapter({ secretKey: KEY, fetch: verified(amount, currency).fetch });
      expect((await flw(2500).confirmPaymentIntent('o', { amount: 250000, currency: 'NGN' })).status).toBe('completed');
      expect((await flw(2499.99).confirmPaymentIntent('o', { amount: 250000, currency: 'NGN' })).status).toBe('failed');
      expect((await flw(2500, 'GHS').confirmPaymentIntent('o', { amount: 250000, currency: 'NGN' })).status).toBe('failed');
    });

    it('reports failed and pending payments', async () => {
      const failed = new FlutterwaveAdapter({ secretKey: KEY, fetch: verified(10, 'NGN', 'failed').fetch });
      const pending = new FlutterwaveAdapter({ secretKey: KEY, fetch: verified(10, 'NGN', 'pending').fetch });
      expect((await failed.confirmPaymentIntent('o')).status).toBe('failed');
      expect((await pending.confirmPaymentIntent('o')).status).toBe('pending');
    });
  });

  it('refunds fully or partially', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /transactions/4321/refund', { body: { status: 'success', data: { id: 99, amount_refunded: 500, currency: 'NGN' } } }],
    ]);
    const flw = new FlutterwaveAdapter({ secretKey: KEY, fetch });
    await expect(flw.refund('4321')).resolves.toEqual({ id: '99', transactionId: '4321', amount: 50000 });
    await flw.refund('4321', 20000);
    expect(calls[0].body).toEqual({});
    expect(calls[1].body).toEqual({ amount: '200.00' });
  });

  it('sends a bank payout using the reference as duplicate guard', async () => {
    const { fetch, calls } = mockFetch([['POST /transfers', { body: { status: 'success', data: { id: 777, status: 'NEW', reference: 'pay-1' } } }]]);
    const flw = new FlutterwaveAdapter({ secretKey: KEY, fetch });
    const payout = await flw.createPayout({
      amount: 1500050,
      currency: 'NGN',
      reference: 'pay-1',
      narration: 'Salary',
      beneficiary: { name: 'Ada Lovelace', bank: { bankCode: '044', accountNumber: '0690000040' } },
    });
    expect(payout).toMatchObject({ id: '777', transactionId: 'pay-1', status: 'pending' });
    expect(calls[0].body).toMatchObject({
      account_bank: '044',
      account_number: '0690000040',
      amount: 15000.5,
      currency: 'NGN',
      narration: 'Salary',
      reference: 'pay-1',
      beneficiary_name: 'Ada Lovelace',
    });
  });

  it('needs a reference for payouts', async () => {
    const { fetch, calls } = mockFetch([]);
    const flw = new FlutterwaveAdapter({ secretKey: KEY, fetch });
    await expect(
      flw.createPayout({ amount: 100, currency: 'NGN', beneficiary: { bank: { bankCode: '044', accountNumber: '0690000040' } } }),
    ).rejects.toThrow(/reference/);
    expect(calls).toHaveLength(0);
  });

  it('does not let providerOptions.transfer change amount, destination or reference', async () => {
    const { fetch, calls } = mockFetch([['POST /transfers', { body: { status: 'success', data: { id: 1, status: 'NEW' } } }]]);
    const flw = new FlutterwaveAdapter({ secretKey: KEY, fetch });
    await flw.createPayout({
      amount: 10000,
      currency: 'NGN',
      reference: 'safe-ref',
      beneficiary: { bank: { bankCode: '044', accountNumber: '0690000040' } },
      providerOptions: { transfer: { amount: 999999, account_number: '0000000000', reference: 'evil', beneficiary_name: 'Ok' } },
    });
    expect(calls[0].body).toMatchObject({ amount: 100, account_number: '0690000040', reference: 'safe-ref', beneficiary_name: 'Ok' });
  });

  it('never exposes the secret key or hash when logged', () => {
    const flw = new FlutterwaveAdapter({ secretKey: 'FLWSECK-TOPSECRET', webhookSecretHash: 'TOPSECRET2' });
    const dump = require('node:util').inspect(flw, { depth: 10, showHidden: true }) + JSON.stringify(flw);
    expect(dump).not.toContain('TOPSECRET');
  });

  it('treats a 200 with status "error" as a provider error', async () => {
    const { fetch } = mockFetch([['GET /transfers/1', { body: { status: 'error', message: 'Transfer not found', data: null } }]]);
    const flw = new FlutterwaveAdapter({ secretKey: KEY, fetch });
    await expect(flw.getPayout('1')).rejects.toBeInstanceOf(ProviderError);
    await expect(flw.getPayout('1')).rejects.toThrow('Transfer not found');
  });

  it('gets payout status', async () => {
    const { fetch } = mockFetch([['GET /transfers/777', { body: { status: 'success', data: { id: 777, status: 'SUCCESSFUL', reference: 'pay-1' } } }]]);
    await expect(new FlutterwaveAdapter({ secretKey: KEY, fetch }).getPayout('777')).resolves.toMatchObject({ status: 'completed', transactionId: 'pay-1' });
  });

  it('creates and closes a virtual account', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /virtual-account-numbers/URF_1', { body: { status: 'success', data: { status: '00', status_desc: 'Deactivated successfully' } } }],
      [
        'POST /virtual-account-numbers',
        {
          body: {
            status: 'success',
            data: { order_ref: 'URF_1', account_number: '7824822527', bank_name: 'WEMA BANK', created_at: '2026-12-01 10:00:00' },
          },
        },
      ],
    ]);
    const flw = new FlutterwaveAdapter({ secretKey: KEY, fetch });
    const va = await flw.createVA({ name: 'Ada Lovelace', providerOptions: { email: 'ada@example.com', isPermanent: true, bvn: '12345678901' } });
    expect(va).toMatchObject({ id: 'URF_1', accountNumber: '7824822527', bankName: 'WEMA BANK', status: 'active', currency: 'NGN', createdAt: '2026-12-01T10:00:00.000Z' });
    expect(calls[0].body).toMatchObject({ email: 'ada@example.com', is_permanent: true, bvn: '12345678901', firstname: 'Ada', lastname: 'Lovelace', currency: 'NGN' });

    await flw.closeVA('URF_1');
    expect(calls[1].url).toBe('https://api.flutterwave.com/v3/virtual-account-numbers/URF_1');
    expect(calls[1].body).toEqual({ status: 'inactive' });
  });

  describe('webhooks', () => {
    const secret = 'my-secret-hash';
    const payload = JSON.stringify({ event: 'charge.completed', data: { id: 1, tx_ref: 'order-7', amount: 2500, currency: 'NGN', status: 'successful' } });

    it('checks verif-hash', () => {
      const flw = new FlutterwaveAdapter({ secretKey: KEY, webhookSecretHash: secret });
      expect(flw.verifyWebhook(secret, payload)).toBe(true);
      expect(flw.verifyWebhook('', payload, { 'Verif-Hash': secret })).toBe(true);
      expect(flw.verifyWebhook('wrong', payload)).toBe(false);
      expect(flw.verifyWebhook('', payload)).toBe(false);
    });

    it('accepts an HMAC flutterwave-signature', () => {
      const flw = new FlutterwaveAdapter({ secretKey: KEY, webhookSecretHash: secret });
      const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64');
      expect(flw.verifyWebhook('', payload, { 'flutterwave-signature': sig })).toBe(true);
      expect(flw.verifyWebhook('', payload + ' ', { 'flutterwave-signature': sig })).toBe(false);
    });

    it('maps charges and transfers', () => {
      const flw = new FlutterwaveAdapter({ secretKey: KEY });
      expect(flw.mapWebhook(JSON.parse(payload))).toMatchObject({
        type: 'events.payment.succeeded',
        provider: 'flutterwave',
        data: { reference: 'order-7', amount: 250000, currency: 'NGN' },
      });
      expect(flw.mapWebhook({ event: 'charge.completed', data: { status: 'failed', amount: 1 } }).type).toBe('events.payment.failed');
      expect(
        flw.mapWebhook({ event: 'transfer.completed', data: { id: 777, status: 'FAILED', reference: 'pay-1', amount: 100, currency: 'NGN', complete_message: 'Insufficient balance' } }),
      ).toMatchObject({ type: 'events.payout.failed', data: { payout_id: 777, reference: 'pay-1', amount: 10000, reason: 'Insufficient balance' } });
      expect(flw.mapWebhook({ event: 'subscription.cancelled', data: {} }).type).toBe('events.flutterwave.subscription.cancelled');
    });
  });

  it('maps transfer statuses', () => {
    expect(mapTransferStatus('NEW')).toBe('pending');
    expect(mapTransferStatus('PENDING')).toBe('processing');
    expect(mapTransferStatus('SUCCESSFUL')).toBe('completed');
    expect(mapTransferStatus('FAILED')).toBe('failed');
  });
});
