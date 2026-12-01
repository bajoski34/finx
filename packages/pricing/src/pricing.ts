import * as crypto from 'node:crypto';
import { PricingError } from './errors';
import { priceFees, validatePlan } from './fees';
import { priceFx } from './fx';
import { toBig } from './money';
import { PricePlan, Quote, QuoteRequest } from './types';

export interface PricingOptions {
  plans: PricePlan[];
  /** Plan used when a request names none and the merchant has none. */
  defaultPlanId: string;
  /** Per-merchant plans, e.g. negotiated rates. */
  merchantPlans?: Record<string, string>;
  /** How long a quote can be honoured. Default 300 seconds. */
  quoteTtlSeconds?: number;
  /** Minor-unit exponents for currencies outside ISO 4217 (e.g. `{ USDC: 6 }` if you count micro-units). */
  exponents?: Record<string, number>;
  now?: () => number;
}

/**
 * Prices payouts, collections and conversions from versioned plans.
 *
 * Every number is an integer in minor units and every rounding is explicit, so a quote can be
 * reproduced exactly later from its plan id and version.
 */
export class Pricing {
  private readonly plans = new Map<string, PricePlan[]>();
  private readonly options: PricingOptions;

  constructor(options: PricingOptions) {
    this.options = options;
    for (const plan of options.plans) {
      validatePlan(plan);
      const versions = this.plans.get(plan.id) ?? [];
      if (versions.some((v) => v.version === plan.version)) throw new PricingError('invalid_plan', `plan ${plan.id} version ${plan.version} is listed twice`);
      versions.push(plan);
      versions.sort((a, b) => b.version - a.version);
      this.plans.set(plan.id, versions);
    }
    this.plan(options.defaultPlanId);
    for (const [m, id] of Object.entries(options.merchantPlans ?? {})) {
      if (!this.plans.has(id)) throw new PricingError('plan_not_found', `merchant ${m} uses unknown plan ${id}`);
    }
  }

  /** The latest version of a plan, or a specific one. */
  plan(id: string, version?: number): PricePlan {
    const versions = this.plans.get(id);
    const plan = version === undefined ? versions?.[0] : versions?.find((v) => v.version === version);
    if (!plan) throw new PricingError('plan_not_found', `plan ${id}${version ? ` version ${version}` : ''} not found`);
    return plan;
  }

  quote(req: QuoteRequest): Quote {
    if (!req || !['payout', 'collection', 'transfer', 'fx'].includes(req.kind)) throw new PricingError('invalid_input', 'kind must be payout, collection, transfer or fx');
    if (!/^[A-Za-z0-9]{2,12}$/.test(req.currency ?? '')) throw new PricingError('invalid_input', `invalid currency ${JSON.stringify(req.currency)}`);
    const amount = toBig(req.amount);
    if (amount === 0n) throw new PricingError('invalid_input', 'amount must be greater than zero');

    const planId = req.planId ?? (req.merchantId ? this.options.merchantPlans?.[req.merchantId] : undefined) ?? this.options.defaultPlanId;
    const plan = this.plan(planId, req.planVersion);
    const currency = req.currency.toUpperCase();
    const fees = priceFees(plan, req, amount);

    const senderFees = fees.filter((f) => f.bearer === 'sender').reduce((a, f) => a + f.amount, 0n);
    const recipientFees = fees.filter((f) => f.bearer === 'recipient').reduce((a, f) => a + f.amount, 0n);
    if (recipientFees >= amount) {
      throw new PricingError('fee_exceeds_amount', `fees taken from the amount (${recipientFees}) would leave the recipient nothing from ${amount}`);
    }
    const netAmount = amount - recipientFees;
    const fx = req.fx ? priceFx(plan, netAmount, currency, req.fx.to, req.fx.rate, req.fx.markupBps, this.options.exponents) : undefined;
    if (fx && fx.targetAmount === 0n) throw new PricingError('fee_exceeds_amount', 'the converted amount rounds to zero');

    const now = (this.options.now ?? Date.now)();
    return {
      id: `qt_${crypto.randomUUID()}`,
      planId: plan.id,
      planVersion: plan.version,
      kind: req.kind,
      currency,
      amount,
      fees,
      senderFees,
      recipientFees,
      debitAmount: amount + senderFees,
      netAmount,
      creditAmount: fx ? fx.targetAmount : netAmount,
      creditCurrency: fx ? fx.to : currency,
      ...(fx ? { fx } : {}),
      ...(req.rail ? { rail: req.rail } : {}),
      ...(req.country ? { country: req.country.toUpperCase() } : {}),
      ...(req.merchantId ? { merchantId: req.merchantId } : {}),
      ...(req.metadata ? { metadata: req.metadata } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (this.options.quoteTtlSeconds ?? 300) * 1000).toISOString(),
    };
  }
}
