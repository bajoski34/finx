import { Pricing } from './pricing';
import { PricePlan } from './types';

const standard: PricePlan = {
  id: 'standard',
  version: 2,
  rules: [
    { name: 'processing', match: { kind: 'payout', currency: 'NGN' }, fee: { type: 'percent', bps: 150, plus: 10_000 }, max: 500_000 },
    { name: 'instant', match: { kind: 'payout', rail: 'instant' }, fee: { type: 'fixed', amount: 5_000 }, split: [{ account: 'platform', weight: 80 }, { account: 'partner:acme', weight: 20 }] },
  ],
  fx: { markupBps: 100, rules: [{ match: { from: 'NGN', to: 'GBP' }, markupBps: 150 }] },
};
const standardV1: PricePlan = { id: 'standard', version: 1, rules: [{ name: 'processing', fee: { type: 'fixed', amount: 2_500 } }] };
const recipientPays: PricePlan = { id: 'net', version: 1, rules: [{ name: 'processing', fee: { type: 'percent', bps: 100 }, bearer: 'recipient' }] };

const clock = Date.parse('2026-12-01T12:00:00Z');
const pricing = new Pricing({
  plans: [standardV1, standard, recipientPays],
  defaultPlanId: 'standard',
  merchantPlans: { 'merchant-net': 'net' },
  quoteTtlSeconds: 120,
  now: () => clock,
});

describe('Pricing.quote', () => {
  it('adds sender fees on top and records the plan version', () => {
    const q = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', rail: 'instant' });
    expect(q).toMatchObject({
      planId: 'standard',
      planVersion: 2,
      amount: 10_000_000n,
      senderFees: 165_000n,
      recipientFees: 0n,
      debitAmount: 10_165_000n,
      netAmount: 10_000_000n,
      creditAmount: 10_000_000n,
      creditCurrency: 'NGN',
      createdAt: '2026-12-01T12:00:00.000Z',
      expiresAt: '2026-12-01T12:02:00.000Z',
    });
    expect(q.id).toMatch(/^qt_/);
    expect(q.id).not.toBe(pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN' }).id);
  });

  it('takes recipient fees out of the amount, via the merchant\'s plan', () => {
    const q = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', merchantId: 'merchant-net' });
    expect(q).toMatchObject({ planId: 'net', recipientFees: 100_000n, debitAmount: 10_000_000n, netAmount: 9_900_000n, creditAmount: 9_900_000n });
  });

  it('can price with an older plan version', () => {
    expect(pricing.quote({ kind: 'payout', amount: 1_000_000, currency: 'NGN', planVersion: 1 })).toMatchObject({ planVersion: 1, senderFees: 2_500n });
  });

  it('refuses a quote that would leave the recipient nothing', () => {
    expect(() => pricing.quote({ kind: 'payout', amount: 50, currency: 'NGN', planId: 'net', planVersion: 1 })).not.toThrow();
    const greedy = new Pricing({ plans: [{ id: 'g', version: 1, rules: [{ name: 'f', fee: { type: 'fixed', amount: 100 }, bearer: 'recipient' }] }], defaultPlanId: 'g' });
    expect(() => greedy.quote({ kind: 'payout', amount: 100, currency: 'NGN' })).toThrow(expect.objectContaining({ code: 'fee_exceeds_amount' }));
  });

  it('validates requests and configuration', () => {
    expect(() => pricing.quote({ kind: 'payout', amount: 0, currency: 'NGN' })).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => pricing.quote({ kind: 'payout', amount: 1.5, currency: 'NGN' })).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => pricing.quote({ kind: 'refund' as any, amount: 1, currency: 'NGN' })).toThrow();
    expect(() => pricing.quote({ kind: 'payout', amount: 1, currency: 'NGN', planId: 'nope' })).toThrow(expect.objectContaining({ code: 'plan_not_found' }));
    expect(() => new Pricing({ plans: [standard, standard], defaultPlanId: 'standard' })).toThrow(/listed twice/);
    expect(() => new Pricing({ plans: [standard], defaultPlanId: 'missing' })).toThrow(expect.objectContaining({ code: 'plan_not_found' }));
    expect(() => new Pricing({ plans: [standard], defaultPlanId: 'standard', merchantPlans: { m: 'x' } })).toThrow(expect.objectContaining({ code: 'plan_not_found' }));
  });
});

describe('FX quotes', () => {
  it('converts at the provider rate less the pair markup and reports the margin', () => {
    // ₦100,000.00 to GBP at 0.00052 with a 1.5% markup
    const q = pricing.quote({ kind: 'transfer', amount: 10_000_000, currency: 'NGN', fx: { to: 'gbp', rate: '0.00052' } });
    expect(q.fx).toEqual({
      from: 'NGN',
      to: 'GBP',
      providerRate: '0.00052',
      customerRate: '0.0005122',
      markupBps: 150,
      targetAmount: 5_122n,
      providerTargetAmount: 5_200n,
      margin: 78n,
    });
    expect(q).toMatchObject({ creditAmount: 5_122n, creditCurrency: 'GBP' });
  });

  it('handles currencies with different minor units', () => {
    // $100.00 to yen at 151.25, no markup: ¥15,125
    const q = pricing.quote({ kind: 'transfer', amount: 10_000, currency: 'USD', fx: { to: 'JPY', rate: '151.25', markupBps: 0 } });
    expect(q.fx).toMatchObject({ targetAmount: 15_125n, margin: 0n });
    // ¥15,125 back to dollars at 0.0066: $99.82 (rounded down)
    const back = pricing.quote({ kind: 'transfer', amount: 15_125, currency: 'JPY', fx: { to: 'USD', rate: '0.0066', markupBps: 0 } });
    expect(back.fx?.targetAmount).toBe(9_982n);
  });

  it('converts what is left after recipient fees and falls back to the plan default markup', () => {
    const q = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', merchantId: 'merchant-net', fx: { to: 'USD', rate: '0.00065' } });
    expect(q.netAmount).toBe(9_900_000n);
    expect(q.fx?.markupBps).toBe(0); // plan "net" has no fx settings
    const std = pricing.quote({ kind: 'transfer', amount: 10_000_000, currency: 'NGN', fx: { to: 'USD', rate: '0.00065' } });
    expect(std.fx?.markupBps).toBe(100);
  });

  it('refuses bad rates and pairs', () => {
    expect(() => pricing.quote({ kind: 'transfer', amount: 1, currency: 'NGN', fx: { to: 'NGN', rate: '1' } })).toThrow();
    expect(() => pricing.quote({ kind: 'transfer', amount: 1, currency: 'NGN', fx: { to: 'GBP', rate: '1e-4' } })).toThrow();
    expect(() => pricing.quote({ kind: 'transfer', amount: 1, currency: 'NGN', fx: { to: 'GBP', rate: '0.00052', markupBps: 10_000 } })).toThrow();
    expect(() => pricing.quote({ kind: 'transfer', amount: 1, currency: 'NGN', fx: { to: 'GBP', rate: '0.00052' } })).toThrow(expect.objectContaining({ code: 'fee_exceeds_amount' }));
  });
});
