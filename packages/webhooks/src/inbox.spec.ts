import * as crypto from 'node:crypto';
import { FlutterwaveAdapter, NuvionAdapter, SandboxAdapter } from '@finxjs/adapters';
import { WebhookInbox } from './inbox';
import { MemoryInboxStore } from './stores/memory';

const SECRET = 'flw-secret-hash';
const NV_SECRET = 'nv_wsk_test';
const flw = new FlutterwaveAdapter({ secretKey: 'FLWSECK_TEST-x', webhookSecretHash: SECRET });
const nuvion = new NuvionAdapter({ apiKey: 'nv_sk', webhookSecret: NV_SECRET });

const transfer = (status: string, id = 9, reference = 'po-1') =>
  JSON.stringify({ event: 'transfer.completed', data: { id, status, reference, amount: 5000, currency: 'NGN' } });

function setup(extra: Partial<ConstructorParameters<typeof WebhookInbox>[0]> = {}) {
  let clock = new Date('2026-12-01T12:00:00Z').getTime();
  const store = new MemoryInboxStore();
  const inbox = new WebhookInbox({ adapters: { flutterwave: flw, nuvion }, store, now: () => new Date(clock), backoff: () => 10_000, ...extra });
  return { inbox, store, tick: (ms: number) => (clock += ms) };
}

describe('WebhookInbox.receive', () => {
  it('accepts a correctly signed delivery once and drops the provider\'s retries', async () => {
    const { inbox } = setup();
    const r1 = await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: { 'verif-hash': SECRET } });
    const r2 = await inbox.receive({ provider: 'flutterwave', rawBody: Buffer.from(transfer('SUCCESSFUL')), headers: { 'Verif-Hash': SECRET } });
    expect(r1).toEqual({ status: 'accepted', eventId: 'flutterwave:9:events.payout.completed', type: 'events.payout.completed' });
    expect(r2.status).toBe('duplicate');
  });

  it('treats a status change for the same transfer as a new event', async () => {
    const { inbox } = setup();
    await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: { 'verif-hash': SECRET } });
    const failed = await inbox.receive({ provider: 'flutterwave', rawBody: transfer('FAILED'), headers: { 'verif-hash': SECRET } });
    expect(failed).toMatchObject({ status: 'accepted', type: 'events.payout.failed' });
  });

  it('verifies HMAC-signed providers using all headers', async () => {
    const { inbox } = setup();
    const body = JSON.stringify({ event: 'outflows.completed', id: 'evt_1', data: { id: 'tr_1', unique_reference: 'po-2' } });
    const ts = new Date().toISOString();
    const sig = crypto.createHmac('sha256', NV_SECRET).update(`${ts}.${body}`).digest('hex');
    expect(await inbox.receive({ provider: 'nuvion', rawBody: body, headers: { 'x-nuvion-event-signature': sig, 'x-nuvion-event-timestamp': ts } })).toMatchObject({
      status: 'accepted',
      eventId: 'nuvion:evt_1:events.payout.completed',
    });
    expect((await inbox.receive({ provider: 'nuvion', rawBody: body.replace('po-2', 'po-3'), headers: { 'x-nuvion-event-signature': sig, 'x-nuvion-event-timestamp': ts } })).status).toBe('rejected');
  });

  it('rejects bad signatures, unknown providers, junk and oversize bodies without storing anything', async () => {
    const { inbox, store } = setup({ maxBodyBytes: 200 });
    expect((await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: { 'verif-hash': 'wrong' } })).status).toBe('rejected');
    expect((await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: {} })).status).toBe('rejected');
    expect((await inbox.receive({ provider: 'paypal', rawBody: '{}', headers: {} })).status).toBe('unknown_provider');
    expect((await inbox.receive({ provider: '__proto__', rawBody: '{}', headers: {} })).status).toBe('unknown_provider');
    expect((await inbox.receive({ provider: 'toString', rawBody: '{}', headers: {} })).status).toBe('unknown_provider');
    expect((await inbox.receive({ provider: 'flutterwave', rawBody: 'not json', headers: { 'verif-hash': SECRET } })).status).toBe('invalid_payload');
    expect((await inbox.receive({ provider: 'flutterwave', rawBody: 'x'.repeat(201), headers: { 'verif-hash': SECRET } })).status).toBe('too_large');
    expect(await store.list({})).toEqual([]);
  });

  it('keys events without a provider id by a hash of the body', async () => {
    const { inbox } = setup({ adapters: { sandbox: new SandboxAdapter() } });
    const r = await inbox.receive({ provider: 'sandbox', rawBody: '{"type":"ping"}', headers: {} });
    expect(r.eventId).toMatch(/^sandbox:sha256:[0-9a-f]{64}$/);
    expect((await inbox.receive({ provider: 'sandbox', rawBody: '{"type":"ping"}', headers: {} })).status).toBe('duplicate');
  });

  it('is loud when an adapter has no webhook secret configured', async () => {
    const { inbox } = setup({ adapters: { flutterwave: new FlutterwaveAdapter({ secretKey: 'FLWSECK_TEST-x' }) } });
    await expect(inbox.receive({ provider: 'flutterwave', rawBody: '{}', headers: {} })).rejects.toThrow(/webhookSecretHash/);
  });
});

describe('WebhookInbox.process', () => {
  it('runs type and catch-all handlers, then marks the event done', async () => {
    const { inbox } = setup();
    const seen: string[] = [];
    inbox.on('events.payout.completed', (e) => void seen.push(`payout:${e.data.reference}`)).on('*', (e) => void seen.push(`any:${e.type}`));
    const { eventId } = await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: { 'verif-hash': SECRET } });
    expect(await inbox.process()).toEqual({ done: 1, retried: 0, dead: 0 });
    expect(seen).toEqual(['payout:po-1', 'any:events.payout.completed']);
    expect((await inbox.get(eventId!))?.status).toBe('done');
    expect(await inbox.process()).toEqual({ done: 0, retried: 0, dead: 0 });
  });

  it('retries a failing handler with backoff, dead-letters it, and replays it after a fix', async () => {
    const errors: unknown[] = [];
    const { inbox, tick } = setup({ maxAttempts: 3, onError: (e) => errors.push(e) });
    let broken = true;
    inbox.on('events.payout.completed', () => {
      if (broken) throw new Error('database down');
    });
    const { eventId } = await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: { 'verif-hash': SECRET } });

    expect(await inbox.process()).toMatchObject({ retried: 1 });
    expect(await inbox.process()).toMatchObject({ retried: 0, done: 0 }); // waiting for backoff
    tick(10_000);
    expect(await inbox.process()).toMatchObject({ retried: 1 });
    tick(10_000);
    expect(await inbox.process()).toMatchObject({ dead: 1 });
    expect(await inbox.deadLetters()).toEqual([expect.objectContaining({ id: eventId, attempts: 3, lastError: 'Error: database down' })]);
    expect(errors).toHaveLength(3);

    broken = false;
    expect(await inbox.replay(eventId!)).toBe(true);
    expect(await inbox.process()).toMatchObject({ done: 1 });
  });

  it('processes on receive when asked', async () => {
    const { inbox } = setup({ processOnReceive: true });
    const handled = new Promise<string>((resolve) => inbox.on('*', (e) => resolve(e.type)));
    await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: { 'verif-hash': SECRET } });
    await expect(handled).resolves.toBe('events.payout.completed');
  });

  it('runs on a timer until stopped', async () => {
    const { inbox } = setup();
    let count = 0;
    inbox.on('*', () => void count++);
    await inbox.receive({ provider: 'flutterwave', rawBody: transfer('SUCCESSFUL'), headers: { 'verif-hash': SECRET } });
    const stop = inbox.start({ intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 30));
    await stop();
    expect(count).toBe(1);
  });
});
