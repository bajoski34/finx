import { LedgerError } from './errors';
import { AccountInput, AccountType, Amount, TransferInput, TransferKind } from './types';

export const NORMAL_BALANCE: Record<AccountType, 'debit' | 'credit'> = {
  asset: 'debit',
  expense: 'debit',
  liability: 'credit',
  equity: 'credit',
  revenue: 'credit',
};

const ID = /^[\x21-\x7e]{1,200}$/; // printable ASCII, no spaces

export function toBig(amount: Amount, id?: string): bigint {
  if (typeof amount === 'bigint') {
    if (amount < 0n) throw new LedgerError('invalid_input', 'amount must not be negative', id);
    return amount;
  }
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new LedgerError('invalid_input', `amount must be a non-negative safe integer in minor units, got ${amount}`, id);
  }
  return BigInt(amount);
}

export function validateAccount(a: AccountInput): void {
  if (!a || !ID.test(a.id ?? '')) throw new LedgerError('invalid_input', 'account id must be 1-200 printable characters without spaces', a?.id);
  if (!/^[A-Z0-9]{2,12}$/.test(a.currency ?? '')) throw new LedgerError('invalid_input', `invalid currency "${a.currency}" (use upper case, e.g. NGN)`, a.id);
  if (!(a.type in NORMAL_BALANCE)) throw new LedgerError('invalid_input', `invalid account type "${a.type}"`, a.id);
}

export function kindOf(t: TransferInput): TransferKind {
  return t.kind ?? 'single';
}

export function validateTransfer(t: TransferInput): void {
  if (!t || !ID.test(t.id ?? '')) throw new LedgerError('invalid_input', 'transfer id must be 1-200 printable characters without spaces', t?.id);
  const kind = kindOf(t);
  if (!['single', 'pending', 'post', 'void'].includes(kind)) throw new LedgerError('invalid_input', `invalid kind "${kind}"`, t.id);
  const code = t.code ?? 1;
  if (!Number.isInteger(code) || code < 1 || code > 65535) throw new LedgerError('invalid_input', 'code must be 1 to 65535', t.id);
  if (kind === 'single' || kind === 'pending') {
    if (!t.debitAccountId || !t.creditAccountId) throw new LedgerError('invalid_input', 'debitAccountId and creditAccountId are required', t.id);
    if (t.debitAccountId === t.creditAccountId) throw new LedgerError('same_account', 'debit and credit accounts must differ', t.id);
    if (t.amount === undefined) throw new LedgerError('invalid_input', 'amount is required', t.id);
    if (toBig(t.amount, t.id) === 0n) throw new LedgerError('invalid_input', 'amount must be greater than zero', t.id);
    if (t.pendingId) throw new LedgerError('invalid_input', 'pendingId is only for post and void', t.id);
  } else {
    if (!t.pendingId) throw new LedgerError('invalid_input', `${kind} needs pendingId`, t.id);
    if (t.amount !== undefined) {
      const a = toBig(t.amount, t.id);
      if (kind === 'void') throw new LedgerError('invalid_input', 'void takes no amount', t.id);
      if (a === 0n) throw new LedgerError('invalid_input', 'post amount must be greater than zero', t.id);
    }
  }
  if (t.timeoutSeconds !== undefined) {
    if (kind !== 'pending') throw new LedgerError('invalid_input', 'timeoutSeconds is only for pending transfers', t.id);
    if (!Number.isInteger(t.timeoutSeconds) || t.timeoutSeconds < 0 || t.timeoutSeconds > 4294967295) {
      throw new LedgerError('invalid_input', 'timeoutSeconds must be a whole number of seconds', t.id);
    }
  }
}

/** Fields that identify a transfer for idempotency checks. */
export function sameTransfer(
  a: { kind: TransferKind; debitAccountId?: string; creditAccountId?: string; amount?: bigint; pendingId?: string; code: number; timeoutSeconds?: number },
  b: { kind: TransferKind; debitAccountId?: string; creditAccountId?: string; amount?: bigint; pendingId?: string; code: number; timeoutSeconds?: number },
): boolean {
  const direct = a.kind === 'single' || a.kind === 'pending';
  return (
    a.kind === b.kind &&
    (a.pendingId ?? '') === (b.pendingId ?? '') &&
    a.code === b.code &&
    (!direct || (a.debitAccountId === b.debitAccountId && a.creditAccountId === b.creditAccountId && a.amount === b.amount)) &&
    (a.kind !== 'post' || a.amount === undefined || b.amount === undefined || a.amount === b.amount) &&
    (a.timeoutSeconds ?? 0) === (b.timeoutSeconds ?? 0)
  );
}

export function sameAccount(a: AccountInput, b: AccountInput): boolean {
  return a.currency === b.currency && a.type === b.type && Boolean(a.noOverdraft) === Boolean(b.noOverdraft);
}

/** Posted and available balances from raw totals, for an account's normal side. */
export function balanceFrom(
  accountId: string,
  currency: string,
  normal: 'debit' | 'credit',
  t: { debitsPosted: bigint; creditsPosted: bigint; debitsPending: bigint; creditsPending: bigint },
) {
  const posted = normal === 'credit' ? t.creditsPosted - t.debitsPosted : t.debitsPosted - t.creditsPosted;
  const outgoingPending = normal === 'credit' ? t.debitsPending : t.creditsPending;
  return { accountId, currency, ...t, posted, available: posted - outgoingPending };
}
