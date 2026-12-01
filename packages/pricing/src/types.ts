import { Amount, RoundingMode } from './money';

export type QuoteKind = 'payout' | 'collection' | 'transfer' | 'fx';

/** Who carries a fee. sender: added on top of the amount. recipient: taken out of the amount. */
export type FeeBearer = 'sender' | 'recipient';

export type FeeFormula =
  /** A flat fee, e.g. ₦100.00 → `{ type: 'fixed', amount: 10000 }`. */
  | { type: 'fixed'; amount: Amount }
  /** Basis points of the amount (150 = 1.5%), plus an optional flat part: "1.5% + ₦100". */
  | { type: 'percent'; bps: number; plus?: Amount }
  /**
   * Bands by amount, lowest first; the last band has no `upTo`.
   * volume: the whole amount is priced at the band it falls in.
   * graduated: each slice of the amount is priced at its own band's rate (bps only).
   */
  | { type: 'tiered'; mode: 'volume' | 'graduated'; tiers: Array<{ upTo?: Amount; bps?: number; fixed?: Amount }> };

export interface RuleMatch {
  kind?: QuoteKind | QuoteKind[];
  currency?: string | string[];
  rail?: string | string[];
  country?: string | string[];
  merchantId?: string | string[];
  /** Inclusive bounds on the request amount, in minor units. */
  minAmount?: Amount;
  maxAmount?: Amount;
}

export interface FeeRule {
  /** The fee line this rule prices, e.g. "processing". For each name, the first matching rule wins. */
  name: string;
  match?: RuleMatch;
  fee: FeeFormula;
  /** Floor and ceiling for the fee, in minor units. */
  min?: Amount;
  max?: Amount;
  /** Defaults to the plan's rounding, then half_up. */
  rounding?: RoundingMode;
  /** Defaults to sender. */
  bearer?: FeeBearer;
  /** Who earns the fee, e.g. a partner revenue share. Defaults to all of it to "platform". */
  split?: Array<{ account: string; weight: number }>;
}

export interface FxMarkupRule {
  match?: { from?: string | string[]; to?: string | string[] };
  markupBps: number;
}

export interface PricePlan {
  id: string;
  /** Bump on every change: quotes record the version they were priced with. */
  version: number;
  rounding?: RoundingMode;
  rules: FeeRule[];
  fx?: {
    /** Default spread on the provider's rate, in basis points. */
    markupBps?: number;
    rules?: FxMarkupRule[];
    /** How converted amounts are rounded. Default down: the recipient is never over-credited. */
    rounding?: RoundingMode;
  };
}

export interface QuoteRequest {
  kind: QuoteKind;
  /** Minor units of `currency`. */
  amount: Amount;
  currency: string;
  rail?: string;
  country?: string;
  merchantId?: string;
  /** Price with this plan instead of the merchant's or the default. */
  planId?: string;
  /** Price with an older version of the plan, e.g. to honour a contract. Default: the latest. */
  planVersion?: number;
  /** Convert to another currency. `rate` is the provider's: units of `to` per one unit of `currency`. */
  fx?: { to: string; rate: string; markupBps?: number };
  metadata?: Record<string, string>;
}

export interface FeeAllocation {
  account: string;
  amount: bigint;
}

export interface FeeLine {
  name: string;
  amount: bigint;
  currency: string;
  bearer: FeeBearer;
  allocations: FeeAllocation[];
  /** Index of the rule in the plan, for audit. */
  rule: number;
}

export interface FxDetail {
  from: string;
  to: string;
  providerRate: string;
  customerRate: string;
  markupBps: number;
  /** What the recipient gets, in `to` minor units. */
  targetAmount: bigint;
  /** What it would be at the provider's rate. */
  providerTargetAmount: bigint;
  /** Your FX revenue, in `to` minor units. */
  margin: bigint;
}

export interface Quote {
  id: string;
  planId: string;
  planVersion: number;
  kind: QuoteKind;
  currency: string;
  /** The amount asked for. */
  amount: bigint;
  fees: FeeLine[];
  senderFees: bigint;
  recipientFees: bigint;
  /** Total taken from the sender: amount plus sender fees. */
  debitAmount: bigint;
  /** Amount minus recipient fees, in `currency`: what is sent or converted. */
  netAmount: bigint;
  /** What the recipient receives, in `creditCurrency`. */
  creditAmount: bigint;
  creditCurrency: string;
  fx?: FxDetail;
  rail?: string;
  country?: string;
  merchantId?: string;
  metadata?: Record<string, string>;
  createdAt: string;
  expiresAt: string;
}
