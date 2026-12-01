import { PricingError } from './errors';

/** Integer amount in minor units. Numbers must be safe integers; use bigint above 2^53. */
export type Amount = number | bigint;

/**
 * half_up: 0.5 goes away from zero (commercial rounding).
 * half_even: 0.5 goes to the nearest even digit (banker's rounding, no upward bias over many fees).
 * up: any fraction rounds up (a fee is never undercharged).
 * down: any fraction is dropped (a customer never gets more than they are owed).
 */
export type RoundingMode = 'half_up' | 'half_even' | 'up' | 'down';

/** ISO 4217 minor-unit exponents that are not 2. */
const EXPONENTS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0,
  UGX: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export function currencyExponent(currency: string, overrides?: Record<string, number>): number {
  const c = currency.toUpperCase();
  return overrides?.[c] ?? EXPONENTS[c] ?? 2;
}

export function toBig(amount: Amount, what = 'amount'): bigint {
  if (typeof amount === 'bigint') {
    if (amount < 0n) throw new PricingError('invalid_input', `${what} must not be negative`);
    return amount;
  }
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new PricingError('invalid_input', `${what} must be a non-negative safe integer in minor units, got ${amount}`);
  }
  return BigInt(amount);
}

/** n / d for n >= 0, d > 0, rounded with `mode`. Pure integer maths. */
export function divRound(n: bigint, d: bigint, mode: RoundingMode): bigint {
  if (d <= 0n || n < 0n) throw new PricingError('invalid_input', 'divRound needs n >= 0 and d > 0');
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  switch (mode) {
    case 'down':
      return q;
    case 'up':
      return q + 1n;
    case 'half_up':
      return 2n * r >= d ? q + 1n : q;
    case 'half_even': {
      const twice = 2n * r;
      if (twice > d) return q + 1n;
      if (twice < d) return q;
      return q % 2n === 0n ? q : q + 1n;
    }
  }
}

/** A non-negative exact fraction. */
export interface Ratio {
  num: bigint;
  den: bigint;
}

/** Parses "1520.45" exactly. Exponents, signs and other forms are refused. */
export function parseDecimal(value: string | number, what = 'rate'): Ratio {
  const text = typeof value === 'number' ? String(value) : value.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new PricingError('invalid_input', `${what} must be a plain positive decimal like "1520.45", got ${JSON.stringify(value)}`);
  const frac = m[2] ?? '';
  const ratio = { num: BigInt(m[1] + frac), den: 10n ** BigInt(frac.length) };
  if (ratio.num === 0n) throw new PricingError('invalid_input', `${what} must be greater than zero`);
  return ratio;
}

/** A fraction as a decimal string, truncated to `places`. */
export function formatRatio(r: Ratio, places = 10): string {
  const scaled = (r.num * 10n ** BigInt(places)) / r.den;
  const s = scaled.toString().padStart(places + 1, '0');
  const whole = s.slice(0, -places);
  const frac = s.slice(-places).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/**
 * Splits `total` across `weights` so the parts always add up to exactly `total`.
 * Each part gets its floor share; the remaining units go to the largest remainders, ties in order.
 */
export function allocate(total: bigint, weights: Array<number | bigint>): bigint[] {
  if (weights.length === 0) throw new PricingError('invalid_input', 'allocate needs at least one weight');
  const w = weights.map((x) => {
    const b = typeof x === 'bigint' ? x : Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : NaN;
    if (typeof b !== 'bigint' || b < 0n) throw new PricingError('invalid_input', 'weights must be non-negative integers');
    return b;
  });
  const sum = w.reduce((a, b) => a + b, 0n);
  if (sum === 0n) throw new PricingError('invalid_input', 'weights must not all be zero');
  const parts = w.map((x) => (total * x) / sum);
  const remainders = w.map((x, i) => ({ i, r: (total * x) % sum }));
  let left = total - parts.reduce((a, b) => a + b, 0n);
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of remainders) {
    if (left === 0n) break;
    parts[i] += 1n;
    left -= 1n;
  }
  return parts;
}
