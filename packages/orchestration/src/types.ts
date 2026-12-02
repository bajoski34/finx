import { PayoutRequest, RailAdapter } from '@finxjs/core-domain';

/** One provider the router may send payouts through. */
export interface PayoutRoute {
  /** Unique name for this route, usually the adapter key, e.g. "flutterwave". */
  provider: string;
  adapter: RailAdapter;
  /** Currencies this route pays out in. Required: an explicit list is safer than "anything". */
  currencies: string[];
  /** Beneficiary countries (ISO 3166 alpha-2). Omit for any country. */
  countries?: string[];
  /** Per-payout limits in minor units. */
  minAmount?: number;
  maxAmount?: number;
  /** What this provider charges you for the payout, in minor units of the payout currency. */
  cost?: (request: PayoutRequest) => number | bigint;
  /** Lower goes first with the "priority" strategy, and breaks ties otherwise. Default 100. */
  priority?: number;
  /**
   * Adjust the request for this provider, e.g. set its `sourceAccountId` or `providerOptions`.
   * The amount, currency and reference are always the original ones.
   */
  prepare?: (request: PayoutRequest) => PayoutRequest;
  /** Set false to take the route out of rotation without removing it. */
  enabled?: boolean;
}

/**
 * What happened when the router asked a provider to pay.
 * - submitted: the provider accepted it; the result comes later (webhook)
 * - rejected:  the provider definitely did not take it; safe to try another provider
 * - unknown:   we can't tell (timeout, network error, 5xx); never fail over from here
 * - completed / failed: confirmed later, by a webhook or `resolve()`
 * - reversed:  completed, then returned; never rerouted automatically
 * - conflict:  confirmed failed, then reported completed. The beneficiary may have been paid twice
 *              (if the payout was rerouted) or paid after the money was released. Final: nothing
 *              happens automatically until a person reconciles it.
 */
export type AttemptOutcome = 'submitted' | 'rejected' | 'unknown' | 'completed' | 'failed' | 'reversed' | 'conflict';

export interface Attempt {
  provider: string;
  outcome: AttemptOutcome;
  at: string;
  providerPayoutId?: string;
  /** Short error description. Never contains the request. */
  error?: string;
  /** HTTP status from the provider, when there was one. */
  status?: number;
}

export interface RouteRecord {
  reference: string;
  /** Fingerprint of amount, currency and beneficiary, so a reference can't be reused for a different payout. */
  requestHash: string;
  attempts: Attempt[];
}

export type AcquireRouteResult = { state: 'acquired'; record: RouteRecord } | { state: 'busy' } | { state: 'mismatch' };

/**
 * Remembers which providers each payout reference has been sent to. Drivers must make these atomic,
 * which the conformance suite checks:
 * - acquire: only one caller holds a reference at a time (until release or the lease ends)
 * - appendAttempt / setOutcome: never lose a concurrent update
 */
export interface RouteStore {
  readonly name: string;
  acquire(reference: string, requestHash: string, leaseMs: number, now: Date): Promise<AcquireRouteResult>;
  appendAttempt(reference: string, attempt: Attempt): Promise<void>;
  release(reference: string): Promise<void>;
  /** Update the attempt for this provider. Returns the record, or undefined if the reference or provider is unknown. */
  setOutcome(reference: string, provider: string, outcome: AttemptOutcome, at: Date): Promise<RouteRecord | undefined>;
  get(reference: string): Promise<RouteRecord | undefined>;
  /**
   * References whose payout is still open (an attempt is submitted or unknown) and was sent at or
   * before `before`, oldest first. Used by `PayoutRouter.sweep()`.
   */
  listOpen(before: Date, limit: number): Promise<RouteRecord[]>;
  /**
   * References with a completed attempt sent at or after `sentAfter`, in reference order, starting
   * after `afterReference`. Used by `PayoutRouter.monitorSettled()` to look for later returns.
   */
  listCompleted(sentAfter: Date, limit: number, afterReference?: string): Promise<RouteRecord[]>;
}
