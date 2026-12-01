import { feeFor, matches, priceFees, validatePlan } from './fees';
import { PricePlan } from './types';

describe('feeFor', () => {
  it('prices fixed and percent fees with explicit rounding', () => {
    expect(feeFor({ type: 'fixed', amount: 10_000 }, 123n, 'half_up')).toBe(10_000n);
    expect(feeFor({ type: 'percent', bps: 150 }, 10_000_000n, 'half_up')).toBe(150_000n);
    expect(feeFor({ type: 'percent', bps: 150, plus: 10_000 }, 10_000_000n, 'half_up')).toBe(160_000n);
    expect(feeFor({ type: 'percent', bps: 150 }, 333n, 'half_up')).toBe(5n);
    expect(feeFor({ type: 'percent', bps: 150 }, 333n, 'down')).toBe(4n);
    expect(feeFor({ type: 'percent', bps: 5000 }, 1n, 'half_even')).toBe(0n);
    expect(feeFor({ type: 'percent', bps: 5000 }, 3n, 'half_even')).toBe(2n);
  });

  const tiers = [{ upTo: 100_000, bps: 200 }, { upTo: 1_000_000, bps: 100 }, { bps: 50 }];

  it('prices the whole amount at its band for volume tiers, with inclusive upper bounds', () => {
    expect(feeFor({ type: 'tiered', mode: 'volume', tiers }, 100_000n, 'half_up')).toBe(2_000n);
    expect(feeFor({ type: 'tiered', mode: 'volume', tiers }, 100_001n, 'half_up')).toBe(1_000n);
    expect(feeFor({ type: 'tiered', mode: 'volume', tiers }, 2_000_000n, 'half_up')).toBe(10_000n);
    expect(feeFor({ type: 'tiered', mode: 'volume', tiers: [{ upTo: 100, fixed: 7 }, { bps: 100, fixed: 3 }] }, 200n, 'half_up')).toBe(5n);
  });

  it('prices each slice at its own rate for graduated tiers, rounding once', () => {
    // 100,000 at 2% + 900,000 at 1% + 500,000 at 0.5%
    expect(feeFor({ type: 'tiered', mode: 'graduated', tiers }, 1_500_000n, 'half_up')).toBe(13_500n);
    expect(feeFor({ type: 'tiered', mode: 'graduated', tiers }, 50_000n, 'half_up')).toBe(1_000n);
    expect(feeFor({ type: 'tiered', mode: 'graduated', tiers }, 100_000n, 'half_up')).toBe(2_000n);
  });
});

describe('matching and fee lines', () => {
  const plan: PricePlan = {
    id: 'p',
    version: 1,
    rules: [
      { name: 'processing', match: { kind: 'payout', currency: 'NGN' }, fee: { type: 'percent', bps: 150, plus: 10_000 }, max: 500_000 },
      { name: 'processing', match: { kind: 'payout' }, fee: { type: 'percent', bps: 100 }, min: 100 },
      { name: 'instant', match: { rail: 'instant' }, fee: { type: 'fixed', amount: 5_000 }, split: [{ account: 'platform', weight: 80 }, { account: 'partner:acme', weight: 20 }] },
      { name: 'large', match: { minAmount: 100_000_000 }, fee: { type: 'fixed', amount: 0 } },
    ],
  };

  it('uses the first matching rule per fee name, applies caps and splits', () => {
    const lines = priceFees(plan, { kind: 'payout', amount: 10_000_000, currency: 'ngn', rail: 'instant' }, 10_000_000n);
    expect(lines.map((l) => [l.name, l.amount, l.rule])).toEqual([['processing', 160_000n, 0], ['instant', 5_000n, 2]]);
    expect(lines[1].allocations).toEqual([{ account: 'platform', amount: 4_000n }, { account: 'partner:acme', amount: 1_000n }]);
    expect(priceFees(plan, { kind: 'payout', amount: 1, currency: 'NGN' }, 50_000_000n)[0].amount).toBe(500_000n); // capped
    expect(priceFees(plan, { kind: 'payout', amount: 1, currency: 'USD' }, 1_000n)[0]).toMatchObject({ amount: 100n, rule: 1 }); // min
    expect(priceFees(plan, { kind: 'collection', amount: 1, currency: 'NGN' }, 1_000n)).toEqual([]);
  });

  it('matches on every field, case-insensitively for codes', () => {
    const req = { kind: 'payout' as const, amount: 1, currency: 'NGN', rail: 'bank', country: 'ng', merchantId: 'm1' };
    expect(matches({ country: 'NG', currency: ['ngn', 'GHS'], merchantId: 'm1' }, req, 1n)).toBe(true);
    expect(matches({ rail: 'instant' }, req, 1n)).toBe(false);
    expect(matches({ minAmount: 10, maxAmount: 20 }, req, 20n)).toBe(true);
    expect(matches({ minAmount: 10, maxAmount: 20 }, req, 21n)).toBe(false);
    expect(matches({ country: 'GH' }, { ...req, country: undefined }, 1n)).toBe(false);
  });
});

describe('validatePlan', () => {
  const ok: PricePlan = { id: 'p', version: 1, rules: [{ name: 'f', fee: { type: 'fixed', amount: 1 } }] };
  const bad: Array<[string, any]> = [
    ['no id', { ...ok, id: '' }],
    ['version 0', { ...ok, version: 0 }],
    ['fractional bps', { ...ok, rules: [{ name: 'f', fee: { type: 'percent', bps: 1.5 } }] }],
    ['negative fixed', { ...ok, rules: [{ name: 'f', fee: { type: 'fixed', amount: -1 } }] }],
    ['min above max', { ...ok, rules: [{ name: 'f', fee: { type: 'fixed', amount: 1 }, min: 5, max: 4 }] }],
    ['last tier bounded', { ...ok, rules: [{ name: 'f', fee: { type: 'tiered', mode: 'volume', tiers: [{ upTo: 10, bps: 1 }] } }] }],
    ['tiers not increasing', { ...ok, rules: [{ name: 'f', fee: { type: 'tiered', mode: 'volume', tiers: [{ upTo: 10 }, { upTo: 5 }, {}] } }] }],
    ['fixed in graduated', { ...ok, rules: [{ name: 'f', fee: { type: 'tiered', mode: 'graduated', tiers: [{ upTo: 10, fixed: 1 }, {}] } }] }],
    ['zero split', { ...ok, rules: [{ name: 'f', fee: { type: 'fixed', amount: 1 }, split: [{ account: 'a', weight: 0 }] }] }],
    ['unknown type', { ...ok, rules: [{ name: 'f', fee: { type: 'magic' } }] }],
    ['bad bearer', { ...ok, rules: [{ name: 'f', fee: { type: 'fixed', amount: 1 }, bearer: 'nobody' }] }],
  ];
  it.each(bad)('rejects a plan with %s', (_label, plan) => {
    expect(() => validatePlan(plan)).toThrow(expect.objectContaining({ code: 'invalid_plan' }));
  });
  it('accepts a sound plan', () => expect(() => validatePlan(ok)).not.toThrow());
});
