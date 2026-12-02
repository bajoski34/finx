import { harness, beneficiary, refuse, QUOTE_SECRET } from './testing/harness';
import { verifyQuote } from '@finxjs/pricing';

type H = Awaited<ReturnType<typeof harness>>;
let h: H;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

async function fundedAccount(id = 'wallet-1', amount = 1_000_000, key: 'acme' | 'globex' = 'acme') {
  expect((await h.call('POST', '/v1/accounts', { key, body: { id, currency: 'ngn' } })).status).toBe(201);
  expect((await h.call('POST', `/v1/accounts/${id}/fundings`, { key, body: { amount, reference: `fund-${id}` } })).status).toBe(201);
}
const payout = (over: Record<string, unknown> = {}) => ({ reference: 'po-1', account_id: 'wallet-1', amount: 400_000, currency: 'NGN', beneficiary, ...over });

describe('access', () => {
  it('serves health and the OpenAPI document without a key', async () => {
    expect((await h.call('GET', '/health', { key: null })).body).toEqual({ status: 'ok' });
    const spec = (await h.call('GET', '/openapi.json', { key: null })).body;
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/v1/payouts', '/v1/payouts/{reference}', '/webhooks/{provider}']));
  });

  it('checks the key before anything else, then the scope', async () => {
    expect(await h.call('POST', '/v1/payouts', { key: null, body: { junk: true } })).toMatchObject({ status: 401, body: { error: { code: 'unauthorized' } } });
    expect((await h.call('GET', '/v1/accounts/x', { key: null, headers: { authorization: 'Bearer fx_0123456789abcdef_wrongwrongwrongwrongwrong' } })).status).toBe(401);
    expect((await h.call('GET', '/v1/accounts/x', { key: null, headers: { authorization: 'Basic abc' } })).status).toBe(401);
    expect(await h.call('POST', '/v1/payouts', { key: 'acmeRead', body: payout() })).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } });
    expect(await h.call('POST', '/v1/accounts/wallet-1/fundings', { key: 'acmeNoFund', body: { amount: 1, reference: 'x' } })).toMatchObject({ status: 403 });
  });

  it('rejects malformed requests with one error shape', async () => {
    await fundedAccount();
    for (const body of [payout({ amount: 0 }), payout({ amount: 1.5 }), payout({ currency: 'NAIRA' }), payout({ reference: 'has space' }), payout({ extra: 1 }), payout({ beneficiary: { bank: { accountNumber: '1' } } })]) {
      expect(await h.call('POST', '/v1/payouts', { body })).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    }
    expect((await h.call('POST', '/v1/payouts', { body: payout(), idem: null })).status).toBe(400);
    expect((await h.call('POST', '/v1/payouts', { body: '{"broken' })).status).toBe(400);
    expect((await h.call('POST', '/v1/payouts', { body: { ...payout(), narration: 'x'.repeat(200_000) } })).body.error.code).toBe('body_too_large');
    expect(await h.call('GET', '/v1/nope')).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
  });
});

describe('accounts', () => {
  it('opens, funds and reports balances, idempotently', async () => {
    await fundedAccount();
    expect((await h.call('POST', '/v1/accounts/wallet-1/fundings', { body: { amount: 1_000_000, reference: 'fund-wallet-1' } })).body.posted).toBe(1_000_000);
    expect(await h.call('POST', '/v1/accounts/wallet-1/fundings', { body: { amount: 5, reference: 'fund-wallet-1' } })).toMatchObject({ status: 409, body: { error: { code: 'reference_reused' } } });
    expect(await h.call('POST', '/v1/accounts', { body: { id: 'wallet-1', currency: 'GHS' } })).toMatchObject({ status: 409, body: { error: { code: 'account_exists' } } });
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toEqual({ id: 'wallet-1', currency: 'NGN', posted: 1_000_000, available: 1_000_000, pending_out: 0 });
  });

  it('keeps organisations apart', async () => {
    await fundedAccount();
    expect((await h.call('GET', '/v1/accounts/wallet-1', { key: 'globex' })).status).toBe(404);
    expect((await h.call('POST', '/v1/payouts', { key: 'globex', body: payout() })).body.error.code).toBe('account_not_found');
    await fundedAccount('wallet-1', 50_000, 'globex');
    expect((await h.call('GET', '/v1/accounts/wallet-1', { key: 'globex' })).body.posted).toBe(50_000);
    expect((await h.call('POST', '/v1/payouts', { key: 'globex', body: payout({ amount: 10_000 }) })).status).toBe(201);
    expect((await h.call('GET', '/v1/payouts/po-1')).status).toBe(404); // acme can't see globex's po-1
    expect((await h.call('GET', '/v1/payouts/po-1', { key: 'globex' })).body.amount).toBe(10_000);
  });
});

describe('payouts', () => {
  it('holds the money, fails over past a refusal, and reports where it went', async () => {
    await fundedAccount();
    h.cheap.respond(refuse(429));
    const res = await h.call('POST', '/v1/payouts', { body: payout() });
    expect(res).toMatchObject({ status: 201, body: { reference: 'po-1', status: 'submitted', provider: 'flutterwave', amount: 400_000, fee: 0 } });
    expect(h.flwCalls[0]).toMatchObject({ reference: 'acme_po-1', amount: 4000, account_bank: '044', account_number: '0690000040' });
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toMatchObject({ posted: 1_000_000, available: 600_000, pending_out: 400_000 });
    const got = (await h.call('GET', '/v1/payouts/po-1')).body;
    expect(got.attempts.map((a: any) => `${a.provider}:${a.outcome}`)).toEqual(['cheap:rejected', 'flutterwave:submitted']);
    expect(JSON.stringify(got)).not.toContain('internal provider detail');
  });

  it('replays the same response for the same idempotency key, and refuses a changed body', async () => {
    await fundedAccount();
    const a = await h.call('POST', '/v1/payouts', { body: payout(), idem: 'same-key-123' });
    const b = await h.call('POST', '/v1/payouts', { body: payout(), idem: 'same-key-123' });
    expect(b.body).toEqual(a.body);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(await h.call('POST', '/v1/payouts', { body: payout({ amount: 1 }), idem: 'same-key-123' })).toMatchObject({ status: 422, body: { error: { code: 'idempotency_key_reused' } } });
  });

  it('never pays a reference twice, even with a new idempotency key', async () => {
    await fundedAccount();
    await h.call('POST', '/v1/payouts', { body: payout() });
    const again = await h.call('POST', '/v1/payouts', { body: payout() });
    expect(again.body).toMatchObject({ status: 'submitted', provider: 'cheap' });
    expect(h.cheap.calls).toHaveLength(1);
    expect(await h.call('POST', '/v1/payouts', { body: payout({ amount: 5 }) })).toMatchObject({ status: 409, body: { error: { code: 'reference_reused' } } });
  });

  it('declines without funds, and the same reference goes through after funding', async () => {
    await fundedAccount('wallet-1', 100);
    expect(await h.call('POST', '/v1/payouts', { body: payout() })).toMatchObject({ status: 422, body: { error: { code: 'insufficient_funds' } } });
    expect((await h.call('GET', '/v1/payouts/po-1')).body).toMatchObject({ status: 'declined', reason: 'insufficient_funds' });
    await h.call('POST', '/v1/accounts/wallet-1/fundings', { body: { amount: 500_000, reference: 'top-up' } });
    expect((await h.call('POST', '/v1/payouts', { body: payout() })).body).toMatchObject({ status: 'submitted' });
  });

  it('puts the money back when no provider takes the payout', async () => {
    await fundedAccount();
    [h.cheap, h.backup].forEach((p) => p.respond(refuse(400)));
    const res = await h.call('POST', '/v1/payouts', { body: payout({ currency: 'GHS', account_id: 'ghs' }) });
    expect(res.body.error.code).toBe('account_not_found');
    const out = await h.call('POST', '/v1/payouts', { body: payout({ reference: 'po-2' }), headers: {} });
    expect(out.body.status).toBe('submitted'); // flutterwave takes it
    const none = await h.call('POST', '/v1/payouts', { body: payout({ reference: 'po-3', beneficiary: { ...beneficiary, bank: {} } }) });
    expect(none.body).toMatchObject({ status: 'not_sent', reason: 'all_providers_refused' });
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toMatchObject({ available: 600_000 });
  });

  it('settles from webhooks, rerouting a failure to the next provider', async () => {
    await fundedAccount();
    h.cheap.respond(refuse(429));
    await h.call('POST', '/v1/payouts', { body: payout() });
    const webhook = (status: string) =>
      fetch(`${h.base}/webhooks/flutterwave`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'verif-hash': 'whsec' },
        body: JSON.stringify({ event: 'transfer.completed', data: { id: 901, status, reference: 'acme_po-1', amount: 4000, currency: 'NGN' } }),
      });
    expect((await webhook('FAILED')).status).toBe(200);
    expect((await fetch(`${h.base}/webhooks/flutterwave`, { method: 'POST', headers: { 'content-type': 'application/json', 'verif-hash': 'nope' }, body: '{}' })).status).toBe(401);
    await h.inbox.process();
    expect((await h.call('GET', '/v1/payouts/po-1')).body).toMatchObject({ status: 'submitted', provider: 'backup' });
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body.available).toBe(600_000);

    await h.service.handlePayoutEvent({ type: 'events.payout.completed', provider: 'backup', data: { reference: 'acme_po-1', currency: 'NGN' } });
    const done = (await h.call('GET', '/v1/payouts/po-1')).body;
    expect(done).toMatchObject({ status: 'completed', provider: 'backup' });
    expect(done.attempts.map((a: any) => a.outcome)).toEqual(['rejected', 'failed', 'completed']);
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toEqual({ id: 'wallet-1', currency: 'NGN', posted: 600_000, available: 600_000, pending_out: 0 });
  });

  it('holds a payout for review when a provider reports success after failing it', async () => {
    await fundedAccount();
    h.cheap.respond(refuse(429));
    await h.call('POST', '/v1/payouts', { body: payout() });
    const webhook = (status: string) =>
      fetch(`${h.base}/webhooks/flutterwave`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'verif-hash': 'whsec' },
        body: JSON.stringify({ event: 'transfer.completed', data: { id: 901, status, reference: 'acme_po-1', amount: 4000, currency: 'NGN' } }),
      });
    await webhook('FAILED');
    await h.inbox.process(); // rerouted to backup
    await webhook('SUCCESSFUL'); // Flutterwave changes its mind
    await h.inbox.process();
    expect((await h.call('GET', '/v1/payouts/po-1')).body).toMatchObject({ status: 'conflict', reason: 'provider_reported_success_after_failure' });
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toMatchObject({ posted: 1_000_000, available: 600_000 }); // nothing booked twice

    // The backup's own completion is booked once, and the payout stays under review.
    await h.service.handlePayoutEvent({ type: 'events.payout.completed', provider: 'backup', data: { reference: 'acme_po-1', currency: 'NGN' } });
    expect((await h.call('GET', '/v1/payouts/po-1')).body.status).toBe('conflict');
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toMatchObject({ posted: 600_000, available: 600_000 });
    expect((await h.call('POST', '/v1/payouts', { body: payout() })).body.status).toBe('conflict');
    expect(h.backup.calls).toHaveLength(1);
  });

  it('books a return found by the settled monitor', async () => {
    await fundedAccount();
    await h.call('POST', '/v1/payouts', { body: payout() }); // cheap takes it
    await h.service.handlePayoutEvent({ type: 'events.payout.completed', provider: 'cheap', data: { reference: 'acme_po-1', currency: 'NGN' } });
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toMatchObject({ posted: 600_000 });
    (h.cheap.adapter as any).getPayout = async (id: string) => ({ id, transactionId: 't', status: 'reversed' });
    expect(await h.service.monitorSettled()).toEqual({ checked: 1, reversed: 1, needsAttention: 0 });
    expect((await h.call('GET', '/v1/payouts/po-1')).body.status).toBe('reversed');
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body).toMatchObject({ posted: 1_000_000, available: 1_000_000 });
    expect(await h.service.monitorSettled()).toEqual({ checked: 0, reversed: 0, needsAttention: 0 });
  });

  it('lists providers without exposing configuration', async () => {
    expect((await h.call('GET', '/v1/providers')).body).toEqual({
      data: [
        { provider: 'cheap', currencies: ['NGN'] },
        { provider: 'flutterwave', currencies: ['NGN', 'GHS'] },
        { provider: 'backup', currencies: ['NGN'] },
      ],
    });
  });
});

describe('quotes', () => {
  it('charges exactly the quoted fee and refuses altered or foreign quotes', async () => {
    await fundedAccount();
    const q = (await h.call('POST', '/v1/quotes', { body: { amount: 400_000, currency: 'NGN' } })).body;
    expect(q).toMatchObject({ amount: 400_000, fee: 9_000, debit_amount: 409_000, net_amount: 400_000 });
    expect(verifyQuote(q.token, QUOTE_SECRET).merchantId).toBe('acme');

    const tampered = q.token.slice(0, -4) + 'AAAA';
    expect((await h.call('POST', '/v1/payouts', { body: payout({ quote: tampered }) })).body.error.code).toBe('quote_invalid');
    expect((await h.call('POST', '/v1/payouts', { body: payout({ reference: 'po-x', quote: q.token, amount: 1 }) })).body.error.code).toBe('quote_mismatch');
    await fundedAccount('wallet-1', 1_000_000, 'globex');
    expect((await h.call('POST', '/v1/payouts', { key: 'globex', body: payout({ quote: q.token }) })).body.error.code).toBe('quote_mismatch');

    const paid = await h.call('POST', '/v1/payouts', { body: payout({ reference: 'po-q', quote: q.token }) });
    expect(paid.body).toMatchObject({ status: 'submitted', fee: 9_000, quote_id: q.id });
    expect((await h.call('GET', '/v1/accounts/wallet-1')).body.available).toBe(1_000_000 - 409_000);
  });
});
