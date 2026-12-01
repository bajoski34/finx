export type PricingErrorCode =
  | 'invalid_input'
  | 'invalid_plan'
  | 'plan_not_found'
  | 'no_price'
  | 'fee_exceeds_amount'
  | 'quote_invalid'
  | 'quote_expired';

export class PricingError extends Error {
  constructor(
    public readonly code: PricingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PricingError';
  }
}
