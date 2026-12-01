import { LedgerError } from './errors';
import { Account, AccountInput, Amount, Balance, LedgerStore, PendingStatus, Transfer, TransferInput } from './types';

/** One movement inside an entry: `amount` leaves `debit` and arrives in `credit`. */
export interface Leg {
  debit: string;
  credit: string;
  amount: Amount;
  /** Transaction type for this leg, 1 to 65535. Defaults to the entry's code. */
  code?: number;
  metadata?: Record<string, unknown>;
}

export interface EntryInput {
  /** Your id for the whole entry, e.g. "payout:inv-42". Re-sending the same entry is a no-op. */
  id: string;
  legs: Leg[];
  code?: number;
  metadata?: Record<string, unknown>;
}

export type EntryStatus = 'posted' | 'pending' | 'committed' | 'released' | 'expired' | 'partial';

export interface Entry {
  id: string;
  status: EntryStatus;
  legs: Transfer[];
}

const MAX_LEGS = 64;
const legId = (entryId: string, i: number) => `${entryId}:${i}`;

/**
 * Double-entry ledger on top of any LedgerStore.
 *
 * Every entry is a set of legs written atomically: either all of them land or none do. Two-phase
 * entries reserve funds first (`reserve`), then settle them (`commit`) or give them back
 * (`release`), which maps directly onto a payout's life: created, then completed or failed.
 */
export class Ledger {
  constructor(readonly store: LedgerStore) {}

  async openAccount(input: AccountInput): Promise<Account> {
    await this.store.createAccounts([input]);
    return (await this.store.getAccount(input.id))!;
  }

  async openAccounts(inputs: AccountInput[]): Promise<void> {
    await this.store.createAccounts(inputs);
  }

  getAccount(id: string): Promise<Account | undefined> {
    return this.store.getAccount(id);
  }

  balance(accountId: string): Promise<Balance> {
    return this.store.getBalance(accountId);
  }

  /** Move money now. All legs land together or not at all. */
  async record(entry: EntryInput): Promise<void> {
    await this.store.createTransfers(this.legsToTransfers(entry, 'single'));
  }

  /**
   * Reserve money without moving it yet. The amounts count against `noOverdraft` limits at once,
   * so a wallet can't be spent twice while a payout is in flight.
   */
  async reserve(entry: EntryInput, options: { timeoutSeconds?: number } = {}): Promise<void> {
    await this.store.createTransfers(this.legsToTransfers(entry, 'pending', options.timeoutSeconds));
  }

  /**
   * Settle a reserved entry. Pass `amounts` (one per leg) to settle less than was reserved;
   * the rest is released.
   */
  async commit(entryId: string, options: { amounts?: Amount[] } = {}): Promise<void> {
    const legs = await this.pendingLegs(entryId);
    if (options.amounts && options.amounts.length !== legs.length) {
      throw new LedgerError('invalid_input', `entry ${entryId} has ${legs.length} legs but ${options.amounts.length} amounts were given`, entryId);
    }
    await this.store.createTransfers(
      legs.map((leg, i) => ({
        id: `${leg.id}:post`,
        kind: 'post' as const,
        pendingId: leg.id,
        amount: options.amounts?.[i],
        code: leg.code,
      })),
    );
  }

  /** Cancel a reserved entry and give the money back. */
  async release(entryId: string): Promise<void> {
    const legs = await this.pendingLegs(entryId);
    await this.store.createTransfers(legs.map((leg) => ({ id: `${leg.id}:void`, kind: 'void' as const, pendingId: leg.id, code: leg.code })));
  }

  async getEntry(entryId: string): Promise<Entry | undefined> {
    const legs: Transfer[] = [];
    for (let i = 0; i < MAX_LEGS; i++) {
      const t = await this.store.getTransfer(legId(entryId, i));
      if (!t) break;
      legs.push(t);
    }
    if (legs.length === 0) return undefined;
    return { id: entryId, legs, status: entryStatus(legs) };
  }

  private async pendingLegs(entryId: string): Promise<Transfer[]> {
    const entry = await this.getEntry(entryId);
    if (!entry) throw new LedgerError('pending_not_found', `entry ${entryId} not found`, entryId);
    if (entry.legs.some((l) => l.kind !== 'pending')) {
      throw new LedgerError('pending_not_found', `entry ${entryId} was recorded directly, not reserved`, entryId);
    }
    return entry.legs;
  }

  private legsToTransfers(entry: EntryInput, kind: 'single' | 'pending', timeoutSeconds?: number): TransferInput[] {
    if (!entry?.id) throw new LedgerError('invalid_input', 'entry id is required');
    if (!Array.isArray(entry.legs) || entry.legs.length === 0) throw new LedgerError('invalid_input', 'an entry needs at least one leg', entry.id);
    if (entry.legs.length > MAX_LEGS) throw new LedgerError('invalid_input', `an entry can have at most ${MAX_LEGS} legs`, entry.id);
    return entry.legs.map((leg, i) => ({
      id: legId(entry.id, i),
      kind,
      debitAccountId: leg.debit,
      creditAccountId: leg.credit,
      amount: leg.amount,
      code: leg.code ?? entry.code,
      timeoutSeconds: kind === 'pending' ? timeoutSeconds : undefined,
      metadata: { ...entry.metadata, ...leg.metadata },
    }));
  }
}

function entryStatus(legs: Transfer[]): EntryStatus {
  if (legs.every((l) => l.kind === 'single')) return 'posted';
  const statuses = new Set<PendingStatus | undefined>(legs.map((l) => l.pendingStatus));
  if (statuses.size > 1) return 'partial';
  const [s] = [...statuses];
  return s === 'posted' ? 'committed' : s === 'voided' ? 'released' : s === 'expired' ? 'expired' : 'pending';
}
