import * as crypto from 'node:crypto';
import {
  Beneficiary,
  CoreEvent,
  PayoutRef,
  PayoutRequest,
  PayoutStatus,
  VARef,
  VARequest,
  WebhookHeaders,
} from '@finxjs/core-domain';
import { BaseAdapter } from '../common/base-adapter';
import { ConfigError, NotSentError } from '../common/errors';
import { FetchLike, HttpClient } from '../common/http';
import { header, nowIso, requireField, timingSafeEqualStr, unwrap, withExtras } from '../common/utils';
import { nuvionManifest } from './manifest';

export interface NuvionConfig {
  apiKey: string;
  baseUrl?: string;
  entityId?: string;
  accountId?: string;
  webhookSecret?: string;
  /** Reject webhooks whose timestamp is further than this from now. Default 5 minutes. */
  webhookToleranceMs?: number;
  fetch?: FetchLike;
  timeoutMs?: number;
}

/**
 * Nuvion adapter.
 *
 * - Payout          -> counterparty + payment details + transfer (the three-step flow in Nuvion's docs).
 *                      Pass `beneficiary.id` + `providerOptions.paymentDetailId` to reuse saved ones.
 * - Virtual account -> account details on a Nuvion account (local account number / IBAN / wallet).
 * - Collections     -> money arrives on account details; listen for `events.virtual_account.credit`.
 *
 * Nuvion amounts are already minor units, like Finx.
 */
export class NuvionAdapter extends BaseAdapter {
  readonly manifest = nuvionManifest;
  private readonly http: HttpClient;

  // A JS private field, so the secret never shows up in console.log, util.inspect or JSON.stringify.
  readonly #config: NuvionConfig;

  constructor(config: NuvionConfig) {
    super();
    this.#config = config;
    if (!config?.apiKey) throw new ConfigError('Nuvion adapter requires `apiKey`', 'nuvion');
    this.http = new HttpClient({
      provider: 'nuvion',
      baseUrl: config.baseUrl ?? 'https://api.nuvion.dev',
      authHeaders: () => ({ Authorization: `Bearer ${config.apiKey}` }),
      fetch: config.fetch,
      timeoutMs: config.timeoutMs,
    });
  }

  health() {
    return this.timeHealth(() => this.http.get('/accounts', { query: { limit: 1 } }));
  }

  createPaymentIntent(): Promise<never> {
    return this.unsupported('createPaymentIntent', 'collect with createVA (account details) and listen for events.virtual_account.credit');
  }

  async createPayout(tx: PayoutRequest): Promise<PayoutRef> {
    const opts = tx.providerOptions ?? {};
    const entityId = opts.entityId ?? this.#config.entityId;
    const accountId = requireField(tx.sourceAccountId ?? this.#config.accountId, 'Nuvion payouts need sourceAccountId or config.accountId', ConfigError);
    // Nuvion treats unique_reference as the duplicate guard, so it doubles as our idempotency key.
    const reference = requireField(tx.reference, 'Nuvion payouts need a `reference`. Reuse the same one when retrying so the money is never sent twice', ConfigError);
    const paymentType: string = opts.paymentType ?? (tx.beneficiary?.wallet ? 'stablecoin-transfer' : 'bank-transfer');

    let counterpartyId = tx.beneficiary?.id;
    let paymentDetailId: string | undefined = opts.paymentDetailId;

    // Creating the counterparty and payment details moves no money. If either fails, even by
    // timing out, the transfer was never requested, so the payout is safe to retry or reroute.
    // A retry may leave an unused counterparty behind at Nuvion; pass beneficiary.id and
    // providerOptions.paymentDetailId to reuse records instead of creating them each time.
    const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof ConfigError) throw e;
        throw new NotSentError('nuvion', name, e);
      }
    };

    if (!counterpartyId) {
      const b = requireField(tx.beneficiary, 'Nuvion payouts need a beneficiary', ConfigError);
      const cp = await step('creating the counterparty', async () => unwrap(await this.http.post('/counterparties', { body: counterpartyBody(b, entityId, opts) }), 'counterparty'));
      counterpartyId = cp.id;
    }

    if (!paymentDetailId) {
      const b = requireField(tx.beneficiary, 'Nuvion payouts need beneficiary bank/wallet details or providerOptions.paymentDetailId', ConfigError);
      const pd = await step('creating the payment details', async () =>
        unwrap(
          await this.http.post('/payment-details', {
            body: paymentDetailsBody(b, counterpartyId!, tx.currency, paymentType, entityId, opts),
          }),
          'payment_detail',
        ),
      );
      paymentDetailId = pd.id;
    }

    const transfer = unwrap(
      await this.http.post('/transfers', {
        body: {
          account_id: accountId,
          payment_detail_id: paymentDetailId,
          counterparty_id: counterpartyId,
          amount: tx.amount,
          currency: tx.currency.toUpperCase(),
          narration: tx.narration ?? reference,
          payment_type: paymentType,
          unique_reference: reference,
          fx_quote_id: opts.fxQuoteId,
          entity_id: entityId,
          meta: tx.metadata,
        },
      }),
      'transfer',
    );
    return this.toPayoutRef(transfer, reference);
  }

  async getPayout(id: string): Promise<PayoutRef> {
    const transfer = unwrap(await this.http.get(`/transfers/${encodeURIComponent(id)}`), 'transfer');
    return this.toPayoutRef(transfer);
  }

  /**
   * Issues account details on an existing Nuvion account (`providerOptions.accountId` or config.accountId).
   * Details start as `pending`; numbers appear once Nuvion sends `account_details.updated` with status active.
   */
  async createVA(req: VARequest): Promise<VARef> {
    const opts = req.providerOptions ?? {};
    const accountId = requireField(opts.accountId ?? this.#config.accountId, 'Nuvion account details need providerOptions.accountId or config.accountId', ConfigError);
    const ad = unwrap(await this.http.post('/account-details', { body: { account_id: accountId, chain: opts.chain } }), 'account_details');
    const details = ad.details ?? ad;
    return {
      id: ad.id,
      virtualAccountId: ad.id,
      status: ad.status === 'active' ? 'active' : ad.status === 'closed' || ad.deleted ? 'closed' : 'inactive',
      currency: ad.currency ?? req.currency,
      accountNumber: details.account_number,
      sortCode: details.sort_code,
      iban: details.iban,
      routingNumber: details.routing_number,
      bankName: ad.issuer?.name,
      createdAt: ad.created ?? nowIso(),
      updatedAt: ad.updated ?? ad.created ?? nowIso(),
      raw: ad,
    };
  }

  closeVA(): Promise<never> {
    return this.unsupported('closeVA', 'Nuvion does not document closing account details via the API yet');
  }

  /**
   * HMAC-SHA256 over `<x-nuvion-event-timestamp>.<raw body>`, hex, keyed with the full `nv_wsk_...` secret.
   * Pass all headers as the third argument so the timestamp can be read.
   */
  verifyWebhook(sigHeader: string, payload: string, headers?: WebhookHeaders): boolean {
    const secret = this.#config.webhookSecret;
    if (!secret) throw new ConfigError('Set webhookSecret to verify Nuvion webhooks', 'nuvion');
    const signature = sigHeader || header(headers, 'x-nuvion-event-signature');
    const timestamp = header(headers, 'x-nuvion-event-timestamp');
    if (!signature || !timestamp) return false;
    // The timestamp is signed, so checking its age stops old webhooks being replayed.
    const sentAt = Date.parse(timestamp);
    const tolerance = this.#config.webhookToleranceMs ?? 5 * 60 * 1000;
    if (!Number.isFinite(sentAt) || Math.abs(Date.now() - sentAt) > tolerance) return false;
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
    return timingSafeEqualStr(expected, signature.trim().toLowerCase());
  }

  mapWebhook(event: any): CoreEvent {
    const type: string = event?.event ?? 'unknown';
    const data = event?.data ?? {};
    const base = { id: event?.id ?? data.event_id, provider: 'nuvion', raw: event };

    if (type === 'inflows.completed') {
      return {
        ...base,
        type: 'events.virtual_account.credit',
        data: {
          virtual_account_id: data.account_details_id ?? data.account_detail_id ?? data.account_id,
          amount: data.amount,
          currency: data.currency,
          reference: data.reference ?? data.unique_reference ?? data.id,
        },
      };
    }

    const outflowTypes: Record<string, string> = {
      'outflows.created': 'events.payout.pending',
      'outflows.completed': 'events.payout.completed',
      'outflows.failed': 'events.payout.failed',
      'outflows.cancelled': 'events.payout.cancelled',
    };
    if (outflowTypes[type]) {
      return {
        ...base,
        type: outflowTypes[type],
        data: {
          payout_id: data.id,
          amount: data.amount,
          currency: data.currency,
          reference: data.unique_reference,
        },
      };
    }

    return { ...base, type: `events.nuvion.${type}`, data };
  }

  private toPayoutRef(t: any, reference?: string): PayoutRef {
    return { id: t.id, transactionId: t.unique_reference ?? reference ?? t.id, status: mapNuvionStatus(t.status), raw: t };
  }
}

export function mapNuvionStatus(status: string | undefined): PayoutStatus {
  switch (status) {
    case 'successful':
      return 'completed';
    case 'processing':
      return 'processing';
    case 'failed':
      return 'failed';
    case 'reversed':
      return 'reversed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

function counterpartyBody(b: Beneficiary, entityId: string | undefined, opts: Record<string, any>) {
  const type = b.type ?? 'individual';
  // The business profile schema lives in Nuvion's Counterparties guide; pass it via providerOptions.counterpartyProfile.
  let profile = opts.counterpartyProfile;
  if (!profile) {
    if (type === 'business') {
      throw new ConfigError('Business counterparties need providerOptions.counterpartyProfile (see Nuvion Counterparties docs)', 'nuvion');
    }
    const [first, ...rest] = (b.name ?? '').trim().split(/\s+/);
    profile = {
      first_name: requireField(first, 'Nuvion counterparties need beneficiary.name', ConfigError),
      last_name: rest.join(' ') || first,
      email: b.email,
      relationship: opts.relationship,
      address: opts.address ?? (b.country ? { country: b.country } : undefined),
    };
  }
  return { type, entity_id: entityId, profile };
}

function paymentDetailsBody(
  b: Beneficiary,
  counterpartyId: string,
  currency: string,
  paymentType: string,
  entityId: string | undefined,
  opts: Record<string, any>,
) {
  // Extra fields can add to the details but never replace the ones below.
  return withExtras(opts.paymentDetails, {
    payment_method: paymentType,
    currency: currency.toUpperCase(),
    account_holder_name: requireField(b.name, 'Nuvion payment details need beneficiary.name', ConfigError),
    counterparty_id: counterpartyId,
    entity_id: entityId,
    country: b.country,
    scheme: opts.scheme,
    email: b.email,
    sort_code: b.bank?.sortCode,
    account_number: b.bank?.accountNumber,
    iban: b.bank?.iban,
    swift_bic: b.bank?.swiftBic,
    routing_number: b.bank?.routingNumber,
    bank_code: b.bank?.bankCode,
    bank_name: b.bank?.bankName,
    blockchain_network: b.wallet?.network,
    wallet_address: b.wallet?.address,
  });
}
