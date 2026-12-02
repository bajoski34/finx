import * as crypto from 'node:crypto';
import { Beneficiary, CoreEvent, PAYOUT_EVENTS, PayoutRequest } from '@finxjs/core-domain';
import { Ledger, LedgerError, PayoutLedger } from '@finxjs/ledger';
import { PayoutRouter, PayoutRouteResult, RoutingError, SweepResult } from '@finxjs/orchestration';
import { Pricing, PricingError, Quote, payoutReservation, signQuote, verifyQuote } from '@finxjs/pricing';
import { PayoutRecord, PayoutRecordStore, PayoutState } from './stores/payouts';

/** An error with an HTTP status and a stable code clients can branch on. */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface CreatePayoutInput {
  reference: string;
  account_id: string;
  amount: number;
  currency: string;
  beneficiary: ApiBeneficiary;
  narration?: string;
  /** A signed quote from POST /v1/quotes. Its fees are charged and its amounts used. */
  quote?: string;
}

/** The beneficiary as the API takes it (snake_case). */
export interface ApiBeneficiary {
  id?: string;
  name?: string;
  type?: 'individual' | 'business';
  email?: string;
  country?: string;
  bank?: { account_number?: string; sort_code?: string; iban?: string; swift_bic?: string; routing_number?: string; bank_code?: string; bank_name?: string };
  wallet?: { address: string; network: string };
}

function toBeneficiary(b: ApiBeneficiary): Beneficiary {
  const { bank, ...other } = b;
  const rest = { ...other, ...(other.country ? { country: other.country.toUpperCase() } : {}) };
  if (!bank) return rest;
  const out: Beneficiary['bank'] = {};
  if (bank.account_number !== undefined) out.accountNumber = bank.account_number;
  if (bank.sort_code !== undefined) out.sortCode = bank.sort_code;
  if (bank.iban !== undefined) out.iban = bank.iban;
  if (bank.swift_bic !== undefined) out.swiftBic = bank.swift_bic;
  if (bank.routing_number !== undefined) out.routingNumber = bank.routing_number;
  if (bank.bank_code !== undefined) out.bankCode = bank.bank_code;
  if (bank.bank_name !== undefined) out.bankName = bank.bank_name;
  return { ...rest, bank: out };
}

export interface GatewayDeps {
  ledger: Ledger;
  payouts: PayoutLedger;
  router: PayoutRouter;
  records: PayoutRecordStore;
  pricing?: Pricing;
  /** Secret for signing quotes, at least 32 bytes. Required with `pricing`. */
  quoteSecret?: string;
  now?: () => Date;
}

export const walletId = (orgId: string, accountId: string) => `org:${orgId}:${accountId}`;
export const floatId = (currency: string) => `float:${currency}`;
export const feeId = (account: string, currency: string) => `fees:${account}:${currency}`;
const payoutId = (orgId: string, reference: string) => `${orgId}_${reference}`;

const num = (v: bigint): number => {
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) throw new ApiError(500, 'amount_too_large', 'amount does not fit in a JSON number');
  return Number(v);
};

/** Everything the HTTP layer does, minus HTTP, so it can be tested and reused by workers. */
export class GatewayService {
  constructor(private readonly d: GatewayDeps) {}

  // ---------- accounts ----------

  async openAccount(orgId: string, accountId: string, currency: string) {
    try {
      await this.d.ledger.openAccounts([{ id: walletId(orgId, accountId), currency, type: 'liability', noOverdraft: true }]);
    } catch (e) {
      if (e instanceof LedgerError && e.code === 'exists_with_different_fields') throw new ApiError(409, 'account_exists', `account ${accountId} already exists with a different currency`);
      throw e;
    }
    return this.balance(orgId, accountId);
  }

  async balance(orgId: string, accountId: string) {
    const account = await this.d.ledger.getAccount(walletId(orgId, accountId));
    if (!account) throw new ApiError(404, 'account_not_found', `no account ${accountId}`);
    const b = await this.d.ledger.balance(account.id);
    return { id: accountId, currency: account.currency, posted: num(b.posted), available: num(b.available), pending_out: num(b.posted - b.available) };
  }

  /** Credit an account from the float, e.g. after a collection settles. Idempotent per reference. */
  async fund(orgId: string, accountId: string, amount: number, reference: string) {
    const account = await this.d.ledger.getAccount(walletId(orgId, accountId));
    if (!account) throw new ApiError(404, 'account_not_found', `no account ${accountId}`);
    await this.ensureAccounts([{ id: floatId(account.currency), currency: account.currency, type: 'asset' }]);
    try {
      await this.d.ledger.record({ id: `funding:${orgId}:${reference}`, legs: [{ debit: floatId(account.currency), credit: account.id, amount }], metadata: { orgId, reference } });
    } catch (e) {
      if (e instanceof LedgerError && e.code === 'exists_with_different_fields') throw new ApiError(409, 'reference_reused', `funding reference ${reference} was used with a different amount`);
      throw e;
    }
    return this.balance(orgId, accountId);
  }

  // ---------- quotes ----------

  quote(orgId: string, input: { amount: number; currency: string; rail?: string; country?: string }) {
    if (!this.d.pricing || !this.d.quoteSecret) throw new ApiError(501, 'pricing_not_configured', 'this gateway has no pricing configured');
    let q: Quote;
    try {
      q = this.d.pricing.quote({ kind: 'payout', amount: input.amount, currency: input.currency, rail: input.rail, country: input.country, merchantId: orgId });
    } catch (e) {
      if (e instanceof PricingError) throw new ApiError(422, e.code, e.message);
      throw e;
    }
    return {
      id: q.id,
      amount: num(q.amount),
      currency: q.currency,
      fee: num(q.senderFees),
      debit_amount: num(q.debitAmount),
      net_amount: num(q.netAmount),
      expires_at: q.expiresAt,
      token: signQuote(q, this.d.quoteSecret),
    };
  }

  // ---------- payouts ----------

  async createPayout(orgId: string, input: CreatePayoutInput) {
    const id = payoutId(orgId, input.reference);
    const currency = input.currency.toUpperCase();
    const requestHash = hash({ ...input, currency });
    const existing = await this.d.records.get(id);
    if (existing && existing.requestHash !== requestHash) throw new ApiError(409, 'reference_reused', `reference ${input.reference} was used for a different payout`);
    // Finished or in a provider's hands: report, never resend. "reserving" and "declined" carry on.
    if (existing && existing.state !== 'reserving' && existing.state !== 'declined') return this.view(existing);

    const account = await this.d.ledger.getAccount(walletId(orgId, input.account_id));
    if (!account) throw new ApiError(404, 'account_not_found', `no account ${input.account_id}`);
    if (account.currency !== currency) throw new ApiError(422, 'currency_mismatch', `account ${input.account_id} holds ${account.currency}, not ${currency}`);

    const reservation = this.reservation(orgId, id, input, currency, account.id);
    const request: PayoutRequest = { reference: id, amount: num(reservation.amount), currency, beneficiary: toBeneficiary(input.beneficiary), ...(input.narration ? { narration: input.narration } : {}) };

    const now = this.now().toISOString();
    if (!existing) {
      const created = await this.d.records.create({
        id,
        orgId,
        reference: input.reference,
        accountId: input.account_id,
        amount: String(input.amount),
        currency,
        fee: String(reservation.fees.reduce((s, f) => s + f.amount, 0n)),
        ...(reservation.quoteId ? { quoteId: reservation.quoteId } : {}),
        requestHash,
        request,
        state: 'reserving',
        createdAt: now,
        updatedAt: now,
      });
      if (!created) throw new ApiError(409, 'in_progress', `payout ${input.reference} is being created by another request`);
    }

    await this.ensureAccounts([
      { id: floatId(currency), currency, type: 'asset' },
      ...reservation.fees.map((f) => ({ id: f.accountId, currency, type: 'revenue' as const })),
    ]);
    try {
      await this.d.payouts.reserve({ reference: id, fromAccountId: account.id, amount: reservation.amount, currency, fees: reservation.fees, metadata: { orgId, reference: input.reference } });
    } catch (e) {
      if (e instanceof LedgerError && e.code === 'insufficient_funds') {
        await this.d.records.update(id, { state: 'declined', reason: 'insufficient_funds' }, this.now());
        throw new ApiError(422, 'insufficient_funds', `account ${input.account_id} has insufficient available funds`);
      }
      throw e;
    }

    let routed: PayoutRouteResult;
    try {
      routed = await this.d.router.payout(request);
    } catch (e) {
      if (e instanceof RoutingError && e.code === 'in_progress') throw new ApiError(409, 'in_progress', 'this payout is being routed by another request');
      throw e;
    }
    return this.view(await this.afterRouting(id, routed));
  }

  async getPayout(orgId: string, reference: string) {
    const record = await this.d.records.get(payoutId(orgId, reference));
    if (!record || record.orgId !== orgId) throw new ApiError(404, 'payout_not_found', `no payout ${reference}`);
    return this.view(record, true);
  }

  /**
   * A final payout event, from a webhook or the sweep. Records it, reroutes a failure when another
   * provider can take it, and otherwise settles the ledger. Safe to receive more than once.
   */
  async handlePayoutEvent(event: CoreEvent & { provider?: string }): Promise<{ action: string; reference?: string }> {
    const id: string | undefined = event.data?.reference;
    if (!id) return { action: 'ignored' };
    const record = await this.d.records.get(id);
    const seen = await this.d.router.observe(event);

    // A success after a confirmed failure: possibly paid twice, or paid with money already released.
    // Book nothing; hold the payout for a person.
    if (seen.conflict) {
      if (record) await this.d.records.update(id, { state: 'conflict', reason: 'provider_reported_success_after_failure' }, this.now());
      return { action: 'conflict', reference: id };
    }

    // Not paid (failed or cancelled), and another provider can take it: keep the money held and resend.
    // Never for a reversal: that money went out once already.
    if ((event.type === PAYOUT_EVENTS.failed || event.type === PAYOUT_EVENTS.cancelled) && seen.canReroute && record) {
      const routed = await this.d.router.payout(record.request);
      if (routed.status !== 'not_sent') {
        await this.afterRouting(id, routed);
        return { action: 'rerouted', reference: id };
      }
    }
    const settled = await this.d.payouts.settle({ ...event, data: { ...event.data, reference: id } });
    // Book what really happened, but a payout under review stays under review.
    if (record && settled.action !== 'ignored' && record.state !== 'conflict') {
      const state: PayoutState =
        settled.action === 'conflict' ? 'conflict'
        : settled.action === 'posted' ? 'completed'
        : settled.action === 'reversed' || event.type === PAYOUT_EVENTS.reversed ? 'reversed'
        : 'failed';
      await this.d.records.update(id, { state, ...(event.provider ? { provider: event.provider } : {}) }, this.now());
    }
    return { action: settled.action, reference: id };
  }

  /** Ask providers about payouts in flight too long, and act on what they say. */
  async sweep(options?: Parameters<PayoutRouter['sweep']>[0]): Promise<SweepResult[]> {
    const results = await this.d.router.sweep(options);
    for (const r of results) if (r.event) await this.handlePayoutEvent(r.event);
    return results;
  }

  /**
   * Check payouts completed in the last `withinMs` for returns the provider never sent a webhook
   * for, and book each one. Pages through everything, `pageSize` at a time.
   */
  async monitorSettled(options: { withinMs?: number; pageSize?: number } = {}): Promise<{ checked: number; reversed: number; needsAttention: number }> {
    const counts = { checked: 0, reversed: 0, needsAttention: 0 };
    let cursor: string | undefined;
    do {
      const page = await this.d.router.monitorSettled({ withinMs: options.withinMs, limit: options.pageSize ?? 200, cursor });
      for (const r of page.results) {
        counts.checked++;
        if (r.event) {
          await this.handlePayoutEvent(r.event);
          counts.reversed++;
        } else if (r.outcome !== 'still_completed') counts.needsAttention++;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return counts;
  }

  private async afterRouting(id: string, routed: PayoutRouteResult): Promise<PayoutRecord> {
    let state: PayoutState;
    let reason: string | undefined;
    if (routed.status === 'not_sent') {
      await this.d.payouts.release(id);
      state = 'not_sent';
      reason = routed.attempts.length ? 'all_providers_refused' : 'no_route';
    } else if (routed.status === 'completed') {
      await this.d.payouts.settle({ type: 'events.payout.completed', provider: routed.provider, data: { reference: id } });
      state = 'completed';
    } else {
      state = routed.status;
    }
    const provider = routed.status === 'not_sent' ? undefined : routed.provider;
    return (await this.d.records.update(id, { state, ...(provider ? { provider } : {}), ...(reason ? { reason } : {}) }, this.now()))!;
  }

  private reservation(orgId: string, id: string, input: CreatePayoutInput, currency: string, fromAccountId: string) {
    if (!input.quote) return { amount: BigInt(input.amount), fees: [] as { accountId: string; amount: bigint }[], quoteId: undefined as string | undefined };
    if (!this.d.quoteSecret) throw new ApiError(422, 'quote_not_supported', 'this gateway does not issue quotes');
    let q: Quote;
    try {
      q = verifyQuote(input.quote, this.d.quoteSecret, this.now().getTime());
    } catch (e) {
      if (e instanceof PricingError) throw new ApiError(422, e.code, e.message);
      throw e;
    }
    if (q.kind !== 'payout' || q.merchantId !== orgId || q.currency !== currency || q.amount !== BigInt(input.amount)) {
      throw new ApiError(422, 'quote_mismatch', 'the quote was issued for a different payout');
    }
    const r = payoutReservation(q, { reference: id, fromAccountId, feeAccount: feeId });
    return { amount: r.amount, fees: r.fees, quoteId: q.id };
  }

  private async ensureAccounts(accounts: { id: string; currency: string; type: 'asset' | 'revenue' }[]) {
    const missing = [];
    for (const a of accounts) if (!(await this.d.ledger.getAccount(a.id))) missing.push(a);
    if (missing.length) await this.d.ledger.openAccounts(missing);
  }

  private async view(r: PayoutRecord, withAttempts = false) {
    const out: Record<string, unknown> = {
      reference: r.reference,
      account_id: r.accountId,
      amount: Number(r.amount),
      currency: r.currency,
      fee: Number(r.fee),
      status: r.state === 'reserving' ? 'processing' : r.state,
      ...(r.provider ? { provider: r.provider } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.quoteId ? { quote_id: r.quoteId } : {}),
      created_at: r.createdAt,
      updated_at: r.updatedAt,
    };
    if (withAttempts) {
      const route = await this.d.router.getRecord(r.id);
      // Providers and outcomes only: provider error text can carry details that aren't the client's.
      out['attempts'] = (route?.attempts ?? []).map((a) => ({ provider: a.provider, outcome: a.outcome, at: a.at }));
    }
    return out;
  }

  private now(): Date {
    return (this.d.now ?? (() => new Date()))();
  }
}

function hash(v: unknown): string {
  return crypto.createHash('sha256').update(canonical(v)).digest('hex');
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`;
}
