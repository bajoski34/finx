/** One payout line from a provider's settlement report or transfers export. */
export interface SettlementRow {
  /** Your payout reference, as sent to the provider. */
  reference: string;
  /** Amount paid to the beneficiary, in minor units. Use `toMinorUnits()` for decimal strings. */
  amount: number | bigint;
  currency: string;
  status: 'completed' | 'failed' | 'reversed' | 'pending';
  providerPayoutId?: string;
  /** What the provider charged you, in minor units, for the totals. */
  fee?: number | bigint;
  settledAt?: string;
}

export type FindingKind =
  /** Provider and ledger agree. */
  | 'matched'
  /** Still in flight on both sides. */
  | 'in_flight'
  /** The provider has a final result the ledger hasn't recorded: usually a missed webhook. Fixable. */
  | 'ledger_behind'
  /** The provider paid, but the ledger has no such payout. */
  | 'missing_in_ledger'
  /** Amount or currency differ between the provider and the ledger. */
  | 'amount_mismatch'
  /** The provider paid, but the ledger released or reversed the money. */
  | 'paid_but_ledger_released'
  /** The provider paid a reference the router never left with it: a possible double payout. */
  | 'unexpected_provider'
  /** The same reference appears more than once as paid in this report. */
  | 'duplicate_in_report'
  /** You expected this provider to report the payout, and it didn't. */
  | 'missing_at_provider'
  /** The provider still shows it in flight, but the ledger has already settled it. */
  | 'ledger_ahead';

export type Severity = 'ok' | 'fixable' | 'warning' | 'critical';

export interface Finding {
  reference: string;
  provider: string;
  kind: FindingKind;
  severity: Severity;
  /** One plain sentence for a report or a support ticket. */
  detail: string;
  row?: SettlementRow;
  ledger?: { status: string; amount?: bigint; currency?: string };
  /** For fixable findings: the event that brings the ledger up to date. */
  fix?: { type: 'events.payout.completed' | 'events.payout.failed' | 'events.payout.reversed'; provider: string; id: string; data: { reference: string } };
}

export interface ReconcileResult {
  provider: string;
  findings: Finding[];
  counts: Record<FindingKind, number>;
  bySeverity: Record<Severity, number>;
  /** Paid amounts and provider fees in the report, per currency, in minor units. */
  totals: Record<string, { paid: bigint; fees: bigint; rows: number }>;
}

/** The parts of `Ledger` reconciliation reads. */
export interface LedgerLike {
  getEntry(id: string): Promise<{ id: string; status: string; legs: { amount: bigint; currency: string; code: number }[] } | undefined>;
}

/** The parts of `PayoutRouter` reconciliation reads (and, for fixes, writes). */
export interface RouterLike {
  getRecord(reference: string): Promise<{ attempts: { provider: string; outcome: string }[] } | undefined>;
  resolve?(reference: string, provider: string, outcome: 'completed' | 'failed' | 'reversed', currency?: string): Promise<{ canReroute: boolean }>;
}

/** The parts of `PayoutLedger` used to apply fixes. */
export interface PayoutsLike {
  settle(event: { type: string; provider?: string; id?: string; data: { reference: string } }): Promise<unknown>;
}
