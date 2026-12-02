import { PAYOUT_EVENTS, PayoutRequest } from '@finxjs/core-domain';
import { createAdapter } from '@finxjs/adapters';
import { IdempotencyService, MemoryIdempotencyStore, PostgresIdempotencyStore } from '@finxjs/idempotency';
import { Ledger, MemoryLedgerStore, PayoutLedger, PostgresLedgerStore } from '@finxjs/ledger';
import { MemoryRouteStore, PayoutRoute, PayoutRouter, PostgresRouteStore, RoutingStrategy } from '@finxjs/orchestration';
import { Pricing } from '@finxjs/pricing';
import { MemoryInboxStore, PostgresInboxStore, WebhookInbox } from '@finxjs/webhooks';
import { ApiKeyAuthenticator, ApiKeyRecord } from './auth';
import { GatewayService } from './service';
import { MemoryPayoutRecordStore, PostgresPayoutRecordStore } from './stores/payouts';
import { GatewayOptions } from './app';

/** One entry of FINX_PROVIDERS. Secrets go in `config` as "env:NAME", never inline. */
export interface ProviderConfig {
  provider: string;
  /** Adapter key, if different from `provider`. */
  adapter?: string;
  currencies: string[];
  countries?: string[];
  minAmount?: number;
  maxAmount?: number;
  /** What the provider charges you: a fixed amount plus basis points of the amount, in minor units. */
  cost?: { fixed?: number; bps?: number };
  priority?: number;
  enabled?: boolean;
  /** Provider-specific request fields, e.g. `{ "sourceAccountId": "env:NUVION_NGN_ACCOUNT" }`. */
  defaults?: Record<string, string>;
  config: Record<string, unknown>;
}

export interface Env {
  [key: string]: string | undefined;
}

function json<T>(env: Env, name: string, fallback?: T): T {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`${name} is required`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
}

/** Replace "env:NAME" strings with the variable's value, so config JSON never holds secrets. */
export function resolveSecrets<T>(value: T, env: Env, path = 'config'): T {
  if (typeof value === 'string' && value.startsWith('env:')) {
    const name = value.slice(4);
    const v = env[name];
    if (v === undefined || v === '') throw new Error(`${path} refers to ${name}, which is not set`);
    return v as T;
  }
  if (Array.isArray(value)) return value.map((v, i) => resolveSecrets(v, env, `${path}[${i}]`)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveSecrets(v, env, `${path}.${k}`)])) as T;
  }
  return value;
}

export interface Built {
  options: GatewayOptions;
  service: GatewayService;
  inbox: WebhookInbox;
  /** Start the inbox worker and the sweep. Returns a function that stops them. */
  startWorkers(): () => Promise<void>;
  close(): Promise<void>;
  storage: 'postgres' | 'memory';
}

/** Build everything from environment variables. See the gateway README for the full list. */
export async function buildFromEnv(env: Env, deps: { pgPool?: any } = {}): Promise<Built> {
  const production = env['NODE_ENV'] === 'production';
  const keys = json<ApiKeyRecord[]>(env, 'FINX_API_KEYS');
  if (!keys.length) throw new Error('FINX_API_KEYS has no keys');
  const providers = json<ProviderConfig[]>(env, 'FINX_PROVIDERS');

  let pool = deps.pgPool;
  if (!pool && env['DATABASE_URL']) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: env['DATABASE_URL'], max: Number(env['DATABASE_POOL_SIZE'] ?? 10) });
  }
  if (!pool && production && env['FINX_ALLOW_MEMORY_STORAGE'] !== 'true') {
    throw new Error('DATABASE_URL is required in production: in-memory storage loses every balance and payout on restart');
  }

  const adapters = new Map<string, ReturnType<typeof createAdapter>>();
  const routes: PayoutRoute[] = providers.map((p) => {
    const config = resolveSecrets(p.config ?? {}, env, `FINX_PROVIDERS.${p.provider}.config`);
    const defaults = resolveSecrets(p.defaults ?? {}, env, `FINX_PROVIDERS.${p.provider}.defaults`);
    const adapter = createAdapter(p.adapter ?? p.provider, config);
    adapters.set(p.provider, adapter);
    return {
      provider: p.provider,
      adapter,
      currencies: p.currencies,
      ...(p.countries ? { countries: p.countries } : {}),
      ...(p.minAmount !== undefined ? { minAmount: p.minAmount } : {}),
      ...(p.maxAmount !== undefined ? { maxAmount: p.maxAmount } : {}),
      ...(p.priority !== undefined ? { priority: p.priority } : {}),
      ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
      ...(p.cost ? { cost: (r: PayoutRequest) => BigInt(p.cost!.fixed ?? 0) + (BigInt(r.amount) * BigInt(p.cost!.bps ?? 0)) / 10_000n } : {}),
      ...(Object.keys(defaults).length ? { prepare: (r: PayoutRequest) => ({ ...r, ...defaults }) } : {}),
    };
  });

  const ledgerStore = pool ? new PostgresLedgerStore({ pool }) : new MemoryLedgerStore();
  const routeStore = pool ? new PostgresRouteStore({ pool }) : new MemoryRouteStore();
  const inboxStore = pool ? new PostgresInboxStore({ pool }) : new MemoryInboxStore();
  const idemStore = pool ? new PostgresIdempotencyStore({ pool }) : new MemoryIdempotencyStore();
  const records = pool ? new PostgresPayoutRecordStore(pool) : new MemoryPayoutRecordStore();
  if (pool) {
    for (const s of [ledgerStore, routeStore, inboxStore, idemStore, records] as { migrate(): Promise<void> }[]) await s.migrate();
  }

  const ledger = new Ledger(ledgerStore);
  const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}` });
  const router = new PayoutRouter({ routes, store: routeStore, strategy: (env['FINX_ROUTING_STRATEGY'] as RoutingStrategy) ?? 'cheapest' });
  const pricingOptions = env['FINX_PRICING'] ? json<ConstructorParameters<typeof Pricing>[0]>(env, 'FINX_PRICING') : undefined;
  if (pricingOptions && (env['FINX_QUOTE_SECRET'] ?? '').length < 32) throw new Error('FINX_QUOTE_SECRET must be at least 32 characters when FINX_PRICING is set');
  const service = new GatewayService({
    ledger,
    payouts,
    router,
    records,
    ...(pricingOptions ? { pricing: new Pricing(pricingOptions), quoteSecret: env['FINX_QUOTE_SECRET'] } : {}),
  });
  const inbox = new WebhookInbox({ adapters: Object.fromEntries(adapters), store: inboxStore });
  for (const type of [PAYOUT_EVENTS.completed, PAYOUT_EVENTS.failed, PAYOUT_EVENTS.cancelled, PAYOUT_EVENTS.reversed]) {
    inbox.on(type, (e) => service.handlePayoutEvent(e).then(() => undefined));
  }

  const options: GatewayOptions = {
    service,
    router,
    inbox,
    auth: new ApiKeyAuthenticator(keys),
    idempotency: new IdempotencyService({ store: idemStore }),
    rateLimitPerMinute: Number(env['FINX_RATE_LIMIT_PER_MINUTE'] ?? 600),
    trustProxy: env['FINX_TRUST_PROXY'] === 'true',
    logger: env['FINX_LOG'] === 'false' ? false : { level: env['FINX_LOG_LEVEL'] ?? 'info', redact: ['req.headers.authorization'] },
  };

  return {
    options,
    service,
    inbox,
    storage: pool ? 'postgres' : 'memory',
    startWorkers() {
      const stopInbox = inbox.start({ intervalMs: Number(env['FINX_INBOX_INTERVAL_MS'] ?? 1000) });
      const every = Number(env['FINX_SWEEP_INTERVAL_MS'] ?? 5 * 60_000);
      let sweeping: Promise<unknown> = Promise.resolve();
      const timer = setInterval(() => {
        sweeping = service.sweep({ olderThanMs: Number(env['FINX_SWEEP_AFTER_MS'] ?? 15 * 60_000) }).catch(() => undefined);
      }, every);
      timer.unref?.();
      // Returns after completion, which some providers never send a webhook for.
      let monitoring: Promise<unknown> = Promise.resolve();
      const monitor = setInterval(() => {
        monitoring = service.monitorSettled({ withinMs: Number(env['FINX_MONITOR_WINDOW_DAYS'] ?? 14) * 24 * 60 * 60 * 1000 }).catch(() => undefined);
      }, Number(env['FINX_MONITOR_INTERVAL_MS'] ?? 6 * 60 * 60 * 1000));
      monitor.unref?.();
      return async () => {
        clearInterval(timer);
        clearInterval(monitor);
        await Promise.all([stopInbox(), sweeping, monitoring]);
      };
    },
    async close() {
      if (pool && !deps.pgPool) await pool.end();
    },
  };
}
