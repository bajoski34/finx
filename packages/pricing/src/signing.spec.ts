import { Pricing } from './pricing';
import { signQuote, verifyQuote } from './signing';

const secret = 'test-secret-that-is-at-least-32-bytes-long';
const now = Date.parse('2026-12-01T12:00:00Z');
const pricing = new Pricing({
  plans: [{ id: 'p', version: 1, rules: [{ name: 'f', fee: { type: 'percent', bps: 100 } }] }],
  defaultPlanId: 'p',
  quoteTtlSeconds: 60,
  now: () => now,
});
const quote = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', metadata: { note: '500n', tricky: '{"$big":"1"}' } });

describe('quote signing', () => {
  it('round-trips a quote exactly, bigints included', () => {
    const back = verifyQuote(signQuote(quote, secret), secret, now + 1_000);
    expect(back).toEqual(quote);
    expect(typeof back.amount).toBe('bigint');
    expect(back.metadata).toEqual({ note: '500n', tricky: '{"$big":"1"}' });
  });

  it('signs the same quote the same way regardless of key order', () => {
    const reordered = Object.fromEntries(Object.entries(quote).reverse()) as typeof quote;
    expect(signQuote(reordered, secret)).toBe(signQuote(quote, secret));
  });

  it('rejects any change to the quote', () => {
    const [v, payload, sig] = signQuote(quote, secret).split('.');
    const tampered = Buffer.from(Buffer.from(payload, 'base64url').toString().replace('"10000000"', '"1"')).toString('base64url');
    expect(tampered).not.toBe(payload);
    expect(() => verifyQuote(`${v}.${tampered}.${sig}`, secret, now)).toThrow(expect.objectContaining({ code: 'quote_invalid' }));
  });

  it('rejects the wrong secret, garbage and expired quotes', () => {
    const token = signQuote(quote, secret);
    expect(() => verifyQuote(token, `${secret}-other`, now)).toThrow(expect.objectContaining({ code: 'quote_invalid' }));
    expect(() => verifyQuote('nonsense', secret, now)).toThrow(expect.objectContaining({ code: 'quote_invalid' }));
    expect(() => verifyQuote(`${token}x`, secret, now)).toThrow(expect.objectContaining({ code: 'quote_invalid' }));
    expect(() => verifyQuote(token, secret, now + 60_000)).toThrow(expect.objectContaining({ code: 'quote_expired' }));
  });

  it('refuses a weak secret', () => {
    expect(() => signQuote(quote, 'short')).toThrow(/32 bytes/);
  });
});
