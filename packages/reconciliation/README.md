# @finxjs/reconciliation

Check a provider's settlement report against your [Finx](https://github.com/bajoski34/finx) ledger and routing history. It finds missed webhooks, wrong amounts, money released that actually went out, and payouts made by a provider you never sent them to. It fixes only what is safe to fix, and leaves the rest for a person.

```bash
npm install @finxjs/reconciliation
```

No runtime dependencies. It works with `@finxjs/ledger` and `@finxjs/orchestration` through their public methods.

## From CSV to findings

```ts
import { reconcilePayouts, applyFixes, rowsFromCsv, toMinorUnits } from '@finxjs/reconciliation';

const rows = rowsFromCsv(await readFile('flutterwave-2026-12-01.csv', 'utf8'), (r) => ({
  reference: r['Reference'],
  amount: toMinorUnits(r['Amount'], r['Currency']),     // "1,500.50" -> 150050n, exactly
  currency: r['Currency'],
  status: r['Status'] === 'SUCCESSFUL' ? 'completed' : r['Status'] === 'FAILED' ? 'failed' : 'pending',
  fee: toMinorUnits(r['Fee'], r['Currency']),
}));

const result = await reconcilePayouts({ provider: 'flutterwave', rows, ledger, router });
console.log(result.bySeverity);   // { ok: 1180, fixable: 3, warning: 1, critical: 0 }
console.log(result.totals);       // { NGN: { paid: 48_200_350n, fees: 1_253_000n, rows: 1184 } }

const { applied, reroutable } = await applyFixes(result, { payouts, router });
```

`reconcilePayouts` only reads. Column names differ between providers and exports, so you map each row; `toMinorUnits` refuses anything ambiguous (more decimals than the currency has, exponents, stray symbols) instead of guessing, and `rowsFromCsv` names the row that failed.

## What it finds

| Finding | Severity | Meaning |
| --- | --- | --- |
| `matched`, `in_flight` | ok | Both sides agree |
| `ledger_behind` | **fixable** | The provider has a final result the ledger doesn't: a missed webhook |
| `ledger_ahead` | warning | The ledger settled it, the provider still shows it in flight |
| `missing_at_provider` | warning | In your `expected` list, not in the report |
| `missing_in_ledger` | critical | The provider paid a reference the ledger doesn't know |
| `amount_mismatch` | critical | Amount or currency differ |
| `paid_but_ledger_released` | critical | The provider paid, but the ledger released or reversed the money |
| `unexpected_provider` | critical | Paid by a provider the router never left it with: check for a double payout |
| `duplicate_in_report` | critical | Paid twice in the same report |

Each finding has a one-sentence `detail` for a report or ticket.

## Fixing

`applyFixes` acts only on `ledger_behind`. It records the outcome in the router and settles the ledger with `PayoutLedger.settle`, which is idempotent, so running reconciliation twice is safe. When a provider failed a payout that is still reserved and the router has another provider that supports the currency, the reservation is kept and the reference comes back in `reroutable`: call `router.payout()` with it instead of refunding the customer.

Critical findings are never changed automatically.

## Catching missed webhooks sooner

Settlement reports arrive daily. For the minutes in between, `PayoutRouter.sweep()` in `@finxjs/orchestration` asks providers about payouts that have been in flight too long:

```ts
setInterval(async () => {
  for (const r of await router.sweep({ olderThanMs: 15 * 60_000 })) {
    if (r.event) await payouts.settle(r.event);
    if (r.outcome === 'needs_manual_check') alert(`check ${r.reference} with ${r.provider}`);
  }
}, 5 * 60_000);
```
