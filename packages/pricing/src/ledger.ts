import { PricingError } from './errors';
import { Quote } from './types';

/** The shape `PayoutLedger.reserve` from @finxjs/ledger accepts. Kept structural so neither package depends on the other. */
export interface PayoutReservation {
  reference: string;
  fromAccountId: string;
  amount: bigint;
  currency: string;
  fees: Array<{ accountId: string; amount: bigint }>;
  metadata: Record<string, unknown>;
}

/**
 * Turns a payout quote into a ledger reservation: the net amount goes to your float and every fee
 * allocation to its revenue account, in one atomic entry. The legs add up to `quote.debitAmount`.
 *
 * For a cross-currency quote the reservation is in the source currency (`quote.netAmount`); the
 * conversion and its margin are booked when the provider settles.
 */
export function payoutReservation(
  quote: Quote,
  options: { reference: string; fromAccountId: string; feeAccount: (account: string, currency: string) => string },
): PayoutReservation {
  if (quote.kind !== 'payout') throw new PricingError('invalid_input', `quote ${quote.id} is a ${quote.kind} quote, not a payout`);
  const fees = new Map<string, bigint>();
  for (const line of quote.fees) {
    for (const a of line.allocations) {
      const id = options.feeAccount(a.account, line.currency);
      fees.set(id, (fees.get(id) ?? 0n) + a.amount);
    }
  }
  return {
    reference: options.reference,
    fromAccountId: options.fromAccountId,
    amount: quote.netAmount,
    currency: quote.currency,
    fees: [...fees].map(([accountId, amount]) => ({ accountId, amount })),
    metadata: { quoteId: quote.id, planId: quote.planId, planVersion: quote.planVersion },
  };
}
