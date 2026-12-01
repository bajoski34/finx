/** Integer amount in minor units (kobo, cents, pence). Numbers must be safe integers; use bigint above 2^53. */
export type Amount = number | bigint;

/**
 * Standard account types. Assets and expenses grow with debits; liabilities, equity and revenue
 * grow with credits. A customer's wallet is a liability (you owe them); your float at a provider
 * is an asset.
 */
export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export interface AccountInput {
  /** Your id for the account, e.g. "wallet:cus_123:NGN". Up to 200 characters. */
  id: string;
  /** ISO 4217 or token code, e.g. "NGN", "USDC". Every transfer stays within one currency. */
  currency: string;
  type: AccountType;
  /**
   * Refuse any transfer that would take the account below zero on its normal side, counting
   * reserved (pending) amounts. Set this on customer wallets and provider floats.
   */
  noOverdraft?: boolean;
  metadata?: Record<string, unknown>;
}

export interface Account extends AccountInput {
  normalBalance: 'debit' | 'credit';
  noOverdraft: boolean;
}

export interface Balance {
  accountId: string;
  currency: string;
  debitsPosted: bigint;
  creditsPosted: bigint;
  debitsPending: bigint;
  creditsPending: bigint;
  /** Settled balance on the account's normal side. */
  posted: bigint;
  /** Posted balance minus outgoing reservations: what can still be spent. */
  available: bigint;
}

/**
 * single: moves money now.
 * pending: reserves money (phase one of a two-phase transfer).
 * post: settles a pending transfer, in full or in part.
 * void: cancels a pending transfer and releases the reservation.
 */
export type TransferKind = 'single' | 'pending' | 'post' | 'void';

export interface TransferInput {
  /** Your id for this transfer. Re-sending the same transfer with the same id is a no-op. */
  id: string;
  kind?: TransferKind;
  /** Required for single and pending transfers. Taken from the pending transfer for post and void. */
  debitAccountId?: string;
  creditAccountId?: string;
  /** Required for single and pending. For post, omit to post the full pending amount. */
  amount?: Amount;
  /** The pending transfer to post or void. */
  pendingId?: string;
  /** Pending only: release the reservation automatically after this many seconds. 0 or omitted: never. */
  timeoutSeconds?: number;
  /** Your transaction type, 1 to 65535 (e.g. 1 payout, 2 fee). Default 1. */
  code?: number;
  metadata?: Record<string, unknown>;
}

export type PendingStatus = 'pending' | 'posted' | 'voided' | 'expired';

export interface Transfer {
  id: string;
  kind: TransferKind;
  debitAccountId: string;
  creditAccountId: string;
  amount: bigint;
  currency: string;
  pendingId?: string;
  timeoutSeconds?: number;
  code: number;
  metadata?: Record<string, unknown>;
  /** For pending transfers: what has happened to the reservation since. */
  pendingStatus?: PendingStatus;
}

/**
 * Storage for the ledger. Drivers must give these guarantees, which the conformance suite checks:
 * - createTransfers is all-or-nothing for the whole batch.
 * - Re-sending a transfer or account with an id that exists and identical fields is a no-op;
 *   the same id with different fields fails with `exists_with_different_fields`.
 * - noOverdraft accounts never go below zero, counting pending reservations.
 */
export interface LedgerStore {
  readonly name: string;
  createAccounts(accounts: AccountInput[]): Promise<void>;
  createTransfers(transfers: TransferInput[]): Promise<void>;
  getAccount(id: string): Promise<Account | undefined>;
  getBalance(accountId: string): Promise<Balance>;
  getTransfer(id: string): Promise<Transfer | undefined>;
}
