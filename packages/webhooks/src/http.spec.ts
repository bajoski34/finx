import fastify from 'fastify';
import { FlutterwaveAdapter } from '@finxjs/adapters';
import { WebhookInbox } from './inbox';
import { MemoryInboxStore } from './stores/memory';
import { expressWebhookHandler, fastifyWebhooks, handleFetchWebhook, handleWebhook } from './http';

const SECRET = 'flw-secret-hash';
const body = JSON.stringify({ event: 'charge.completed', data: { id: 77, tx_ref: 'order-1', status: 'successful', amount: 2500, currency: 'NGN' } });
const makeInbox = () => new WebhookInbox({ adapters: { flutterwave: new FlutterwaveAdapter({ secretKey: 'FLWSECK_TEST-x', webhookSecretHash: SECRET }) }, store: new MemoryInboxStore() });

describe('HTTP handlers', () => {
  it('maps outcomes to status codes and never echoes the payload', async () => {
    const inbox = makeInbox();
    expect(await handleWebhook(inbox, 'flutterwave', { rawBody: body, headers: { 'verif-hash': SECRET } })).toEqual({ statusCode: 200, body: { status: 'accepted' } });
    expect(await handleWebhook(inbox, 'flutterwave', { rawBody: body, headers: { 'verif-hash': SECRET } })).toEqual({ statusCode: 200, body: { status: 'duplicate' } });
    expect((await handleWebhook(inbox, 'flutterwave', { rawBody: body, headers: { 'verif-hash': 'no' } })).statusCode).toBe(401);
    expect((await handleWebhook(inbox, 'nope', { rawBody: body, headers: {} })).statusCode).toBe(404);
  });

  it('works with fetch-style requests', async () => {
    const res = await handleFetchWebhook(makeInbox(), 'flutterwave', new Request('https://x/webhooks/flutterwave', { method: 'POST', body, headers: { 'verif-hash': SECRET } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'accepted' });
  });

  it('works as a Fastify plugin and leaves the rest of the app parsing JSON', async () => {
    const app = fastify();
    await app.register(fastifyWebhooks(makeInbox()), { prefix: '/webhooks' });
    // Proves the rest of the app still parses JSON, without reflecting the input back.
    app.post('/api/json', async (req) => ({ parsed: typeof req.body === 'object' && (req.body as { a?: number }).a === 1 }));
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const post = (path: string, payload: string, headers: Record<string, string> = {}) =>
      fetch(base + path, { method: 'POST', body: payload, headers: { 'content-type': 'application/json', ...headers } });
    try {
      const ok = await post('/webhooks/flutterwave', body, { 'verif-hash': SECRET });
      expect([ok.status, await ok.json()]).toEqual([200, { status: 'accepted' }]);
      const again = await post('/webhooks/flutterwave', body, { 'verif-hash': SECRET });
      expect(await again.json()).toEqual({ status: 'duplicate' });
      expect((await post('/webhooks/flutterwave', body, { 'verif-hash': 'x' })).status).toBe(401);
      expect((await post('/webhooks/flutterwave', 'x'.repeat(2 * 1024 * 1024), { 'verif-hash': SECRET })).status).toBe(413);
      expect(await (await post('/api/json', '{"a":1}')).json()).toEqual({ parsed: true });
    } finally {
      await app.close();
    }
  });

  it('works with Express and refuses an already-parsed body', async () => {
    const inbox = makeInbox();
    const handler = expressWebhookHandler(inbox);
    const res = () => {
      const r: any = { code: 0, json: (b: unknown) => ((r.body = b), r) };
      r.status = (c: number) => ((r.code = c), r);
      return r;
    };
    const r1 = res();
    await handler({ params: { provider: 'flutterwave' }, body: Buffer.from(body), headers: { 'verif-hash': SECRET } }, r1);
    expect([r1.code, r1.body]).toEqual([200, { status: 'accepted' }]);
    const r2 = res();
    await handler({ params: { provider: 'flutterwave' }, body: JSON.parse(body), headers: { 'verif-hash': SECRET } }, r2);
    expect(r2.code).toBe(500);
    expect(r2.body.hint).toMatch(/express.raw/);
  });
});
