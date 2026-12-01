import * as crypto from 'node:crypto';
import { LedgerError, LedgerErrorCode } from '../errors';
import { Account, AccountInput, Balance, LedgerStore, PendingStatus, Transfer, TransferInput, TransferKind } from '../types';
import { NORMAL_BALANCE, balanceFrom, kindOf, sameAccount, toBig, validateAccount, validateTransfer } from '../util';

// Values from tigerbeetle-node 0.18 (bindings.d.ts). Copied so Finx has no runtime dependency on it.
const AccountFlags = { linked: 1, debits_must_not_exceed_credits: 2, credits_must_not_exceed_debits: 4 } as const;
const TransferFlags = { linked: 1, pending: 2, post_pending_transfer: 4, void_pending_transfer: 8 } as const;
const CREATED = 4294967295;
const ACCOUNT_EXISTS = 21;
const TRANSFER_EXISTS = 46;
const LINKED_EVENT_FAILED = 1;
const AMOUNT_MAX = (1n << 128n) - 1n;
const U128_MAX = AMOUNT_MAX;

/** TigerBeetle's account and transfer records (all u128/u64 fields as bigint). */
export interface TbAccount {
  id: bigint;
  debits_pending: bigint;
  debits_posted: bigint;
  credits_pending: bigint;
  credits_posted: bigint;
  user_data_128: bigint;
  user_data_64: bigint;
  user_data_32: number;
  reserved: number;
  ledger: number;
  code: number;
  flags: number;
  timestamp: bigint;
}
export interface TbTransfer {
  id: bigint;
  debit_account_id: bigint;
  credit_account_id: bigint;
  amount: bigint;
  pending_id: bigint;
  user_data_128: bigint;
  user_data_64: bigint;
  user_data_32: number;
  timeout: number;
  ledger: number;
  code: number;
  flags: number;
  timestamp: bigint;
}

/** The methods of a tigerbeetle-node (0.18+) Client this store uses. Pass `createClient(...)`'s result. */
export interface TigerBeetleClientLike {
  createAccounts(batch: TbAccount[]): Promise<Array<{ status: number; timestamp?: bigint }>>;
  createTransfers(batch: TbTransfer[]): Promise<Array<{ status: number; timestamp?: bigint }>>;
  lookupAccounts(ids: bigint[]): Promise<TbAccount[]>;
  lookupTransfers(ids: bigint[]): Promise<TbTransfer[]>;
}

/**
 * TigerBeetle stores only numbers, so names, currencies, metadata and settlement status live
 * here. Use a durable implementation in production (for example a table in your database).
 */
export interface LedgerMetadataStore {
  putAccount(account: Account): Promise<void>;
  getAccount(id: string): Promise<Account | undefined>;
  putTransfers(transfers: Transfer[]): Promise<void>;
  getTransfer(id: string): Promise<Transfer | undefined>;
  setPendingStatus(id: string, status: PendingStatus): Promise<void>;
}

export class MemoryMetadataStore implements LedgerMetadataStore {
  private accounts = new Map<string, Account>();
  private transfers = new Map<string, Transfer>();
  async putAccount(a: Account) {
    this.accounts.set(a.id, a);
  }
  async getAccount(id: string) {
    return this.accounts.get(id);
  }
  async putTransfers(ts: Transfer[]) {
    for (const t of ts) this.transfers.set(t.id, { ...this.transfers.get(t.id), ...t });
  }
  async getTransfer(id: string) {
    return this.transfers.get(id);
  }
  async setPendingStatus(id: string, status: PendingStatus) {
    const t = this.transfers.get(id);
    if (t) this.transfers.set(id, { ...t, pendingStatus: status });
  }
}

/** ISO 4217 numeric codes, used as TigerBeetle ledger numbers. Add stablecoins and others via `currencies`. */
export const DEFAULT_CURRENCY_LEDGERS: Record<string, number> = {
  AUD: 36, BRL: 986, CAD: 124, CHF: 756, CNY: 156, EGP: 818, EUR: 978, GBP: 826, GHS: 936, INR: 356,
  JPY: 392, KES: 404, MAD: 504, MXN: 484, NGN: 566, RWF: 646, TZS: 834, UGX: 800, USD: 840, XAF: 950,
  XOF: 952, ZAR: 710, ZMW: 967,
};

const TYPE_CODE: Record<Account['type'], number> = { asset: 1, liability: 2, equity: 3, revenue: 4, expense: 5 };

export interface TigerBeetleLedgerStoreOptions {
  client: TigerBeetleClientLike;
  /** Extra or overriding currency → ledger number mappings, e.g. `{ USDC: 100001 }`. */
  currencies?: Record<string, number>;
  metadata?: LedgerMetadataStore;
  /** Clock in milliseconds, used to report expired reservations. */
  now?: () => number;
}

/** Stable 128-bit TigerBeetle id for a Finx id. The same Finx id always maps to the same number. */
export function tbId(id: string): bigint {
  const n = BigInt('0x' + crypto.createHash('sha256').update(`finx:${id}`).digest('hex').slice(0, 32));
  return n === 0n ? 1n : n === U128_MAX ? U128_MAX - 1n : n;
}

/**
 * TigerBeetle ledger store. TigerBeetle enforces the balances, limits, two-phase transfers and
 * atomic batches (as linked events); this class maps Finx's string ids and currencies onto it.
 * Requires tigerbeetle-node 0.18 or later.
 */
export class TigerBeetleLedgerStore implements LedgerStore {
  readonly name = 'tigerbeetle';
  private readonly client: TigerBeetleClientLike;
  private readonly ledgers: Record<string, number>;
  readonly metadata: LedgerMetadataStore;
  private readonly now: () => number;

  constructor(options: TigerBeetleLedgerStoreOptions) {
    this.client = options.client;
    this.ledgers = { ...DEFAULT_CURRENCY_LEDGERS, ...options.currencies };
    for (const [c, n] of Object.entries(this.ledgers)) {
      if (!Number.isInteger(n) || n < 1 || n > 4294967295) throw new LedgerError('invalid_input', `ledger number for ${c} must be 1 to 4294967295`);
    }
    this.metadata = options.metadata ?? new MemoryMetadataStore();
    this.now = options.now ?? Date.now;
  }

  async createAccounts(inputs: AccountInput[]): Promise<void> {
    inputs.forEach(validateAccount);
    // TigerBeetle decides what exists; metadata alone may be left over from a failed batch.
    const inTb = new Map((await this.client.lookupAccounts(inputs.map((a) => tbId(a.id)))).map((a) => [a.id, a]));
    const fresh: AccountInput[] = [];
    for (const a of inputs) {
      const tb = inTb.get(tbId(a.id));
      if (tb) {
        if (tb.ledger !== this.ledger(a.currency, a.id) || tb.code !== TYPE_CODE[a.type] || Boolean(tb.flags & 6) !== Boolean(a.noOverdraft)) {
          throw new LedgerError('exists_with_different_fields', `account ${a.id} already exists with different fields`, a.id);
        }
        if (!(await this.metadata.getAccount(a.id))) {
          await this.metadata.putAccount({ ...a, noOverdraft: Boolean(a.noOverdraft), normalBalance: NORMAL_BALANCE[a.type] });
        }
        continue;
      }
      const dup = fresh.find((f) => f.id === a.id);
      if (dup) {
        if (!sameAccount(dup, a)) throw new LedgerError('exists_with_different_fields', `account ${a.id} appears twice with different fields`, a.id);
        continue;
      }
      fresh.push(a);
    }
    if (fresh.length === 0) return;

    const batch = fresh.map((a, i) => {
      const normal = NORMAL_BALANCE[a.type];
      let flags = i < fresh.length - 1 ? AccountFlags.linked : 0;
      if (a.noOverdraft) flags |= normal === 'credit' ? AccountFlags.debits_must_not_exceed_credits : AccountFlags.credits_must_not_exceed_debits;
      return {
        id: tbId(a.id), debits_pending: 0n, debits_posted: 0n, credits_pending: 0n, credits_posted: 0n,
        user_data_128: 0n, user_data_64: 0n, user_data_32: 0, reserved: 0,
        ledger: this.ledger(a.currency, a.id), code: TYPE_CODE[a.type], flags, timestamp: 0n,
      };
    });
    // Metadata first: TigerBeetle is the source of truth for existence, so an orphaned metadata
    // row from a failed batch is harmless.
    for (const a of fresh) await this.metadata.putAccount({ ...a, noOverdraft: Boolean(a.noOverdraft), normalBalance: NORMAL_BALANCE[a.type] });
    const results = await this.client.createAccounts(batch);
    const failure = rootFailure(results, [CREATED, ACCOUNT_EXISTS]);
    if (failure) throw accountError(failure.status, fresh[failure.index].id);
  }

  async createTransfers(inputs: TransferInput[], retried = false): Promise<void> {
    inputs.forEach(validateTransfer);

    // Skip transfers that already exist identically (idempotent retries).
    const found = new Map((await this.client.lookupTransfers(inputs.map((t) => tbId(t.id)))).map((t) => [t.id, t]));
    const staged = new Map<string, Transfer>();
    const tb: TbTransfer[] = [];
    const meta: Transfer[] = [];
    const settles: Array<{ pendingId: string; status: PendingStatus }> = [];

    for (const input of inputs) {
      const kind = kindOf(input);
      const code = input.code ?? 1;
      const existing = found.get(tbId(input.id));
      const requested = input.amount === undefined ? undefined : toBig(input.amount, input.id);

      if (kind === 'single' || kind === 'pending') {
        const debit = await this.metadata.getAccount(input.debitAccountId!);
        const credit = await this.metadata.getAccount(input.creditAccountId!);
        if (existing) {
          const same =
            kindFromFlags(existing.flags) === kind && existing.debit_account_id === tbId(input.debitAccountId!) &&
            existing.credit_account_id === tbId(input.creditAccountId!) && existing.amount === requested &&
            existing.code === code && existing.timeout === (input.timeoutSeconds ?? 0);
          if (!same) throw new LedgerError('exists_with_different_fields', `transfer ${input.id} already exists with different fields`, input.id);
          continue;
        }
        if (!debit) throw new LedgerError('account_not_found', `debit account ${input.debitAccountId} not found`, input.id);
        if (!credit) throw new LedgerError('account_not_found', `credit account ${input.creditAccountId} not found`, input.id);
        if (debit.currency !== credit.currency) throw new LedgerError('currency_mismatch', `accounts ${debit.id} and ${credit.id} hold different currencies`, input.id);
        const t: Transfer = {
          id: input.id, kind, debitAccountId: debit.id, creditAccountId: credit.id, amount: requested!, currency: debit.currency, code,
          ...(input.metadata ? { metadata: input.metadata } : {}),
          ...(kind === 'pending' ? { pendingStatus: 'pending' as PendingStatus, ...(input.timeoutSeconds ? { timeoutSeconds: input.timeoutSeconds } : {}) } : {}),
        };
        staged.set(t.id, t);
        meta.push(t);
        tb.push({
          id: tbId(t.id), debit_account_id: tbId(debit.id), credit_account_id: tbId(credit.id), amount: t.amount, pending_id: 0n,
          user_data_128: 0n, user_data_64: 0n, user_data_32: 0, timeout: kind === 'pending' ? input.timeoutSeconds ?? 0 : 0,
          ledger: this.ledger(debit.currency, t.id), code, flags: kind === 'pending' ? TransferFlags.pending : 0, timestamp: 0n,
        });
        continue;
      }

      // post or void
      if (existing) {
        const same = kindFromFlags(existing.flags) === kind && existing.pending_id === tbId(input.pendingId!) &&
          (kind !== 'post' || requested === undefined || existing.amount === requested);
        if (!same) throw new LedgerError('exists_with_different_fields', `transfer ${input.id} already exists with different fields`, input.id);
        continue;
      }
      const pending = staged.get(input.pendingId!) ?? (await this.metadata.getTransfer(input.pendingId!));
      if (!pending || pending.kind !== 'pending') throw new LedgerError('pending_not_found', `pending transfer ${input.pendingId} not found`, input.id);
      const t: Transfer = {
        id: input.id, kind, debitAccountId: pending.debitAccountId, creditAccountId: pending.creditAccountId,
        amount: kind === 'post' ? requested ?? pending.amount : pending.amount, currency: pending.currency, pendingId: pending.id, code,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
      if (t.amount > pending.amount) throw new LedgerError('post_exceeds_pending', `cannot post ${t.amount}, only ${pending.amount} is reserved`, input.id);
      staged.set(t.id, t);
      meta.push(t);
      settles.push({ pendingId: pending.id, status: kind === 'post' ? 'posted' : 'voided' });
      tb.push({
        id: tbId(t.id), debit_account_id: 0n, credit_account_id: 0n,
        // Post the full reservation with amount_max; a void carries no amount.
        amount: kind === 'void' ? 0n : requested ?? AMOUNT_MAX,
        pending_id: tbId(pending.id), user_data_128: 0n, user_data_64: 0n, user_data_32: 0, timeout: 0,
        ledger: 0, code: 0, flags: kind === 'post' ? TransferFlags.post_pending_transfer : TransferFlags.void_pending_transfer, timestamp: 0n,
      });
    }

    if (tb.length === 0) return;
    for (let i = 0; i < tb.length - 1; i++) tb[i].flags |= TransferFlags.linked; // all or nothing
    await this.metadata.putTransfers(meta);
    const results = await this.client.createTransfers(tb);
    const failure = rootFailure(results, [CREATED]);
    if (failure) {
      if (failure.status === TRANSFER_EXISTS && !retried) {
        // Another process created one of these at the same moment: re-check and send the rest.
        return this.createTransfers(inputs, true);
      }
      const err = transferError(failure.status, meta[failure.index]?.id);
      // Keep our view of settled reservations in line with TigerBeetle's.
      const pid = meta[failure.index]?.pendingId;
      if (pid && err.code === 'pending_already_posted') await this.metadata.setPendingStatus(pid, 'posted');
      if (pid && err.code === 'pending_already_voided') await this.metadata.setPendingStatus(pid, 'voided');
      if (pid && err.code === 'pending_expired') await this.metadata.setPendingStatus(pid, 'expired');
      throw err;
    }
    for (const s of settles) await this.metadata.setPendingStatus(s.pendingId, s.status);
  }

  async getAccount(id: string): Promise<Account | undefined> {
    const [found] = await this.client.lookupAccounts([tbId(id)]);
    if (!found) return undefined;
    return this.metadata.getAccount(id);
  }

  async getBalance(accountId: string): Promise<Balance> {
    const account = await this.metadata.getAccount(accountId);
    const [tb] = await this.client.lookupAccounts([tbId(accountId)]);
    if (!account || !tb) throw new LedgerError('account_not_found', `account ${accountId} not found`, accountId);
    return balanceFrom(accountId, account.currency, account.normalBalance, {
      debitsPosted: tb.debits_posted,
      creditsPosted: tb.credits_posted,
      debitsPending: tb.debits_pending,
      creditsPending: tb.credits_pending,
    });
  }

  async getTransfer(id: string): Promise<Transfer | undefined> {
    const [tb] = await this.client.lookupTransfers([tbId(id)]);
    if (!tb) return undefined;
    const t = await this.metadata.getTransfer(id);
    if (!t) return undefined;
    const out: Transfer = { ...t, amount: tb.amount };
    if (t.kind === 'pending' && t.pendingStatus === 'pending' && tb.timeout > 0) {
      // TigerBeetle timestamps are nanoseconds; it releases expired reservations by itself.
      const expiresAtMs = Number(tb.timestamp / 1_000_000n) + tb.timeout * 1000;
      if (expiresAtMs <= this.now()) out.pendingStatus = 'expired';
    }
    return out;
  }

  private ledger(currency: string, id: string): number {
    const n = this.ledgers[currency];
    if (!n) throw new LedgerError('invalid_input', `no TigerBeetle ledger number for ${currency}; pass currencies: { ${currency}: <number> }`, id);
    return n;
  }
}

function kindFromFlags(flags: number): TransferKind {
  if (flags & TransferFlags.post_pending_transfer) return 'post';
  if (flags & TransferFlags.void_pending_transfer) return 'void';
  if (flags & TransferFlags.pending) return 'pending';
  return 'single';
}

/** In a linked chain one event fails for a reason and the rest report linked_event_failed. */
function rootFailure(results: Array<{ status: number }>, ok: number[]): { index: number; status: number } | undefined {
  let linked: { index: number; status: number } | undefined;
  for (let i = 0; i < results.length; i++) {
    const s = results[i].status;
    if (ok.includes(s)) continue;
    if (s === LINKED_EVENT_FAILED) {
      linked ??= { index: i, status: s };
      continue;
    }
    return { index: i, status: s };
  }
  return linked;
}

function accountError(status: number, id: string): LedgerError {
  if (status >= 15 && status <= 20) return new LedgerError('exists_with_different_fields', `account ${id} already exists in TigerBeetle with different fields`, id);
  return new LedgerError('store_error', `TigerBeetle rejected account ${id} (status ${status})`, id);
}

const TRANSFER_ERRORS: Record<number, LedgerErrorCode> = {
  12: 'same_account',
  21: 'account_not_found',
  22: 'account_not_found',
  23: 'currency_mismatch',
  24: 'currency_mismatch',
  25: 'pending_not_found',
  26: 'pending_not_found',
  31: 'post_exceeds_pending',
  33: 'pending_already_posted',
  34: 'pending_already_voided',
  35: 'pending_expired',
  54: 'insufficient_funds',
  55: 'insufficient_funds',
};

function transferError(status: number, id: string | undefined): LedgerError {
  if ((status >= 36 && status <= 45) || status === 67) {
    return new LedgerError('exists_with_different_fields', `transfer ${id} already exists in TigerBeetle with different fields`, id);
  }
  const code = TRANSFER_ERRORS[status];
  if (code) return new LedgerError(code, `TigerBeetle rejected transfer ${id}: ${code.replace(/_/g, ' ')}`, id);
  return new LedgerError('store_error', `TigerBeetle rejected transfer ${id} (status ${status})`, id);
}
