import { SokinAdapter, mapSokinStatus } from './sokin-adapter';
import { mockFetch } from '../testing/mock-fetch';
import { ConfigError, NotSupportedError } from '../common/errors';

const tokenRoute: [string, any] = ['POST /oauth/token', { body: { access_token: 'tok_1', expires_in: 3600, token_type: 'Bearer' } }];

describe('SokinAdapter', () => {
  it('needs explicit URLs for production', () => {
    expect(() => new SokinAdapter({ clientId: 'a', clientSecret: 'b', environment: 'production' })).toThrow(ConfigError);
  });

  it('gets a token once and creates a payment instruction in major units', async () => {
    const { fetch, calls } = mockFetch([
      tokenRoute,
      ['POST /instruction-requests/payment', { status: 202, body: { message: 'ok', data: { externalReference: 'IR-Payment-1' } } }],
    ]);
    const sokin = new SokinAdapter({ clientId: 'id', clientSecret: 'secret', audience: 'aud', fetch });

    const p1 = await sokin.createPayout({
      amount: 250075,
      currency: 'GBP',
      reference: 'pay-1',
      sourceAccountId: 'CCA-GBP-1',
      beneficiary: { id: 'BEN-1' },
      providerOptions: { purposeOfPayment: 'Commercial' },
    });
    await sokin.createPayout({
      amount: 100,
      currency: 'GBP',
      reference: 'pay-2',
      sourceAccountId: 'CCA-GBP-1',
      beneficiary: { id: 'BEN-1' },
      providerOptions: { purposeOfPayment: 'Commercial' },
    });

    expect(p1).toMatchObject({ id: 'IR-Payment-1', transactionId: 'pay-1', status: 'pending' });
    expect(calls.filter((c) => c.url.includes('/oauth/token'))).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ client_id: 'id', client_secret: 'secret', audience: 'aud', grant_type: 'client_credentials' });
    expect(calls[1].url).toBe('https://api.uat.sokin.com/instruction-requests/payment');
    expect(calls[1].headers.Authorization).toBe('Bearer tok_1');
    expect(calls[1].headers['x-api-version']).toBe('2025-12-01');
    expect(calls[1].body).toMatchObject({
      corporateCurrencyAccount: 'CCA-GBP-1',
      beneficiaryReference: 'BEN-1',
      purposeOfPayment: 'Commercial',
      amount: 2500.75,
      idempotencyKey: 'pay-1',
    });
  });

  it('says the payout was not sent when the token server fails', async () => {
    const { fetch, calls } = mockFetch([['POST /oauth/token', { status: 503, body: {} }]]);
    const sokin = new SokinAdapter({ clientId: 'id', clientSecret: 's', fetch });
    await expect(
      sokin.createPayout({ amount: 100, currency: 'GBP', reference: 'r', sourceAccountId: 'acc', beneficiary: { id: 'b' }, providerOptions: { purposeOfPayment: 'p' } }),
    ).rejects.toMatchObject({ name: 'NotSentError', step: 'authentication' });
    expect(calls.some((c) => c.url.includes('instruction-requests'))).toBe(false);
  });

  it('requires a purpose of payment', async () => {
    const sokin = new SokinAdapter({ clientId: 'id', clientSecret: 's', fetch: mockFetch([tokenRoute]).fetch });
    await expect(
      sokin.createPayout({ amount: 1, currency: 'GBP', reference: 'r', sourceAccountId: 'c', beneficiary: { id: 'b' } }),
    ).rejects.toThrow(/purposeOfPayment/);
    await expect(
      sokin.createPayout({ amount: 1, currency: 'GBP', sourceAccountId: 'c', beneficiary: { id: 'b' }, providerOptions: { purposeOfPayment: 'x' } }),
    ).rejects.toThrow(/reference/);
  });

  it('never exposes the client secret or access token when logged', async () => {
    const { fetch } = mockFetch([tokenRoute]);
    const sokin = new SokinAdapter({ clientId: 'id', clientSecret: 'TOPSECRET', webhookAuthKey: 'TOPSECRET2', fetch });
    await sokin.health();
    const dump = require('node:util').inspect(sokin, { depth: 10, showHidden: true }) + JSON.stringify(sokin);
    expect(dump).not.toContain('TOPSECRET');
    expect(dump).not.toContain('tok_1');
  });

  it('follows the instruction request to its instruction for status', async () => {
    const { fetch } = mockFetch([
      tokenRoute,
      ['GET /instruction-requests/IR-1', { body: { data: { created_instruction_reference: 'I-Payment-9' } } }],
      ['GET /instructions/I-Payment-9', { body: { data: { status: 'Processed' } } }],
    ]);
    const sokin = new SokinAdapter({ clientId: 'id', clientSecret: 's', fetch });
    await expect(sokin.getPayout('IR-1')).resolves.toMatchObject({ id: 'IR-1', transactionId: 'I-Payment-9', status: 'completed' });
  });

  it('reports health from the token endpoint', async () => {
    const ok = new SokinAdapter({ clientId: 'id', clientSecret: 's', fetch: mockFetch([tokenRoute]).fetch });
    const bad = new SokinAdapter({ clientId: 'id', clientSecret: 's', fetch: mockFetch([['POST /oauth/token', { status: 401 }]]).fetch });
    expect((await ok.health()).status).toBe('up');
    expect((await bad.health()).status).toBe('down');
  });

  it('does not create virtual accounts', async () => {
    await expect(new SokinAdapter({ clientId: 'a', clientSecret: 'b' }).createVA()).rejects.toBeInstanceOf(NotSupportedError);
  });

  it('checks the webhook auth key and maps events', () => {
    const sokin = new SokinAdapter({ clientId: 'a', clientSecret: 'b', webhookAuthKey: 'shh' });
    expect(sokin.verifyWebhook('shh', '{}')).toBe(true);
    expect(sokin.verifyWebhook('', '{}', { 'X-API-KEY': 'shh' })).toBe(true);
    expect(sokin.verifyWebhook('nope', '{}')).toBe(false);

    expect(sokin.mapWebhook({ notificationType: 'instruction.instructions.processed', instruction_reference: 'I-1' })).toMatchObject({
      type: 'events.payout.completed',
      data: { payout_id: 'I-1' },
    });
    expect(sokin.mapWebhook({ notificationType: 'instruction.instructions.rejected', instruction_reference: 'I-2' }).type).toBe('events.payout.failed');
    expect(sokin.mapWebhook({ notificationType: 'corporate.activated' }).type).toBe('events.sokin.corporate.activated');
  });

  it('maps statuses', () => {
    expect(mapSokinStatus('Processed')).toBe('completed');
    expect(mapSokinStatus('Rejected')).toBe('failed');
    expect(mapSokinStatus('Created')).toBe('pending');
  });
});
