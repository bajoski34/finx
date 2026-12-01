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

/** "100.50" GBP → 10050. */
export function decimalToMinor(amount: string | number, currency: string): number {
  const exp = currencyExponent(currency);
  const [whole, frac = ''] = String(amount).split('.');
  return Number(whole) * 10 ** exp + Number((frac + '0'.repeat(exp)).slice(0, exp) || 0);
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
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

export function nowIso(): string {
  return new Date().toISOString();
}

export function requireField<T>(value: T | undefined | null, message: string, ErrorType: new (m: string) => Error): T {
  if (value === undefined || value === null || value === '') throw new ErrorType(message);
  return value;
}
