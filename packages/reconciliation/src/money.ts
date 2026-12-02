/** Currencies whose minor unit isn't 1/100. Everything else uses 2 decimals. */
const EXPONENTS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export function currencyExponent(currency: string): number {
  return EXPONENTS[currency.toUpperCase()] ?? 2;
}

/**
 * Turns a decimal amount from a report ("1,500.50", "-20", "3.1") into exact minor units, without
 * floating point. Refuses anything ambiguous, including more decimals than the currency has.
 */
export function toMinorUnits(value: string | number, currency: string, exponent = currencyExponent(currency)): bigint {
  let s = typeof value === 'number' ? String(value) : value.trim();
  if (s.length > 64) throw new Error('amount is longer than 64 characters');
  if (/e/i.test(s)) throw new Error(`amount "${value}" uses an exponent; export plain decimals`);
  s = s.replace(/,/g, '');
  const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`"${value}" is not a decimal amount`);
  const [, sign, whole, frac = ''] = m;
  let end = frac.length;
  while (end > 0 && frac[end - 1] === '0') end--;
  const trimmed = frac.slice(0, end);
  if (trimmed.length > exponent) throw new Error(`"${value}" has more decimals than ${currency} allows`);
  const minor = BigInt(whole) * 10n ** BigInt(exponent) + BigInt((trimmed || '0').padEnd(exponent, '0') || '0');
  return sign === '-' ? -minor : minor;
}
