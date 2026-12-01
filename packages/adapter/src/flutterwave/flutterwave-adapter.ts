import * as crypto from 'node:crypto';
import {
  CoreEvent,
  PaymentIntent,
  PayoutRef,
  PayoutRequest,
  PayoutStatus,
  ProviderIntentRef,
  RefundRef,
  VARef,
  VARequest,
  WebhookHeaders,
} from '@finxjs/core-domain';
import { BaseAdapter } from '../common/base-adapter';
import { ConfigError, ProviderError } from '../common/errors';
import { FetchLike, HttpClient } from '../common/http';
import { decimalToMinor, header, minorToDecimalString, nowIso, requireField, timingSafeEqualStr, withExtras } from '../common/utils';
import { flutterwaveManifest } from './manifest';

export interface FlutterwaveConfig {
  secretKey: string;
  webhookSecretHash?: string;
  redirectUrl?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

/**
 * Flutterwave v3 adapter. Test and live keys use the same base URL; the key decides the mode.
 *
 * - Payment intent  -> Flutterwave Standard (hosted checkout). The intent id is your `tx_ref`;
 *                      the checkout link is returned in `nextAction.url`.
 * - Confirm         -> verify by tx_ref. Pass `{ amount, currency }` to also check the payer paid
 *                      what you expected, as Flutterwave recommends before giving value.
 * - Payout          -> POST /transfers to a bank account or mobile money wallet.
 * - Virtual account -> POST /virtual-account-numbers (dynamic by default, static with `isPermanent` + BVN).
 *
 * Flutterwave takes major units, so amounts are converted at the edge.
 */
export class FlutterwaveAdapter extends BaseAdapter {
  readonly manifest = flutterwaveManifest;
  private readonly http: HttpClient;

  // A JS private field, so the secret never shows up in console.log, util.inspect or JSON.stringify.
  readonly #config: FlutterwaveConfig;

  constructor(config: FlutterwaveConfig) {
    super();
    this.#config = config;
    if (!config?.secretKey) throw new ConfigError('Flutterwave adapter requires `secretKey`', 'flutterwave');
    this.http = new HttpClient({
      provider: 'flutterwave',
      baseUrl: config.baseUrl ?? 'https://api.flutterwave.com/v3',
      authHeaders: () => ({ Authorization: `Bearer ${config.secretKey}` }),
      fetch: config.fetch,
      timeoutMs: config.timeoutMs,
    });
  }

  /** True when configured with a test secret key. */
  get isTestMode(): boolean {
    return this.#config.secretKey.startsWith('FLWSECK_TEST');
  }

  health() {
    return this.timeHealth(() => this.http.get('/banks/NG'));
  }

  async createPaymentIntent(pi: PaymentIntent): Promise<ProviderIntentRef> {
    const opts = pi.providerOptions ?? {};
    const txRef = pi.reference ?? `finx-${crypto.randomUUID()}`;
    const res = await this.call(() =>
      this.http.post('/payments', {
        body: {
          tx_ref: txRef,
          amount: minorToDecimalString(pi.amount, pi.currency),
          currency: pi.currency.toUpperCase(),
          redirect_url: requireField(opts.redirectUrl ?? this.#config.redirectUrl, 'Flutterwave checkout needs a redirect URL (providerOptions.redirectUrl or config.redirectUrl)', ConfigError),
          payment_options: opts.paymentOptions,
          customer: {
            email: requireField(pi.customer?.email, 'Flutterwave checkout needs customer.email', ConfigError),
            name: pi.customer?.name,
            phonenumber: opts.phoneNumber,
          },
          customizations: opts.customizations ?? (pi.description ? { description: pi.description } : undefined),
          meta: pi.metadata,
          subaccounts: opts.subaccounts,
          payment_plan: opts.paymentPlan,
        },
      }),
    );
    const now = nowIso();
    return {
      id: txRef,
      providerId: txRef,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      nextAction: { type: 'redirect', url: res.data?.link },
      raw: res,
    };
  }

  /**
   * Verifies a payment by tx_ref. If `expected` is given, a payment for a different amount or
   * currency is reported as failed, so you never give value for an underpayment.
   */
  async confirmPaymentIntent(id: string, expected?: { amount?: number; currency?: string }): Promise<ProviderIntentRef> {
    const res = await this.call(() => this.http.get('/transactions/verify_by_reference', { query: { tx_ref: id } }));
    const tx = res.data ?? {};
    let status: ProviderIntentRef['status'] = tx.status === 'successful' ? 'completed' : tx.status === 'failed' ? 'failed' : 'pending';

    if (status === 'completed' && expected) {
      const currency = String(tx.currency ?? '').toUpperCase();
      const paidMinor = tx.amount !== undefined ? decimalToMinor(tx.amount, currency || 'NGN') : undefined;
      if (expected.currency && expected.currency.toUpperCase() !== currency) status = 'failed';
      if (expected.amount !== undefined && (paidMinor === undefined || paidMinor < expected.amount)) status = 'failed';
    }

    return {
      id,
      providerId: tx.id !== undefined ? String(tx.id) : id,
      status,
      createdAt: tx.created_at ?? nowIso(),
      updatedAt: nowIso(),
      raw: res,
    };
  }

  /**
   * Refunds a transaction. `paymentId` is Flutterwave's numeric transaction id (the `providerId`
   * from confirmPaymentIntent). Omit `amountMinor` for a full refund; for a partial refund pass the
   * amount and, if the payment was not in NGN, its currency.
   */
  async refund(paymentId: string, amountMinor?: number, currency = 'NGN'): Promise<RefundRef> {
    const res = await this.call(() =>
      this.http.post(`/transactions/${encodeURIComponent(paymentId)}/refund`, {
        body: amountMinor !== undefined ? { amount: minorToDecimalString(amountMinor, currency) } : {},
      }),
    );
    const data = res.data ?? {};
    return {
      id: String(data.id ?? ''),
      transactionId: paymentId,
      amount: amountMinor ?? (data.amount_refunded !== undefined ? decimalToMinor(data.amount_refunded, data.currency ?? currency) : 0),
    };
  }

  /**
   * Sends a transfer. For banks set `beneficiary.bank.bankCode` (e.g. "044") and `accountNumber`;
   * for mobile money use the wallet code (e.g. "MPS") and the phone number. Anything else
   * Flutterwave needs for a corridor (e.g. `meta` for USD/GBP/EUR) goes in `providerOptions.transfer`.
   * `reference` is required and is Flutterwave's duplicate guard, so reuse it when retrying.
   */
  async createPayout(tx: PayoutRequest): Promise<PayoutRef> {
    const opts = tx.providerOptions ?? {};
    const reference = requireField(tx.reference, 'Flutterwave payouts need a `reference`. Reuse the same one when retrying so the money is never sent twice', ConfigError);
    const bank = tx.beneficiary?.bank;
    const res = await this.call(() =>
      this.http.post('/transfers', {
        // providerOptions.transfer can add corridor fields but never replace the amount,
        // destination or reference checked here.
        body: withExtras(opts.transfer, {
          account_bank: requireField(bank?.bankCode, 'Flutterwave payouts need beneficiary.bank.bankCode', ConfigError),
          account_number: requireField(bank?.accountNumber, 'Flutterwave payouts need beneficiary.bank.accountNumber', ConfigError),
          amount: Number(minorToDecimalString(tx.amount, tx.currency)),
          currency: tx.currency.toUpperCase(),
          debit_currency: opts.debitCurrency,
          narration: tx.narration ?? reference,
          reference,
          beneficiary_name: tx.beneficiary?.name,
          callback_url: opts.callbackUrl,
          meta: opts.meta,
        }),
      }),
    );
    return this.toPayoutRef(res.data ?? {}, reference, res);
  }

  async getPayout(id: string): Promise<PayoutRef> {
    const res = await this.call(() => this.http.get(`/transfers/${encodeURIComponent(id)}`));
    return this.toPayoutRef(res.data ?? {}, undefined, res);
  }

  /**
   * Creates a virtual account. `providerOptions.email` is required; static accounts
   * (`providerOptions.isPermanent: true`) also need `providerOptions.bvn`.
   * Dynamic accounts expect a one-off `providerOptions.amount` in minor units.
   * The returned id is Flutterwave's `order_ref`, which closeVA uses.
   */
  async createVA(req: VARequest): Promise<VARef> {
    const opts = req.providerOptions ?? {};
    const currency = (req.currency ?? 'NGN').toUpperCase();
    const [firstname, ...rest] = (req.name ?? '').trim().split(/\s+/);
    const res = await this.call(() =>
      this.http.post('/virtual-account-numbers', {
        body: {
          email: requireField(opts.email, 'Flutterwave virtual accounts need providerOptions.email', ConfigError),
          currency,
          tx_ref: opts.txRef ?? `finx-va-${crypto.randomUUID()}`,
          is_permanent: opts.isPermanent ?? false,
          bvn: opts.bvn,
          nin: opts.nin,
          amount: opts.amount !== undefined ? Number(minorToDecimalString(opts.amount, currency)) : undefined,
          firstname: firstname || undefined,
          lastname: rest.join(' ') || undefined,
          phonenumber: opts.phoneNumber,
          narration: opts.narration ?? req.name,
        },
      }),
    );
    const d = res.data ?? {};
    return {
      id: d.order_ref,
      virtualAccountId: d.account_number,
      status: d.account_status === 'inactive' ? 'inactive' : 'active',
      currency,
      accountNumber: d.account_number,
      bankName: d.bank_name,
      createdAt: toIso(d.created_at),
      updatedAt: toIso(d.created_at),
      raw: res,
    };
  }

  async closeVA(id: string): Promise<void> {
    await this.call(() => this.http.post(`/virtual-account-numbers/${encodeURIComponent(id)}`, { body: { status: 'inactive' } }));
  }

  /**
   * Flutterwave sends the secret hash you configured in the `verif-hash` header (documented).
   * Some accounts also receive `flutterwave-signature`, a base64 HMAC-SHA256 of the raw body keyed
   * with the same secret; that is accepted too. Both checks need the secret, so neither can be forged.
   */
  verifyWebhook(sigHeader: string, payload: string, headers?: WebhookHeaders): boolean {
    const secret = this.#config.webhookSecretHash;
    if (!secret) throw new ConfigError('Set webhookSecretHash to verify Flutterwave webhooks', 'flutterwave');

    const hash = sigHeader || header(headers, 'verif-hash');
    if (hash && timingSafeEqualStr(secret, hash.trim())) return true;

    const signature = header(headers, 'flutterwave-signature');
    if (signature) {
      const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64');
      return timingSafeEqualStr(expected, signature.trim());
    }
    return false;
  }

  mapWebhook(event: any): CoreEvent {
    const type: string = event?.event ?? event?.['event.type'] ?? 'unknown';
    const data = event?.data ?? {};
    const currency = String(data.currency ?? 'NGN').toUpperCase();
    const amount = data.amount !== undefined ? decimalToMinor(data.amount, currency) : undefined;
    const base = { id: data.id !== undefined ? String(data.id) : undefined, provider: 'flutterwave', raw: event };

    if (type === 'charge.completed') {
      const status = String(data.status ?? '').toLowerCase();
      return {
        ...base,
        type: status === 'successful' ? 'events.payment.succeeded' : status === 'failed' ? 'events.payment.failed' : 'events.payment.pending',
        data: {
          payment_id: data.id,
          reference: data.tx_ref,
          amount,
          currency,
          payment_type: data.payment_type,
          customer_email: data.customer?.email,
        },
      };
    }

    if (type === 'transfer.completed') {
      const status = mapTransferStatus(data.status);
      return {
        ...base,
        type: status === 'completed' ? 'events.payout.completed' : status === 'failed' ? 'events.payout.failed' : 'events.payout.pending',
        data: { payout_id: data.id, reference: data.reference, amount, currency, reason: data.complete_message },
      };
    }

    return { ...base, type: `events.flutterwave.${type}`, data };
  }

  /** Flutterwave sometimes answers 200 with `status: "error"`; treat that as a failure too. */
  private async call(fn: () => Promise<any>): Promise<any> {
    const res = await fn();
    if (res && typeof res === 'object' && res.status === 'error') {
      throw new ProviderError('flutterwave', 200, res, `flutterwave request failed: ${res.message ?? 'unknown error'}`);
    }
    return res;
  }

  private toPayoutRef(t: any, reference: string | undefined, raw: unknown): PayoutRef {
    return {
      id: t.id !== undefined ? String(t.id) : '',
      transactionId: t.reference ?? reference ?? String(t.id ?? ''),
      status: mapTransferStatus(t.status),
      raw,
    };
  }
}

export function mapTransferStatus(status: string | undefined): PayoutStatus {
  switch (String(status ?? '').toUpperCase()) {
    case 'SUCCESSFUL':
      return 'completed';
    case 'FAILED':
      return 'failed';
    case 'PENDING':
      return 'processing';
    default:
      return 'pending'; // NEW and anything unknown
  }
}

function toIso(value: string | undefined): string {
  if (!value) return nowIso();
  const d = new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? nowIso() : d.toISOString();
}
