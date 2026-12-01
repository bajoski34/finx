import { LedgerError } from '../errors';
import { Account, AccountInput, Balance, LedgerStore, PendingStatus, Transfer, TransferInput } from '../types';
import { NORMAL_BALANCE, balanceFrom, kindOf, sameAccount, sameTransfer, toBig, validateAccount, validateTransfer } from '../util';

interface Totals {
  debitsPosted: bigint;
  creditsPosted: bigint;
  debitsPending: bigint;
  creditsPending: bigint;
}

interface State {
  accounts: Map<string, { account: Account; totals: Totals }>;
  transfers: Map<string, Transfer & { expiresAt?: number }>;
}

export interface MemoryLedgerStoreOptions {
  /** Clock in milliseconds, for testing timeouts. */
  now?: () => number;
}

/**
 * In-process ledger store. Follows the same rules as TigerBeetle (balance limits count pending
 * amounts, batches are atomic, partial posts release the rest). For tests, demos and
 * single-process tools only: nothing is persisted.
 */
export class MemoryLedgerStore implements LedgerStore {
  readonly name = 'memory';
  private state: State = { accounts: new Map(), transfers: new Map() };
  private readonly now: () => number;

  constructor(options: MemoryLedgerStoreOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  async createAccounts(inputs: AccountInput[]): Promise<void> {
    inputs.forEach(validateAccount);
    const staged = new Map(this.state.accounts);
    for (const input of inputs) {
      const existing = staged.get(input.id);
      if (existing) {
        if (!sameAccount(existing.account, input)) {
          throw new LedgerError('exists_with_different_fields', `account ${input.id} already exists with different fields`, input.id);
        }
        continue;
      }
      staged.set(input.id, {
        account: { ...input, noOverdraft: Boolean(input.noOverdraft), normalBalance: NORMAL_BALANCE[input.type] },
        totals: { debitsPosted: 0n, creditsPosted: 0n, debitsPending: 0n, creditsPending: 0n },
      });
    }
    this.state.accounts = staged;
  }

  async createTransfers(inputs: TransferInput[]): Promise<void> {
    inputs.forEach(validateTransfer);
    this.expire();
    // Work on a copy so the batch is all-or-nothing.
    const accounts = new Map([...this.state.accounts].map(([k, v]) => [k, { account: v.account, totals: { ...v.totals } }]));
    const transfers = new Map([...this.state.transfers].map(([k, v]) => [k, { ...v }]));
    const now = this.now();

    for (const t of inputs) {
      const kind = kindOf(t);
      const code = t.code ?? 1;
      const existing = transfers.get(t.id);

      if (kind === 'single' || kind === 'pending') {
        const amount = toBig(t.amount!, t.id);
        if (existing) {
          if (!sameTransfer(existing, { kind, debitAccountId: t.debitAccountId, creditAccountId: t.creditAccountId, amount, code, timeoutSeconds: t.timeoutSeconds })) {
            throw new LedgerError('exists_with_different_fields', `transfer ${t.id} already exists with different fields`, t.id);
          }
          continue;
        }
        const debit = accounts.get(t.debitAccountId!);
        const credit = accounts.get(t.creditAccountId!);
        if (!debit) throw new LedgerError('account_not_found', `debit account ${t.debitAccountId} not found`, t.id);
        if (!credit) throw new LedgerError('account_not_found', `credit account ${t.creditAccountId} not found`, t.id);
        if (debit.account.currency !== credit.account.currency) {
          throw new LedgerError('currency_mismatch', `accounts ${debit.account.id} and ${credit.account.id} hold different currencies`, t.id);
        }
        checkLimits(debit, credit, amount, t.id);
        if (kind === 'single') {
          debit.totals.debitsPosted += amount;
          credit.totals.creditsPosted += amount;
        } else {
          debit.totals.debitsPending += amount;
          credit.totals.creditsPending += amount;
        }
        transfers.set(t.id, {
          id: t.id,
          kind,
          debitAccountId: debit.account.id,
          creditAccountId: credit.account.id,
          amount,
          currency: debit.account.currency,
          code,
          metadata: t.metadata,
          ...(kind === 'pending'
            ? {
                pendingStatus: 'pending' as PendingStatus,
                timeoutSeconds: t.timeoutSeconds || undefined,
                expiresAt: t.timeoutSeconds ? now + t.timeoutSeconds * 1000 : undefined,
              }
            : {}),
        });
        continue;
      }

      // post or void
      const requested = t.amount === undefined ? undefined : toBig(t.amount, t.id);
      if (existing) {
        if (!sameTransfer(existing, { kind, pendingId: t.pendingId, amount: requested, code })) {
          throw new LedgerError('exists_with_different_fields', `transfer ${t.id} already exists with different fields`, t.id);
        }
        continue;
      }
      const pending = transfers.get(t.pendingId!);
      if (!pending || pending.kind !== 'pending') throw new LedgerError('pending_not_found', `pending transfer ${t.pendingId} not found`, t.id);
      if (pending.pendingStatus === 'posted') throw new LedgerError('pending_already_posted', `pending transfer ${pending.id} was already posted`, t.id);
      if (pending.pendingStatus === 'voided') throw new LedgerError('pending_already_voided', `pending transfer ${pending.id} was already voided`, t.id);
      if (pending.pendingStatus === 'expired') throw new LedgerError('pending_expired', `pending transfer ${pending.id} expired`, t.id);

      const debit = accounts.get(pending.debitAccountId)!;
      const credit = accounts.get(pending.creditAccountId)!;
      debit.totals.debitsPending -= pending.amount;
      credit.totals.creditsPending -= pending.amount;

      let amount = pending.amount;
      if (kind === 'post') {
        amount = requested ?? pending.amount;
        if (amount > pending.amount) throw new LedgerError('post_exceeds_pending', `cannot post ${amount}, only ${pending.amount} is reserved`, t.id);
        debit.totals.debitsPosted += amount;
        credit.totals.creditsPosted += amount;
        pending.pendingStatus = 'posted';
      } else {
        pending.pendingStatus = 'voided';
      }
      transfers.set(t.id, {
        id: t.id,
        kind,
        debitAccountId: pending.debitAccountId,
        creditAccountId: pending.creditAccountId,
        amount,
        currency: pending.currency,
        pendingId: pending.id,
        code,
        metadata: t.metadata,
      });
    }

    this.state = { accounts, transfers };
  }

  async getAccount(id: string): Promise<Account | undefined> {
    return this.state.accounts.get(id)?.account;
  }

  async getBalance(accountId: string): Promise<Balance> {
    this.expire();
    const entry = this.state.accounts.get(accountId);
    if (!entry) throw new LedgerError('account_not_found', `account ${accountId} not found`, accountId);
    return balanceFrom(accountId, entry.account.currency, entry.account.normalBalance, entry.totals);
  }

  async getTransfer(id: string): Promise<Transfer | undefined> {
    this.expire();
    const t = this.state.transfers.get(id);
    if (!t) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { expiresAt, ...rest } = t;
    return rest;
  }

  /** Release reservations whose timeout has passed, as TigerBeetle does. */
  private expire(): void {
    const now = this.now();
    for (const t of this.state.transfers.values()) {
      if (t.kind === 'pending' && t.pendingStatus === 'pending' && t.expiresAt !== undefined && t.expiresAt <= now) {
        const debit = this.state.accounts.get(t.debitAccountId)!;
        const credit = this.state.accounts.get(t.creditAccountId)!;
        debit.totals.debitsPending -= t.amount;
        credit.totals.creditsPending -= t.amount;
        t.pendingStatus = 'expired';
      }
    }
  }
}

/** The same limits TigerBeetle enforces with its account flags. */
function checkLimits(
  debit: { account: Account; totals: Totals },
  credit: { account: Account; totals: Totals },
  amount: bigint,
  id: string,
): void {
  // debits_must_not_exceed_credits on a credit-normal account (e.g. a wallet).
  if (debit.account.noOverdraft && debit.account.normalBalance === 'credit') {
    const d = debit.totals;
    if (d.debitsPending + d.debitsPosted + amount > d.creditsPosted) {
      throw new LedgerError('insufficient_funds', `account ${debit.account.id} has insufficient funds`, id);
    }
  }
  // credits_must_not_exceed_debits on a debit-normal account (e.g. a provider float).
  if (credit.account.noOverdraft && credit.account.normalBalance === 'debit') {
    const c = credit.totals;
    if (c.creditsPending + c.creditsPosted + amount > c.debitsPosted) {
      throw new LedgerError('insufficient_funds', `account ${credit.account.id} has insufficient funds`, id);
    }
  }
}
