import * as crypto from 'node:crypto';
import {
  CoreEvent,
  PAYOUT_EVENTS,
  PaymentIntent,
  PayoutRef,
  PayoutRequest,
  PayoutStatus,
  ProviderIntentRef,
  VARef,
  VARequest,
} from '@finxjs/core-domain';
import { BaseAdapter } from '../common/base-adapter';
import { ConfigError } from '../common/errors';
import { FetchLike, HttpClient } from '../common/http';
import { decimalToMinor, minorToDecimalString, nowIso, requireField } from '../common/utils';
import { bridgeManifest } from './manifest';

export interface BridgeConfig {
  apiKey: string;
  environment?: 'sandbox' | 'production';
  baseUrl?: string;
  customerId?: string;
  webhookPublicKey?: string;
  webhookToleranceMs?: number;
  /**
   * Says whether a Bridge transfer is one of your payouts or a collection. Bridge uses transfers for
   * both, and its webhooks don't say which call created one. The default goes by where the fiat is
   * (see `bridgeTransferDirection`); return undefined to leave a transfer unclassified.
   */
  classifyTransfer?: (transfer: any) => TransferDirection | undefined;
  fetch?: FetchLike;
  timeoutMs?: number;
}

const BASE_URLS = {
  sandbox: 'https://api.sandbox.bridge.xyz/v0',
  production: 'https://api.bridge.xyz/v0',
};

const STABLECOINS = new Set(['usdc', 'usdt', 'pyusd', 'eurc', 'usdb', 'dai']);

/** Bank rails at Bridge. Every other rail is a blockchain or a Bridge wallet. */
const FIAT_RAILS = new Set(['ach', 'ach_push', 'ach_same_day', 'wire', 'sepa', 'swift', 'spei', 'faster_payments', 'pix', 'bre_b', 'co_bank_transfer']);
const CRYPTO_RAILS = new Set(['bridge_wallet', 'ethereum', 'solana', 'polygon', 'base', 'arbitrum', 'avalanche_c_chain', 'optimism', 'stellar', 'tron', 'tempo']);

export type TransferDirection = 'payout' | 'collection';

/**
 * Which way a Bridge transfer moves money, from its source and destination rails:
 * - from a Bridge wallet, or crypto out to a bank: a payout
 * - from a bank in to crypto or a wallet: a collection
 * - anything else (crypto to crypto from outside, bank to bank, a rail not listed): undefined, so
 *   the transfer is reported unclassified and nothing settles automatically.
 */
export function bridgeTransferDirection(transfer: any): TransferDirection | undefined {
  const src = String(transfer?.source?.payment_rail ?? '');
  const dst = String(transfer?.destination?.payment_rail ?? '');
  if (src === 'bridge_wallet') return 'payout';
  if (CRYPTO_RAILS.has(src) && FIAT_RAILS.has(dst)) return 'payout';
  if (FIAT_RAILS.has(src) && CRYPTO_RAILS.has(dst)) return 'collection';
  return undefined;
}

/**
 * Bridge (bridge.xyz) adapter.
 *
 * Mapping to Finx concepts:
 * - Payment intent  -> a Bridge transfer funded by the payer (returns deposit instructions)
 * - Payout          -> a Bridge transfer to an external bank account or wallet
 * - Virtual account -> a Bridge virtual account that auto-converts deposits to the chosen destination
 *
 * Amounts in Finx are minor units; Bridge takes decimal strings, so they are converted here.
 */
export class BridgeAdapter extends BaseAdapter {
  readonly manifest = bridgeManifest;
  private readonly http: HttpClient;

  // A JS private field, so the secret never shows up in console.log, util.inspect or JSON.stringify.
  readonly #config: BridgeConfig;

  constructor(config: BridgeConfig) {
    super();
    this.#config = config;
    if (!config?.apiKey) throw new ConfigError('Bridge adapter requires `apiKey`', 'bridge');
    const env = config.environment ?? 'sandbox';
    if (!(env in BASE_URLS)) throw new ConfigError(`Unknown Bridge environment "${env}"`, 'bridge');
    this.http = new HttpClient({
      provider: 'bridge',
      baseUrl: config.baseUrl ?? BASE_URLS[env],
      authHeaders: () => ({ 'Api-Key': config.apiKey }),
      idempotencyHeader: 'Idempotency-Key',
      fetch: config.fetch,
      timeoutMs: config.timeoutMs,
    });
  }

  health() {
    return this.timeHealth(() => this.http.get('/customers', { query: { limit: 1 } }));
  }

  /**
   * Creates a transfer the payer funds. Pass the destination in `providerOptions.destination`, e.g.
   * `{ payment_rail: 'base', currency: 'usdc', to_address: '0x...' }`.
   * The returned `nextAction.instructions` are the bank details the payer should send money to.
   */
  async createPaymentIntent(pi: PaymentIntent): Promise<ProviderIntentRef> {
    const opts = pi.providerOptions ?? {};
    const destination = requireField(opts.destination, 'Bridge payment intents need providerOptions.destination', ConfigError);
    const transfer = await this.http.post('/transfers', {
      idempotencyKey: pi.reference ?? crypto.randomUUID(),
      body: {
        amount: minorToDecimalString(pi.amount, pi.currency),
        on_behalf_of: this.customerId(pi.customer?.id),
        client_reference_id: pi.reference,
        developer_fee: opts.developerFee,
        // Extra source fields can't change the currency being charged.
        source: { ...opts.source, payment_rail: opts.sourceRail ?? opts.source?.payment_rail ?? 'ach_push', currency: pi.currency.toLowerCase() },
        destination,
      },
    });
    return this.toIntentRef(transfer);
  }

  /** Bridge has no confirm step; this refreshes the transfer state. */
  async confirmPaymentIntent(id: string): Promise<ProviderIntentRef> {
    return this.toIntentRef(await this.http.get(`/transfers/${encodeURIComponent(id)}`));
  }

  refund(): Promise<never> {
    return this.unsupported('refund', 'Bridge returns or refunds transfers automatically; there is no refund endpoint');
  }

  /**
   * Sends money out. The source defaults to a Bridge wallet (`sourceAccountId`) in USDC;
   * override with `providerOptions.source`. The destination is either an existing external
   * account (`beneficiary.id`) or a wallet (`beneficiary.wallet`).
   */
  async createPayout(tx: PayoutRequest): Promise<PayoutRef> {
    const opts = tx.providerOptions ?? {};
    const currency = tx.currency.toLowerCase();
    const source = opts.source ?? {
      payment_rail: 'bridge_wallet',
      currency: opts.sourceCurrency ?? 'usdc',
      bridge_wallet_id: requireField(tx.sourceAccountId, 'Bridge payouts need sourceAccountId (a Bridge wallet id) or providerOptions.source', ConfigError),
    };

    let destination = opts.destination;
    if (!destination) {
      if (tx.beneficiary?.wallet) {
        destination = { payment_rail: tx.beneficiary.wallet.network, currency, to_address: tx.beneficiary.wallet.address };
      } else if (tx.beneficiary?.id) {
        destination = {
          payment_rail: opts.rail ?? (currency === 'eur' ? 'sepa' : 'ach'),
          currency,
          external_account_id: tx.beneficiary.id,
          ...(tx.narration ? { wire_message: tx.narration, sepa_reference: tx.narration } : {}),
        };
      } else {
        throw new ConfigError('Bridge payouts need beneficiary.id (external account), beneficiary.wallet, or providerOptions.destination', 'bridge');
      }
    }

    // Stablecoin amounts are always 2dp at Bridge; fiat follows the currency's exponent.
    const amount = minorToDecimalString(tx.amount, STABLECOINS.has(currency) ? 'USD' : tx.currency);
    const reference = requireField(tx.reference, 'Bridge payouts need a `reference`. Reuse the same one when retrying so the money is never sent twice', ConfigError);
    const transfer = await this.http.post('/transfers', {
      idempotencyKey: reference,
      body: {
        amount,
        on_behalf_of: this.customerId(opts.customerId),
        client_reference_id: reference,
        developer_fee: opts.developerFee,
        source,
        destination,
      },
    });
    return this.toPayoutRef(transfer);
  }

  async getPayout(id: string): Promise<PayoutRef> {
    return this.toPayoutRef(await this.http.get(`/transfers/${encodeURIComponent(id)}`));
  }

  /**
   * Creates a virtual account for a customer. Deposits are converted and forwarded to
   * `providerOptions.destination`, e.g. `{ payment_rail: 'base', currency: 'usdc', address: '0x...' }`.
   * The returned id is `customerId:virtualAccountId` so closeVA can find it again.
   */
  async createVA(req: VARequest): Promise<VARef> {
    const opts = req.providerOptions ?? {};
    const customerId = this.customerId(req.customerId);
    const destination = requireField(opts.destination, 'Bridge virtual accounts need providerOptions.destination', ConfigError);
    const va = await this.http.post(`/customers/${encodeURIComponent(customerId)}/virtual_accounts`, {
      idempotencyKey: opts.idempotencyKey ?? crypto.randomUUID(),
      body: {
        source: { currency: (req.currency ?? 'usd').toLowerCase() },
        destination,
        developer_fee_percent: opts.developerFeePercent,
      },
    });
    const ins = va.source_deposit_instructions ?? {};
    return {
      id: `${customerId}:${va.id}`,
      virtualAccountId: va.id,
      status: va.status === 'activated' ? 'active' : va.status === 'deactivated' ? 'closed' : 'inactive',
      currency: (ins.currency ?? req.currency ?? 'usd').toUpperCase(),
      accountNumber: ins.bank_account_number,
      routingNumber: ins.bank_routing_number,
      iban: ins.iban,
      bankName: ins.bank_name,
      createdAt: va.created_at ?? nowIso(),
      updatedAt: va.updated_at ?? va.created_at ?? nowIso(),
      raw: va,
    };
  }

  /** Accepts the `customerId:virtualAccountId` id from createVA, or a bare id with config.customerId set. */
  async closeVA(id: string): Promise<void> {
    const [customerId, vaId] = id.includes(':') ? id.split(':', 2) : [this.customerId(), id];
    await this.http.post(`/customers/${encodeURIComponent(customerId)}/virtual_accounts/${encodeURIComponent(vaId)}/deactivate`, {
      idempotencyKey: `deactivate-${vaId}`,
    });
  }

  /**
   * Verifies `X-Webhook-Signature: t=<ms>,v0=<base64>`.
   * Bridge signs SHA-256(`<t>.<raw body>`) with RSA; Node's verify hashes again, so we pass the digest.
   */
  verifyWebhook(sigHeader: string, payload: string): boolean {
    const publicKey = this.#config.webhookPublicKey;
    if (!publicKey) throw new ConfigError('Set webhookPublicKey to verify Bridge webhooks', 'bridge');
    const parts = Object.fromEntries(
      (sigHeader ?? '').split(',').map((p) => {
        const i = p.indexOf('=');
        return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
      }),
    );
    const t = Number(parts.t);
    if (!parts.t || !parts.v0 || !Number.isFinite(t)) return false;
    const tolerance = this.#config.webhookToleranceMs ?? 10 * 60 * 1000;
    if (Math.abs(Date.now() - t) > tolerance) return false;
    try {
      const digest = crypto.createHash('sha256').update(`${parts.t}.${payload}`).digest();
      return crypto.verify('sha256', digest, publicKey, Buffer.from(parts.v0, 'base64'));
    } catch {
      return false;
    }
  }

  mapWebhook(event: any): CoreEvent {
    const category: string = event?.event_category ?? 'unknown';
    const obj = event?.event_object ?? {};
    const base = { id: event?.event_id, provider: 'bridge', raw: event };

    if (category === 'transfer') {
      // Bridge uses transfers for payouts and collections alike: report each in its own lifecycle,
      // and leave the ones whose direction isn't clear unclassified.
      const status = mapTransferState(obj.state);
      const direction = (this.#config.classifyTransfer ?? bridgeTransferDirection)(obj);
      const data = { transfer_id: obj.id, state: obj.state, amount: obj.amount, currency: obj.currency, reference: obj.client_reference_id };
      if (direction === 'payout') {
        const type =
          status === 'completed' ? PAYOUT_EVENTS.completed
          : status === 'failed' ? PAYOUT_EVENTS.failed
          : status === 'cancelled' ? PAYOUT_EVENTS.cancelled
          : status === 'reversed' ? PAYOUT_EVENTS.reversed
          : PAYOUT_EVENTS.pending;
        return { ...base, type, data: { payout_id: obj.id, ...data } };
      }
      if (direction === 'collection') {
        const type =
          status === 'completed' ? 'events.payment.succeeded'
          : status === 'failed' || status === 'cancelled' ? 'events.payment.failed'
          : status === 'reversed' ? 'events.payment.refunded'
          : 'events.payment.pending';
        return { ...base, type, data: { payment_id: obj.id, ...data } };
      }
      return { ...base, type: `events.bridge.transfer.${String(obj.state ?? 'unknown').replace(/[^a-z0-9_]/gi, '_')}`, data };
    }

    if (category === 'virtual_account.activity' && obj.type === 'funds_received') {
      const currency = String(obj.currency ?? 'usd').toUpperCase();
      return {
        ...base,
        type: 'events.virtual_account.credit',
        data: {
          virtual_account_id: obj.virtual_account_id,
          amount: obj.amount !== undefined ? decimalToMinor(obj.amount, currency) : undefined,
          currency,
          reference: obj.deposit_id ?? obj.id,
        },
      };
    }

    return { ...base, type: `events.bridge.${event?.event_type ?? category}`, data: obj };
  }

  private customerId(explicit?: string): string {
    return requireField(explicit ?? this.#config.customerId, 'Bridge needs a customer id (pass one or set config.customerId)', ConfigError);
  }

  private toIntentRef(t: any): ProviderIntentRef {
    const status = mapTransferState(t.state);
    return {
      id: t.id,
      providerId: t.id,
      status: status === 'completed' ? 'completed' : status === 'failed' || status === 'cancelled' || status === 'reversed' ? 'failed' : 'pending',
      createdAt: t.created_at ?? nowIso(),
      updatedAt: t.updated_at ?? t.created_at ?? nowIso(),
      nextAction: t.source_deposit_instructions
        ? { type: 'bank_transfer', instructions: t.source_deposit_instructions }
        : undefined,
      raw: t,
    };
  }

  private toPayoutRef(t: any): PayoutRef {
    return { id: t.id, transactionId: t.client_reference_id ?? t.id, status: mapTransferState(t.state), raw: t };
  }
}

export function mapTransferState(state: string | undefined): PayoutStatus {
  switch (state) {
    case 'payment_processed':
      return 'completed';
    case 'funds_received':
    case 'payment_submitted':
    case 'in_review':
      return 'processing';
    case 'returned':
    case 'refunded':
      return 'reversed';
    case 'canceled':
      return 'cancelled';
    case 'error':
    case 'undeliverable':
      return 'failed';
    default:
      return 'pending'; // awaiting_funds and anything new
  }
}
