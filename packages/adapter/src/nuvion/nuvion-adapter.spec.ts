import * as crypto from 'node:crypto';
import { NuvionAdapter, mapNuvionStatus } from './nuvion-adapter';
import { mockFetch } from '../testing/mock-fetch';
import { NotSentError } from '../common/errors';
import { FetchLike } from '../common/http';
import { NotSupportedError } from '../common/errors';

describe('NuvionAdapter', () => {
  it('runs the counterparty -> payment details -> transfer flow', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /counterparties', { body: { data: { counterparty: { id: 'cp_1' } } } }],
      ['POST /payment-details', { body: { data: { payment_detail: { id: 'pd_1' } } } }],
      ['POST /transfers', { body: { data: { transfer: { id: 'tr_1', status: 'pending', unique_reference: 'inv-42' } } } }],
    ]);
    const nuvion = new NuvionAdapter({ apiKey: 'nv_sk', entityId: 'ent_1', accountId: 'acc_1', fetch });

    const payout = await nuvion.createPayout({
      amount: 10000,
      currency: 'gbp',
      reference: 'inv-42',
      narration: 'Invoice 42',
      beneficiary: { name: 'Ada Lovelace', email: 'ada@example.com', country: 'GB', bank: { sortCode: '040004', accountNumber: '12345678' } },
    });

    expect(payout).toEqual(expect.objectContaining({ id: 'tr_1', transactionId: 'inv-42', status: 'pending' }));
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.nuvion.dev/counterparties',
      'https://api.nuvion.dev/payment-details',
      'https://api.nuvion.dev/transfers',
    ]);
    expect(calls[0].headers.Authorization).toBe('Bearer nv_sk');
    expect(calls[0].body).toMatchObject({ type: 'individual', entity_id: 'ent_1', profile: { first_name: 'Ada', last_name: 'Lovelace' } });
    expect(calls[1].body).toMatchObject({
      payment_method: 'bank-transfer',
      currency: 'GBP',
      account_holder_name: 'Ada Lovelace',
      counterparty_id: 'cp_1',
      sort_code: '040004',
      account_number: '12345678',
    });
    expect(calls[2].body).toMatchObject({
      account_id: 'acc_1',
      payment_detail_id: 'pd_1',
      counterparty_id: 'cp_1',
      amount: 10000,
      currency: 'GBP',
      narration: 'Invoice 42',
      payment_type: 'bank-transfer',
      unique_reference: 'inv-42',
    });
  });

  it('says the payout was not sent when a step before the transfer fails, even by timing out', async () => {
    const payout = { amount: 100, currency: 'gbp', reference: 'r1', beneficiary: { name: 'A', bank: { sortCode: '040004', accountNumber: '12345678' } } };
    const timeout: FetchLike = async (url) => {
      if (url.includes('/counterparties')) throw new Error('socket hang up');
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const a = new NuvionAdapter({ apiKey: 'k', entityId: 'e', accountId: 'acc', fetch: timeout });
    await expect(a.createPayout(payout)).rejects.toMatchObject({ name: 'NotSentError', step: 'creating the counterparty' });

    const { fetch, calls } = mockFetch([
      ['POST /counterparties', { body: { data: { counterparty: { id: 'cp_1' } } } }],
      ['POST /payment-details', { status: 503, body: {} }],
    ]);
    const b = new NuvionAdapter({ apiKey: 'k', entityId: 'e', accountId: 'acc', fetch });
    await expect(b.createPayout(payout)).rejects.toBeInstanceOf(NotSentError);
    expect(calls.some((c) => c.url.includes('/transfers'))).toBe(false);
  });

  it('leaves a failure of the transfer itself as a provider error: that one may have moved money', async () => {
    const { fetch } = mockFetch([
      ['POST /counterparties', { body: { data: { counterparty: { id: 'cp_1' } } } }],
      ['POST /payment-details', { body: { data: { payment_detail: { id: 'pd_1' } } } }],
      ['POST /transfers', { status: 502, body: {} }],
    ]);
    const n = new NuvionAdapter({ apiKey: 'k', entityId: 'e', accountId: 'acc', fetch });
    await expect(n.createPayout({ amount: 100, currency: 'gbp', reference: 'r2', beneficiary: { name: 'A', bank: { sortCode: '040004', accountNumber: '12345678' } } })).rejects.toMatchObject({
      name: 'ProviderError',
      status: 502,
    });
  });

  it('reuses saved counterparties and payment details', async () => {
    const { fetch, calls } = mockFetch([['POST /transfers', { body: { data: { id: 'tr_2', status: 'successful' } } }]]);
    const nuvion = new NuvionAdapter({ apiKey: 'k', fetch });
    const payout = await nuvion.createPayout({
      amount: 500,
      currency: 'USD',
      reference: 'r-500',
      sourceAccountId: 'acc_2',
      beneficiary: { id: 'cp_9' },
      providerOptions: { paymentDetailId: 'pd_9' },
    });
    expect(calls).toHaveLength(1);
    expect(payout.status).toBe('completed');
  });

  it('needs a source account', async () => {
    const nuvion = new NuvionAdapter({ apiKey: 'k', fetch: mockFetch([]).fetch });
    await expect(nuvion.createPayout({ amount: 1, currency: 'GBP', reference: 'r' })).rejects.toThrow(/sourceAccountId/);
  });

  it('needs a reference', async () => {
    const nuvion = new NuvionAdapter({ apiKey: 'k', accountId: 'a', fetch: mockFetch([]).fetch });
    await expect(nuvion.createPayout({ amount: 1, currency: 'GBP', beneficiary: { id: 'cp' } })).rejects.toThrow(/reference/);
  });

  it('does not let providerOptions replace the checked bank details', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /payment-details', { body: { data: { id: 'pd' } } }],
      ['POST /transfers', { body: { data: { id: 't', status: 'pending' } } }],
    ]);
    const nuvion = new NuvionAdapter({ apiKey: 'k', accountId: 'a', fetch });
    await nuvion.createPayout({
      amount: 100,
      currency: 'GBP',
      reference: 'r',
      beneficiary: { id: 'cp', name: 'Ada', bank: { sortCode: '040004', accountNumber: '12345678' } },
      providerOptions: { paymentDetails: { account_number: '99999999', intermediary_bank: 'X' } },
    });
    expect(calls[0].body).toMatchObject({ account_number: '12345678', intermediary_bank: 'X' });
  });

  it('never exposes the api key or webhook secret when logged', () => {
    const nuvion = new NuvionAdapter({ apiKey: 'nv_sk_TOPSECRET', webhookSecret: 'nv_wsk_TOPSECRET' });
    expect(require('node:util').inspect(nuvion, { depth: 10, showHidden: true })).not.toContain('TOPSECRET');
    expect(JSON.stringify(nuvion)).not.toContain('TOPSECRET');
  });

  it('issues account details as a virtual account', async () => {
    const { fetch, calls } = mockFetch([
      ['POST /account-details', { body: { data: { account_details: { id: 'ad_1', status: 'pending', currency: 'GBP', issuer: { name: 'ClearBank' } } } } }],
    ]);
    const nuvion = new NuvionAdapter({ apiKey: 'k', accountId: 'acc_1', fetch });
    const va = await nuvion.createVA({ name: 'Ops' });
    expect(calls[0].body).toEqual({ account_id: 'acc_1' });
    expect(va).toMatchObject({ id: 'ad_1', status: 'inactive', currency: 'GBP', bankName: 'ClearBank' });
  });

  it('points collections at account details', async () => {
    const nuvion = new NuvionAdapter({ apiKey: 'k' });
    await expect(nuvion.createPaymentIntent()).rejects.toBeInstanceOf(NotSupportedError);
  });

  describe('webhooks', () => {
    const secret = 'nv_wsk_test';
    const payload = JSON.stringify({ event: 'outflows.completed', data: { id: 'tr_1', amount: 100, currency: 'GBP', unique_reference: 'r1' } });
    const timestamp = new Date().toISOString();
    const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
    const headers = { 'X-Nuvion-Event-Timestamp': timestamp, 'x-nuvion-event-signature': signature };

    it('verifies the HMAC over timestamp.body', () => {
      const nuvion = new NuvionAdapter({ apiKey: 'k', webhookSecret: secret });
      expect(nuvion.verifyWebhook(signature, payload, headers)).toBe(true);
      expect(nuvion.verifyWebhook('', payload, headers)).toBe(true);
      expect(nuvion.verifyWebhook(signature, payload.replace('100', '999'), headers)).toBe(false);
      expect(nuvion.verifyWebhook(signature, payload, { 'x-nuvion-event-timestamp': new Date(Date.parse(timestamp) + 1).toISOString() })).toBe(false);
    });

    it('rejects a correctly signed but stale webhook (replay)', () => {
      const nuvion = new NuvionAdapter({ apiKey: 'k', webhookSecret: secret });
      const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const sig = crypto.createHmac('sha256', secret).update(`${old}.${payload}`).digest('hex');
      expect(nuvion.verifyWebhook(sig, payload, { 'x-nuvion-event-timestamp': old })).toBe(false);
      expect(nuvion.verifyWebhook(sig, payload, { 'x-nuvion-event-timestamp': 'not-a-date' })).toBe(false);
    });

    it('maps inflows and outflows', () => {
      const nuvion = new NuvionAdapter({ apiKey: 'k' });
      expect(nuvion.mapWebhook(JSON.parse(payload))).toMatchObject({ type: 'events.payout.completed', data: { payout_id: 'tr_1', reference: 'r1' } });
      expect(nuvion.mapWebhook({ event: 'inflows.completed', data: { amount: 5000, currency: 'GBP', account_details_id: 'ad_1' } })).toMatchObject({
        type: 'events.virtual_account.credit',
        data: { virtual_account_id: 'ad_1', amount: 5000 },
      });
      expect(nuvion.mapWebhook({ event: 'cards.frozen', data: {} }).type).toBe('events.nuvion.cards.frozen');
    });
  });

  it('maps statuses', () => {
    expect(mapNuvionStatus('successful')).toBe('completed');
    expect(mapNuvionStatus('reversed')).toBe('reversed');
    expect(mapNuvionStatus(undefined)).toBe('pending');
  });
});
