import { PricingError } from './errors';
import { Ratio, RoundingMode, currencyExponent, divRound, formatRatio, parseDecimal } from './money';
import { FxDetail, PricePlan } from './types';

const BPS = 10_000n;

/** The markup for a pair: an explicit request value, then the first matching plan rule, then the plan default. */
export function markupFor(plan: PricePlan, from: string, to: string, requested?: number): number {
  if (requested !== undefined) {
    if (!Number.isInteger(requested) || requested < 0 || requested >= 10_000) {
      throw new PricingError('invalid_input', 'fx.markupBps must be a whole number from 0 to 9999');
    }
    return requested;
  }
  const has = (v: string | string[] | undefined, c: string) => v === undefined || (Array.isArray(v) ? v : [v]).map((s) => s.toUpperCase()).includes(c);
  const rule = plan.fx?.rules?.find((r) => has(r.match?.from, from) && has(r.match?.to, to));
  return rule?.markupBps ?? plan.fx?.markupBps ?? 0;
}

/** `amount` (minor units of `from`) at `rate` (whole `to` per whole `from`), in minor units of `to`. */
export function convert(amount: bigint, rate: Ratio, from: string, to: string, rounding: RoundingMode, exponents?: Record<string, number>): bigint {
  const shift = currencyExponent(to, exponents) - currencyExponent(from, exponents);
  let num = amount * rate.num;
  let den = rate.den;
  if (shift >= 0) num *= 10n ** BigInt(shift);
  else den *= 10n ** BigInt(-shift);
  return divRound(num, den, rounding);
}

/**
 * Converts at the provider's rate less the markup. The markup is charged as a worse rate, the way
 * remittance customers see it, and the difference is reported as `margin`.
 */
export function priceFx(
  plan: PricePlan,
  amount: bigint,
  from: string,
  to: string,
  providerRate: string,
  requestedMarkup?: number,
  exponents?: Record<string, number>,
): FxDetail {
  const f = from.toUpperCase();
  const t = to.toUpperCase();
  if (f === t) throw new PricingError('invalid_input', 'fx.to must differ from the quote currency');
  const rate = parseDecimal(providerRate, 'fx.rate');
  const markupBps = markupFor(plan, f, t, requestedMarkup);
  const customer: Ratio = { num: rate.num * (BPS - BigInt(markupBps)), den: rate.den * BPS };
  const rounding = plan.fx?.rounding ?? 'down';
  const targetAmount = convert(amount, customer, f, t, rounding, exponents);
  const providerTargetAmount = convert(amount, rate, f, t, rounding, exponents);
  return {
    from: f,
    to: t,
    providerRate: formatRatio(rate, 12),
    customerRate: formatRatio(customer, 12),
    markupBps,
    targetAmount,
    providerTargetAmount,
    margin: providerTargetAmount - targetAmount,
  };
}
