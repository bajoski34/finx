import * as crypto from 'node:crypto';
import { PricingError } from './errors';
import { Quote } from './types';

/*
 * A quote shown to a customer must be honoured exactly, and must not be editable on its way
 * back. Signing turns it into an opaque token: the server can hand it to a browser or app,
 * then verify on confirmation that nothing changed and that it has not expired.
 */

const VERSION = 'q1';

/**
 * JSON with sorted keys, so the same quote always signs the same. Bigints are written as
 * {"$big":"123"}, which no string a customer supplies (in metadata, say) can be mistaken for.
 */
function canonical(value: unknown): string {
  if (typeof value === 'bigint') return `{"$big":${JSON.stringify(value.toString())}}`;
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => (value as any)[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function revive(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const big = (value as Record<string, unknown>)['$big'];
    if (keys.length === 1 && typeof big === 'string' && /^\d+$/.test(big)) return BigInt(big);
  }
  return value;
}

function mac(secret: string | Buffer, payload: string): Buffer {
  return crypto.createHmac('sha256', secret).update(`${VERSION}.${payload}`).digest();
}

function checkSecret(secret: string | Buffer): void {
  if (!secret || (typeof secret === 'string' ? Buffer.byteLength(secret) : secret.length) < 32) {
    throw new PricingError('invalid_input', 'the quote signing secret must be at least 32 bytes');
  }
}

/** An opaque, tamper-evident token for a quote. */
export function signQuote(quote: Quote, secret: string | Buffer): string {
  checkSecret(secret);
  const payload = Buffer.from(canonical(quote)).toString('base64url');
  return `${VERSION}.${payload}.${mac(secret, payload).toString('base64url')}`;
}

/**
 * Returns the quote if the token is genuine and unexpired. Throws `quote_invalid` for a forged or
 * altered token and `quote_expired` once `expiresAt` has passed.
 */
export function verifyQuote(token: string, secret: string | Buffer, now: number = Date.now()): Quote {
  checkSecret(secret);
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3 || parts[0] !== VERSION) throw new PricingError('quote_invalid', 'not a quote token');
  const [, payload, sig] = parts;
  const expected = mac(secret, payload);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new PricingError('quote_invalid', 'quote signature does not match');
  }
  let quote: Quote;
  try {
    quote = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'), revive);
  } catch {
    throw new PricingError('quote_invalid', 'quote payload is unreadable');
  }
  if (!(Date.parse(quote.expiresAt) > now)) throw new PricingError('quote_expired', `quote ${quote.id} expired at ${quote.expiresAt}`);
  return quote;
}
