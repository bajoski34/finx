export type LedgerErrorCode =
  | 'invalid_input'
  | 'account_not_found'
  | 'transfer_not_found'
  | 'insufficient_funds'
  | 'currency_mismatch'
  | 'same_account'
  | 'exists_with_different_fields'
  | 'pending_not_found'
  | 'pending_already_posted'
  | 'pending_already_voided'
  | 'pending_expired'
  | 'post_exceeds_pending'
  | 'store_error';

export class LedgerError extends Error {
  constructor(
    public readonly code: LedgerErrorCode,
    message: string,
    /** The transfer or account id the error is about, when there is one. */
    public readonly id?: string,
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}
