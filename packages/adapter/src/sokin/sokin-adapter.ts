import { CoreEvent, PayoutRef, PayoutRequest, PayoutStatus, WebhookHeaders } from '@finxjs/core-domain';
import { BaseAdapter } from '../common/base-adapter';
import { ConfigError, ProviderError } from '../common/errors';
import { FetchLike, HttpClient } from '../common/http';
import { assertSecureUrl, header, minorToDecimalString, requireField, timingSafeEqualStr, unwrap } from '../common/utils';
import { sokinManifest } from './manifest';

export interface SokinConfig {
  clientId: string;
  clientSecret: string;
  audience?: string;
  environment?: 'uat' | 'production';
  baseUrl?: string;
  authUrl?: string;
  apiVersion?: string;
  webhookAuthKey?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

const UAT = {
  baseUrl: 'https://api.uat.sokin.com',
  authUrl: 'https://uat-sokin.uk.auth0.com/oauth/token',
};

/**
 * Sokin Embedded API adapter (preview).
 *
 * - Payout -> a Payment Instruction Request from a Corporate Currency Account to a saved beneficiary.
 *   `sourceAccountId` is the corporate currency account reference, `beneficiary.id` the beneficiary
 *   reference, and `providerOptions.purposeOfPayment` is required by Sokin.
 * - Sokin's accounts are created during corporate onboarding, so createVA is not exposed here.
 *
 * Sokin has not published production URLs, so production needs baseUrl and authUrl in config.
 */
export class SokinAdapter extends BaseAdapter {
  readonly manifest = sokinManifest;
  private readonly http: HttpClient;
  private readonly fetchImpl: FetchLike;
  private readonly authUrl: string;
  #token?: { value: string; expiresAt: number };

  // A JS private field, so the secret never shows up in console.log, util.inspect or JSON.stringify.
  readonly #config: SokinConfig;

  constructor(config: SokinConfig) {
    super();
    this.#config = config;
    if (!config?.clientId || !config?.clientSecret) {
      throw new ConfigError('Sokin adapter requires `clientId` and `clientSecret`', 'sokin');
    }
    const env = config.environment ?? 'uat';
    if (env === 'production' && (!config.baseUrl || !config.authUrl)) {
      throw new ConfigError('Sokin production needs `baseUrl` and `authUrl` from your Sokin account manager', 'sokin');
    }
    this.authUrl = config.authUrl ?? UAT.authUrl;
    assertSecureUrl(this.authUrl, 'sokin');
    this.fetchImpl = config.fetch ?? (globalThis as any).fetch;
    this.http = new HttpClient({
      provider: 'sokin',
      baseUrl: config.baseUrl ?? UAT.baseUrl,
      authHeaders: async () => ({ Authorization: `Bearer ${await this.accessToken()}` }),
      defaultHeaders: { 'x-api-version': config.apiVersion ?? '2025-12-01' },
      fetch: config.fetch,
      timeoutMs: config.timeoutMs,
    });
  }

  /** Fetching a token proves both the auth host and your credentials work. */
  health() {
    return this.timeHealth(() => {
      this.#token = undefined;
      return this.accessToken();
    });
  }

  async createPayout(tx: PayoutRequest): Promise<PayoutRef> {
    const opts = tx.providerOptions ?? {};
    const reference = requireField(tx.reference, 'Sokin payouts need a `reference`. Reuse the same one when retrying so the money is never sent twice', ConfigError);
    const res = await this.http.post('/instruction-requests/payment', {
      body: {
        corporateCurrencyAccount: requireField(tx.sourceAccountId, 'Sokin payouts need sourceAccountId (corporate currency account reference)', ConfigError),
        beneficiaryReference: requireField(tx.beneficiary?.id, 'Sokin payouts need beneficiary.id (a saved Sokin beneficiary reference)', ConfigError),
        purposeOfPayment: requireField(opts.purposeOfPayment, 'Sokin payouts need providerOptions.purposeOfPayment', ConfigError),
        // Sokin takes major units.
        amount: Number(minorToDecimalString(tx.amount, tx.currency)),
        amountIsFeesInclusive: opts.amountIsFeesInclusive ?? false,
        senderReference: tx.narration ?? '',
        idempotencyKey: reference,
        resellerFee: opts.resellerFee,
      },
    });
    const data = unwrap(res);
    const id = data?.externalReference ?? data?.external_reference;
    return { id, transactionId: reference, status: 'pending', raw: res };
  }

  /**
   * Looks up the instruction request, then the instruction it produced (which carries the status).
   */
  async getPayout(id: string): Promise<PayoutRef> {
    const request = unwrap(await this.http.get(`/instruction-requests/${encodeURIComponent(id)}`));
    const instructionRef: string | undefined = request?.created_instruction_reference;
    if (!instructionRef) {
      return { id, transactionId: request?.idempotencyKey ?? id, status: mapSokinStatus(request?.status), raw: request };
    }
    const instruction = unwrap(await this.http.get(`/instructions/${encodeURIComponent(instructionRef)}`));
    return { id, transactionId: instructionRef, status: mapSokinStatus(instruction?.status), raw: { request, instruction } };
  }

  createVA(): Promise<never> {
    return this.unsupported('createVA', 'Sokin corporate currency accounts are issued during onboarding');
  }

  /**
   * Sokin authenticates webhooks by echoing the `auth_key` you set on the subscription in the
   * `x-api-key` header. Pass that header value as `sigHeader` (or pass all headers).
   */
  verifyWebhook(sigHeader: string, _payload: string, headers?: WebhookHeaders): boolean {
    const key = this.#config.webhookAuthKey;
    if (!key) throw new ConfigError('Set webhookAuthKey to verify Sokin webhooks', 'sokin');
    const received = sigHeader || header(headers, 'x-api-key');
    return Boolean(received) && timingSafeEqualStr(key, received!);
  }

  /**
   * Sokin's instruction events carry Sokin's own ids, not the reference you sent (it goes to Sokin as
   * `idempotencyKey`), and Sokin's docs don't yet describe a field that echoes it. So these events have
   * no `data.reference`: the router and ledger can't match them, and safely ignore them. Sokin payouts
   * are settled by `PayoutRouter.sweep()`, which looks each one up with `getPayout`.
   */
  mapWebhook(event: any): CoreEvent {
    const type: string = event?.notificationType ?? event?.eventType ?? event?.type ?? 'unknown';
    const base = { id: event?.id ?? event?.notificationId, provider: 'sokin', raw: event };
    const t = type.toLowerCase();

    if (t.includes('instruction') && t.includes('processed')) {
      return { ...base, type: 'events.payout.completed', data: { payout_id: event.instruction_reference } };
    }
    if (t.includes('instruction') && t.includes('reject')) {
      return { ...base, type: 'events.payout.failed', data: { payout_id: event.instruction_reference ?? event.instruction_request_reference, reason: event.reason } };
    }
    if (t.includes('fundingreceived') || t.includes('funding_received') || t.includes('funding.received')) {
      return {
        ...base,
        type: 'events.virtual_account.credit',
        data: { virtual_account_id: event.corporate_currency_account ?? event.corporateCurrencyAccount, amount: event.amount, currency: event.currency },
      };
    }
    return { ...base, type: `events.sokin.${type}`, data: event };
  }

  private async accessToken(): Promise<string> {
    if (this.#token && this.#token.expiresAt > Date.now() + 30_000) return this.#token.value;
    if (!this.fetchImpl) throw new Error('No fetch implementation found. Use Node 18+ or pass `fetch`.');
    const res = await this.fetchImpl(this.authUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: this.#config.clientId,
        client_secret: this.#config.clientSecret,
        audience: this.#config.audience,
        grant_type: 'client_credentials',
      }),
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!res.ok || !body?.access_token) {
      throw new ProviderError('sokin', res.status, body, `Sokin token request failed with HTTP ${res.status}`);
    }
    const ttlSeconds = Number(body.expires_in) || 3600;
    this.#token = { value: body.access_token, expiresAt: Date.now() + ttlSeconds * 1000 };
    return this.#token.value;
  }
}

export function mapSokinStatus(status: string | undefined): PayoutStatus {
  const s = (status ?? '').toLowerCase();
  if (['processed', 'completed', 'complete', 'settled', 'paid'].includes(s)) return 'completed';
  if (['rejected', 'failed', 'declined'].includes(s)) return 'failed';
  if (['cancelled', 'canceled'].includes(s)) return 'cancelled';
  if (['processing', 'in_progress', 'inprogress', 'submitted'].includes(s)) return 'processing';
  return 'pending';
}
