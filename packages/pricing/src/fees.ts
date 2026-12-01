import { PricingError } from './errors';
import { Amount, RoundingMode, allocate, divRound, toBig } from './money';
import { FeeFormula, FeeLine, FeeRule, PricePlan, QuoteRequest, RuleMatch } from './types';

const BPS = 10_000n;

const list = <T>(v: T | T[] | undefined): T[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);
const upper = (v: string | string[] | undefined) => list(v)?.map((s) => s.toUpperCase());

function checkBps(bps: unknown, where: string): void {
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 100_000) {
    throw new PricingError('invalid_plan', `${where}: bps must be a whole number from 0 to 100000`);
  }
}

function checkAmount(a: Amount | undefined, where: string): void {
  if (a === undefined) return;
  try {
    toBig(a, where);
  } catch {
    throw new PricingError('invalid_plan', `${where} must be a non-negative integer in minor units`);
  }
}

/** Rejects a plan that would price wrongly, before it is ever used. */
export function validatePlan(plan: PricePlan): void {
  const p = `plan ${plan?.id}`;
  if (!plan?.id || typeof plan.id !== 'string') throw new PricingError('invalid_plan', 'plan id is required');
  if (!Number.isInteger(plan.version) || plan.version < 1) throw new PricingError('invalid_plan', `${p}: version must be a positive whole number`);
  if (!Array.isArray(plan.rules)) throw new PricingError('invalid_plan', `${p}: rules must be a list`);
  plan.rules.forEach((r, i) => {
    const w = `${p} rule ${i} (${r?.name})`;
    if (!r?.name) throw new PricingError('invalid_plan', `${w}: name is required`);
    if (r.bearer && r.bearer !== 'sender' && r.bearer !== 'recipient') throw new PricingError('invalid_plan', `${w}: bearer must be sender or recipient`);
    checkAmount(r.min, `${w} min`);
    checkAmount(r.max, `${w} max`);
    if (r.min !== undefined && r.max !== undefined && toBig(r.min) > toBig(r.max)) throw new PricingError('invalid_plan', `${w}: min is above max`);
    checkAmount(r.match?.minAmount, `${w} match.minAmount`);
    checkAmount(r.match?.maxAmount, `${w} match.maxAmount`);
    const f = r.fee as FeeFormula;
    if (f?.type === 'fixed') checkAmount(f.amount, `${w} amount`);
    else if (f?.type === 'percent') {
      checkBps(f.bps, w);
      checkAmount(f.plus, `${w} plus`);
    } else if (f?.type === 'tiered') {
      if (f.mode !== 'volume' && f.mode !== 'graduated') throw new PricingError('invalid_plan', `${w}: tiered mode must be volume or graduated`);
      if (!Array.isArray(f.tiers) || f.tiers.length === 0) throw new PricingError('invalid_plan', `${w}: tiers are required`);
      let prev = -1n;
      f.tiers.forEach((t, j) => {
        const last = j === f.tiers.length - 1;
        if (!last && t.upTo === undefined) throw new PricingError('invalid_plan', `${w}: only the last tier may leave upTo out`);
        if (last && t.upTo !== undefined) throw new PricingError('invalid_plan', `${w}: the last tier must leave upTo out so every amount is priced`);
        if (t.upTo !== undefined) {
          checkAmount(t.upTo, `${w} tier ${j} upTo`);
          if (toBig(t.upTo) <= prev) throw new PricingError('invalid_plan', `${w}: tier upTo values must increase`);
          prev = toBig(t.upTo);
        }
        if (t.bps !== undefined) checkBps(t.bps, `${w} tier ${j}`);
        checkAmount(t.fixed, `${w} tier ${j} fixed`);
        if (f.mode === 'graduated' && t.fixed !== undefined) throw new PricingError('invalid_plan', `${w}: graduated tiers take bps only`);
      });
    } else {
      throw new PricingError('invalid_plan', `${w}: fee.type must be fixed, percent or tiered`);
    }
    if (r.split) {
      if (!Array.isArray(r.split) || r.split.length === 0) throw new PricingError('invalid_plan', `${w}: split must list at least one account`);
      for (const s of r.split) {
        if (!s.account || !Number.isInteger(s.weight) || s.weight < 0) throw new PricingError('invalid_plan', `${w}: each split needs an account and a whole-number weight`);
      }
      if (r.split.every((s) => s.weight === 0)) throw new PricingError('invalid_plan', `${w}: split weights must not all be zero`);
    }
  });
  for (const fr of plan.fx?.rules ?? []) checkBps(fr.markupBps, `${p} fx rule`);
  if (plan.fx?.markupBps !== undefined) checkBps(plan.fx.markupBps, `${p} fx`);
}

export function matches(m: RuleMatch | undefined, req: QuoteRequest, amount: bigint): boolean {
  if (!m) return true;
  const inList = (want: string[] | undefined, have: string | undefined) => !want || (have !== undefined && want.includes(have));
  return (
    inList(list(m.kind), req.kind) &&
    inList(upper(m.currency), req.currency.toUpperCase()) &&
    inList(list(m.rail), req.rail) &&
    inList(upper(m.country), req.country?.toUpperCase()) &&
    inList(list(m.merchantId), req.merchantId) &&
    (m.minAmount === undefined || amount >= toBig(m.minAmount)) &&
    (m.maxAmount === undefined || amount <= toBig(m.maxAmount))
  );
}

/** The fee a formula gives for `amount`, rounded once at the end. */
export function feeFor(formula: FeeFormula, amount: bigint, rounding: RoundingMode): bigint {
  switch (formula.type) {
    case 'fixed':
      return toBig(formula.amount);
    case 'percent':
      return divRound(amount * BigInt(formula.bps), BPS, rounding) + (formula.plus === undefined ? 0n : toBig(formula.plus));
    case 'tiered': {
      if (formula.mode === 'volume') {
        const tier = formula.tiers.find((t) => t.upTo === undefined || amount <= toBig(t.upTo))!;
        return divRound(amount * BigInt(tier.bps ?? 0), BPS, rounding) + (tier.fixed === undefined ? 0n : toBig(tier.fixed));
      }
      // graduated: add up each slice exactly, then round once.
      let numerator = 0n;
      let floor = 0n;
      for (const t of formula.tiers) {
        const ceiling = t.upTo === undefined ? amount : toBig(t.upTo) < amount ? toBig(t.upTo) : amount;
        if (ceiling > floor) numerator += (ceiling - floor) * BigInt(t.bps ?? 0);
        if (t.upTo === undefined || toBig(t.upTo) >= amount) break;
        floor = toBig(t.upTo);
      }
      return divRound(numerator, BPS, rounding);
    }
  }
}

/** Every fee line for a request: for each fee name, the first matching rule wins. */
export function priceFees(plan: PricePlan, req: QuoteRequest, amount: bigint): FeeLine[] {
  const seen = new Set<string>();
  const lines: FeeLine[] = [];
  plan.rules.forEach((rule: FeeRule, index) => {
    if (seen.has(rule.name) || !matches(rule.match, req, amount)) return;
    seen.add(rule.name);
    let fee = feeFor(rule.fee, amount, rule.rounding ?? plan.rounding ?? 'half_up');
    if (rule.min !== undefined && fee < toBig(rule.min)) fee = toBig(rule.min);
    if (rule.max !== undefined && fee > toBig(rule.max)) fee = toBig(rule.max);
    if (fee === 0n) return;
    const split = rule.split ?? [{ account: 'platform', weight: 1 }];
    const parts = allocate(fee, split.map((s) => s.weight));
    lines.push({
      name: rule.name,
      amount: fee,
      currency: req.currency.toUpperCase(),
      bearer: rule.bearer ?? 'sender',
      allocations: split.map((s, i) => ({ account: s.account, amount: parts[i] })).filter((a) => a.amount > 0n),
      rule: index,
    });
  });
  return lines;
}
