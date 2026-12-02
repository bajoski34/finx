/* Builds a gateway on a real socket with fake providers, for tests. */
import { FastifyInstance } from 'fastify';
import { PayoutRequest, RailAdapter } from '@finxjs/core-domain';
import { FlutterwaveAdapter, ProviderError } from '@finxjs/adapters';
import { IdempotencyService } from '@finxjs/idempotency';
import { Ledger, MemoryLedgerStore, PayoutLedger } from '@finxjs/ledger';
import { PayoutRouter } from '@finxjs/orchestration';
import { Pricing } from '@finxjs/pricing';
import { MemoryInboxStore, WebhookInbox } from '@finxjs/webhooks';
import { createGateway } from '../app';
import { ApiKeyAuthenticator, createApiKey } from '../auth';
import { GatewayService } from '../service';
import { MemoryPayoutRecordStore } from '../stores/payouts';

export const QUOTE_SECRET = 'q'.repeat(40);

export function fake(key: string) {
  const calls: PayoutRequest[] = [];
  let next: (r: PayoutRequest) => any = (r) => ({ id: `${key}-${r.reference}`, transactionId: 't', status: 'pending' });
  const adapter = {
    key,
    createPayout: async (r: PayoutRequest) => {
      calls.push(r);
      return next(r);
    },
    getPayout: async (id: string) => ({ id, transactionId: 't', status: 'processing' }),
  } as unknown as RailAdapter;
  return { adapter, calls, respond: (f: (r: PayoutRequest) => any) => (next = f) };
}

export const refuse = (status: number) => () => {
  throw new ProviderError('x', status, { message: 'internal provider detail' });
};

export async function harness() {
  const cheap = fake('cheap');
  const backup = fake('backup');
  const flwCalls: any[] = [];
  const flw = new FlutterwaveAdapter({
    secretKey: 'FLWSECK_TEST-x',
    webhookSecretHash: 'whsec',
    fetch: async (_u, init) => {
      const body = JSON.parse(init!.body as string);
      flwCalls.push(body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'success', data: { id: 900 + flwCalls.length, status: 'NEW', reference: body.reference } }) };
    },
  });
  const router = new PayoutRouter({
    routes: [
      { provider: 'cheap', adapter: cheap.adapter, currencies: ['NGN'], cost: () => 1 },
      { provider: 'flutterwave', adapter: flw, currencies: ['NGN', 'GHS'], cost: () => 2 },
      { provider: 'backup', adapter: backup.adapter, currencies: ['NGN'], cost: () => 3 },
    ],
  });
  const ledger = new Ledger(new MemoryLedgerStore());
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });
  const pricing = new Pricing({
    defaultPlanId: 'std',
    plans: [{ id: 'std', version: 1, rules: [{ name: 'processing', match: { kind: 'payout', currency: 'NGN' }, fee: { type: 'percent', bps: 100, plus: 5_000 } }] }],
  });
  const service = new GatewayService({ ledger, payouts, router, records: new MemoryPayoutRecordStore(), pricing, quoteSecret: QUOTE_SECRET });
  const inbox = new WebhookInbox({ adapters: { flutterwave: flw }, store: new MemoryInboxStore() });
  inbox.on('*', async (e) => void (await service.handlePayoutEvent(e)));

  const keys = {
    acme: await createApiKey('acme', ['*']),
    acmeRead: await createApiKey('acme', ['payouts:read', 'accounts:read']),
    acmeNoFund: await createApiKey('acme', ['payouts:write', 'payouts:read', 'accounts:write', 'accounts:read', 'quotes:write']),
    globex: await createApiKey('globex', ['*']),
  };
  const app: FastifyInstance = await createGateway({
    service,
    router,
    inbox,
    auth: new ApiKeyAuthenticator(Object.values(keys).map((k) => k.record)),
    idempotency: new IdempotencyService(),
    rateLimitPerMinute: 10_000,
  });
  const base = await app.listen({ port: 0, host: '127.0.0.1' });

  let n = 0;
  const call = async (method: string, path: string, opts: { key?: keyof typeof keys | null; body?: unknown; idem?: string | null; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const k = opts.key === undefined ? 'acme' : opts.key;
    if (k) headers['authorization'] = `Bearer ${keys[k].token}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (method === 'POST' && opts.idem !== null) headers['idempotency-key'] = opts.idem ?? `test-key-${++n}`;
    const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined, headers: res.headers };
  };

  return { app, base, call, cheap, backup, flwCalls, router, ledger, service, inbox, keys, close: () => app.close() };
}

export const beneficiary = { name: 'Ada Obi', country: 'ng', bank: { bank_code: '044', account_number: '0690000040' } };
