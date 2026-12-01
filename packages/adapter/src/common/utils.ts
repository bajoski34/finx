import * as crypto from 'node:crypto';
import { WebhookHeaders } from '@finxjs/core-domain';

/** ISO 4217 minor-unit exponents that are not 2. */
const EXPONENTS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0,
  UGX: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export function currencyExponent(currency: string): number {
  return EXPONENTS[currency.toUpperCase()] ?? 2;
}

/** 10050 GBP → "100.50". Uses integer maths so no floating-point drift. */
export function minorToDecimalString(amountMinor: number, currency: string): string {
  if (!Number.isInteger(amountMinor) || amountMinor < 0) {
    throw new RangeError(`amount must be a non-negative integer in minor units, got ${amountMinor}`);
  }
  const exp = currencyExponent(currency);
  if (exp === 0) return String(amountMinor);
  const s = String(amountMinor).padStart(exp + 1, '0');
  return `${s.slice(0, -exp)}.${s.slice(-exp)}`;
}

const DECIMAL = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * "100.50" GBP → 10050. Extra decimal places are truncated, never rounded up.
 * Throws on anything that is not a plain decimal (exponents, NaN, empty strings).
 */
export function decimalToMinor(amount: string | number, currency: string): number {
  const exp = currencyExponent(currency);
  const text = typeof amount === 'number' ? numberToPlainString(amount) : String(amount).trim();
  const m = DECIMAL.exec(text);
  if (!m) throw new RangeError(`not a decimal amount: ${JSON.stringify(amount)}`);
  const [, sign, whole, frac = ''] = m;
  const minor = Number(whole) * 10 ** exp + Number((frac + '0'.repeat(exp)).slice(0, exp) || 0);
  if (!Number.isSafeInteger(minor)) throw new RangeError(`amount out of range: ${JSON.stringify(amount)}`);
  return sign ? -minor : minor;
}

function numberToPlainString(n: number): string {
  // String() gives the shortest form that round-trips (2499.99 stays "2499.99"). Only tiny values
  // come back in exponent form; toFixed is safe for those because they have few significant digits.
  const s = String(n);
  if (!/e/i.test(s) || !Number.isFinite(n) || Math.abs(n) >= 1e21) return s;
  return n.toFixed(20).replace(/\.?0+$/, '');
}

/**
 * Constant-time string comparison without hashing. Both values are zero-padded to the same
 * length and compared in full before the lengths are checked, so a mismatch does not return
 * early or reveal how long the secret is.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  const len = Math.max(ab.length, bb.length, 1);
  const pa = Buffer.alloc(len);
  const pb = Buffer.alloc(len);
  ab.copy(pa);
  bb.copy(pb);
  const sameBytes = crypto.timingSafeEqual(pa, pb);
  return sameBytes && ab.length === bb.length;
}

/** Only allow https, except for local development hosts. Keys must never travel in plain text. */
export function assertSecureUrl(url: string, provider: string, allowInsecure = false): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${provider}: invalid URL ${url}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(local || allowInsecure)) {
    throw new Error(`${provider}: refusing to send credentials to non-https URL ${parsed.origin}`);
  }
}

/** Case-insensitive header lookup. */
export function header(headers: WebhookHeaders | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

/** Many APIs wrap resources as `{ data: { <key>: {...} } }` or `{ data: {...} }`. */
export function unwrap<T = any>(res: any, key?: string): T {
  const data = res && typeof res === 'object' && 'data' in res ? res.data : res;
  if (key && data && typeof data === 'object' && key in data) return data[key];
  return data;
}

/**
 * Merges provider-specific extras with the fields Finx validated. Validated fields that have a
 * value always win; extras only fill gaps. Use this instead of spreading providerOptions last.
 */
export function withExtras<T extends Record<string, any>>(extras: Record<string, any> | undefined, core: T): T {
  const out: Record<string, any> = { ...(extras ?? {}) };
  for (const [k, v] of Object.entries(core)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function requireField<T>(value: T | undefined | null, message: string, ErrorType: new (m: string) => Error): T {
  if (value === undefined || value === null || value === '') throw new ErrorType(message);
  return value;
}
