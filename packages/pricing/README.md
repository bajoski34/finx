# @finxjs/pricing

Fees, markup and quotes for [Finx](https://github.com/bajoski34/finx). You describe your prices as versioned plans. Finx works out every fee and FX conversion in exact integer maths, splits revenue with partners down to the last kobo, and signs each quote so it can't be changed before the customer confirms it.

```bash
npm install @finxjs/pricing
```

No runtime dependencies. Works on its own, or with [`@finxjs/ledger`](../ledger/README.md) to hold a payout and its fees in one atomic entry.

## A plan

```ts
import { Pricing } from '@finxjs/pricing';

const pricing = new Pricing({
  defaultPlanId: 'standard',
  merchantPlans: { 'merchant-big': 'enterprise' },   // negotiated rates
  quoteTtlSeconds: 300,
  plans: [
    {
      id: 'standard',
      version: 3,                                     // quotes record the version that priced them
      rules: [
        // NGN payouts: 1.5% + ₦100, capped at ₦5,000
        { name: 'processing', match: { kind: 'payout', currency: 'NGN' }, fee: { type: 'percent', bps: 150, plus: 10_000 }, max: 500_000 },
        // everything else: 1%, at least 50 minor units
        { name: 'processing', match: { kind: 'payout' }, fee: { type: 'percent', bps: 100 }, min: 50 },
        // instant payouts: ₦50 extra, 80% to you, 20% to a partner
        {
          name: 'instant',
          match: { rail: 'instant' },
          fee: { type: 'fixed', amount: 5_000 },
          split: [{ account: 'platform', weight: 80 }, { account: 'partner:acme', weight: 20 }],
        },
      ],
      fx: { markupBps: 100, rules: [{ match: { from: 'NGN', to: 'GBP' }, markupBps: 150 }] },
    },
  ],
});
```

### Rules

- **Matching:** a rule applies when every `match` field fits the request: `kind`, `currency`, `rail`, `country`, `merchantId`, and `minAmount`/`maxAmount` (inclusive).
- **One line per name:** for each fee `name`, the **first** matching rule wins. List specific rules before general ones.
- **Fee formulas:**

  | Formula | Example |
  |---|---|
  | Fixed | `{ type: 'fixed', amount: 10_000 }` |
  | Percent, optionally plus a fixed part | `{ type: 'percent', bps: 150, plus: 10_000 }`. 150 bps = 1.5% |
  | Tiered | `{ type: 'tiered', mode: 'volume' \| 'graduated', tiers: [{ upTo, bps, fixed }, …, { bps }] }`. `volume` prices the whole amount at its band; `graduated` prices each slice at its own band's rate |

- **Caps:** `min` and `max` set a floor and a ceiling on the fee.
- **Rounding:** each rule can set `rounding`: `half_up` (the default), `half_even`, `up` or `down`. Maths is done on exact integers and rounded once.
- **Who pays:** `bearer: 'sender'` (the default) adds the fee on top; `'recipient'` takes it out of the amount.
- **Revenue share:** `split` divides the fee by weight. The parts always add up to exactly the fee: leftover units go to the largest remainders.
- **Validation:** a plan is checked when you create `Pricing`, so a typo (fractional bps, bands out of order, min above max) fails at start-up, not at payout time.

## A quote

```ts
const quote = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', rail: 'instant' });
// quote.fees          [{ name: 'processing', amount: 160000n, allocations: [{ account: 'platform', amount: 160000n }] },
//                      { name: 'instant', amount: 5000n, allocations: [{ account: 'platform', amount: 4000n }, { account: 'partner:acme', amount: 1000n }] }]
// quote.debitAmount   10165000n   what the sender pays
// quote.netAmount     10000000n   what is sent
// quote.creditAmount  10000000n   what the recipient receives
// quote.planVersion   3
// quote.expiresAt     five minutes from now
```

### Converting currencies

```ts
// ₦100,000.00 to GBP at the provider's rate of 0.00052, with the plan's 1.5% NGN→GBP markup
const q = pricing.quote({ kind: 'transfer', amount: 10_000_000, currency: 'NGN', fx: { to: 'GBP', rate: '0.00052' } });
q.fx; // { providerRate: '0.00052', customerRate: '0.0005122', markupBps: 150,
      //   targetAmount: 5122n, providerTargetAmount: 5200n, margin: 78n }   ← £51.22 to the customer, 78p to you
```

- **Exact rates:** pass rates as decimal strings. They're held as exact fractions, so `0.1 + 0.2` problems can't happen.
- **Mixed decimal places:** currencies with different minor units (JPY, KWD) convert correctly.
- **Never over-credit:** converted amounts round **down** by default, so the recipient is never credited more than you can pay.

## Signed quotes

A quote you show a customer must be honoured exactly, and must not be editable on its way back from a browser or app:

```ts
import { signQuote, verifyQuote } from '@finxjs/pricing';

const token = signQuote(quote, process.env.QUOTE_SECRET!);   // send this to the client
// ...the customer confirms...
const confirmed = verifyQuote(token, process.env.QUOTE_SECRET!); // throws quote_invalid if altered, quote_expired if late
```

The token is HMAC-SHA256 over a canonical encoding of the quote, so key order doesn't matter, and amounts round-trip exactly as `bigint`. The secret must be at least 32 bytes.

## With the ledger

```ts
import { payoutReservation } from '@finxjs/pricing';
import { PayoutLedger } from '@finxjs/ledger';

const quote = verifyQuote(token, secret);
await payouts.reserve(
  payoutReservation(quote, {
    reference: 'inv-42',
    fromAccountId: 'wallet:ada',
    feeAccount: (account, currency) => `revenue:${account}:${currency}`, // 'platform' → revenue:platform:NGN
  }),
);
await flw.createPayout({ reference: 'inv-42', amount: Number(quote.netAmount), currency: quote.currency, beneficiary });
```

The reservation holds exactly `quote.debitAmount`: the net amount goes to your float and each fee allocation goes to its revenue account, all in one atomic entry. The ledger entry records the quote id, plan id and plan version. When the provider's webhook arrives, `payouts.settle(event)` posts or releases all of it together.

## Errors

Every failure is a `PricingError` with a `code`:

- `invalid_plan`
- `plan_not_found`
- `invalid_input`
- `fee_exceeds_amount`
- `quote_invalid`
- `quote_expired`

ISC licensed. Part of [Finx](https://github.com/bajoski34/finx).
