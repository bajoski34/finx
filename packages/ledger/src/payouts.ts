import { CoreEvent } from '@finxjs/core-domain';
import { LedgerError } from './errors';
import { Ledger } from './ledger';
import { Amount } from './types';

export interface PayoutLedgerOptions {
  /** The account payouts leave from at the provider, per currency (usually an asset, your float). */
  floatAccount: (currency: string) => string;
  /** Where fees are credited, per currency (a revenue account). Needed only if you charge fees. */
  feeAccount?: (currency: string) => string;
  /** Give the fee back to the customer if a completed payout is later returned. Default false. */
  refundFeeOnReversal?: boolean;
  /**
   * Finds the payout reference in a webhook event. Default: `data.reference`, which every Finx
   * adapter fills with the reference you passed to createPayout.
   */
  referenceFromEvent?: (event: CoreEvent) => string | undefined;
}

export interface ReservePayoutInput {
  /** The same reference you pass to `adapter.createPayout`. */
  reference: string;
  /** The account the money comes out of, e.g. the customer's wallet (a liability with noOverdraft). */
  fromAccountId: string;
  amount: Amount;
  currency: string;
  /** Your fee, taken from the same account and credited to `feeAccount`. */
  fee?: Amount;
  /** Fee legs to other accounts, e.g. a split between you and a partner (from @finxjs/pricing). */
  fees?: Array<{ accountId: string; amount: Amount }>;
  metadata?: Record<string, unknown>;
}

export type SettleOutcome =
  | { action: 'posted' | 'voided' | 'reversed'; reference: string }
  /** A completion for a payout whose money was already released: it may have been paid with money the ledger gave back. Nothing is booked; a person must reconcile it. */
  | { action: 'conflict'; reason: 'completed_after_release'; reference: string }
  | { action: 'ignored'; reason: 'not_a_payout_event' | 'no_reference' | 'unknown_payout'; reference?: string };

const COMPLETED = new Set(['events.payout.completed', 'events.transfer.completed']);
// A reversal settles like a failure: a reserved payout is released, a committed one is reversed.
// The events.transfer.* names are kept for events recorded by Finx 0.4 and earlier.
const FAILED = new Set(['events.payout.failed', 'events.payout.cancelled', 'events.payout.reversed', 'events.transfer.failed']);

const entryId = (reference: string) => `payout:${reference}`;

/**
 * Keeps the ledger in step with a payout's life:
 *
 * 1. `reserve()` before calling `adapter.createPayout()`: the amount (and fee) is held, so the
 *    wallet cannot be spent twice while the payout is in flight.
 * 2. `settle(event)` from your webhook handler: completed posts the reservation, failed voids it,
 *    and a payout returned after completing is reversed with a new entry.
 *
 * If createPayout fails with a ConfigError or a 4xx ProviderError, nothing was sent: call
 * `release()`. If it times out, keep the reservation and wait for the webhook or `getPayout`.
 */
export class PayoutLedger {
  constructor(
    private readonly ledger: Ledger,
    private readonly options: PayoutLedgerOptions,
  ) {}

  async reserve(input: ReservePayoutInput): Promise<void> {
    const currency = input.currency.toUpperCase();
    const legs = [{ debit: input.fromAccountId, credit: this.options.floatAccount(currency), amount: input.amount, code: 1 }];
    if (input.fee !== undefined && BigInt(input.fee) > 0n) {
      if (!this.options.feeAccount) throw new LedgerError('invalid_input', 'set feeAccount to charge payout fees', input.reference);
      legs.push({ debit: input.fromAccountId, credit: this.options.feeAccount(currency), amount: input.fee, code: 2 });
    }
    for (const f of input.fees ?? []) {
      if (BigInt(f.amount) > 0n) legs.push({ debit: input.fromAccountId, credit: f.accountId, amount: f.amount, code: 2 });
    }
    await this.ledger.reserve({ id: entryId(input.reference), legs, metadata: { reference: input.reference, ...input.metadata } });
  }

  /** Give the reservation back, e.g. when the provider rejected the payout outright. */
  release(reference: string): Promise<void> {
    return this.ledger.release(entryId(reference));
  }

  async settle(event: CoreEvent): Promise<SettleOutcome> {
    const completed = COMPLETED.has(event.type);
    const failed = FAILED.has(event.type);
    if (!completed && !failed) return { action: 'ignored', reason: 'not_a_payout_event' };

    const reference = (this.options.referenceFromEvent ?? ((e) => e.data?.reference))(event);
    if (!reference) return { action: 'ignored', reason: 'no_reference' };

    const entry = await this.ledger.getEntry(entryId(reference));
    if (!entry) return { action: 'ignored', reason: 'unknown_payout', reference };

    if (completed) {
      if (entry.status === 'released' || entry.status === 'expired') return { action: 'conflict', reason: 'completed_after_release', reference };
      await this.ledger.commit(entry.id);
      return { action: 'posted', reference };
    }

    if (entry.status === 'committed') {
      // The provider returned money after reporting success: put it back where it came from.
      const legs = entry.legs
        .filter((l) => l.code === 1 || this.options.refundFeeOnReversal)
        .map((l) => ({ debit: l.creditAccountId, credit: l.debitAccountId, amount: l.amount, code: l.code === 1 ? 3 : 4 }));
      await this.ledger.record({ id: `${entry.id}:reversal`, legs, metadata: { reference, reversalOf: entry.id } });
      return { action: 'reversed', reference };
    }

    await this.ledger.release(entry.id);
    return { action: 'voided', reference };
  }
}
