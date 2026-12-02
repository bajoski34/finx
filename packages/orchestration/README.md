# @finxjs/orchestration

Payout routing and failover for [Finx](https://github.com/bajoski34/finx). Send each payout through the cheapest or most reliable provider that can take it, move to the next one when a provider refuses, and never resend a payout on a guess.

```bash
npm install @finxjs/orchestration @finxjs/adapters
```

No runtime dependencies. Bring your own `pg` pool if you use the Postgres store.

## The rule that keeps money safe

Failover is easy to get wrong. If provider A times out, it may still have sent the money; trying provider B "to be safe" can pay the beneficiary twice. So the router sorts every outcome into one of three kinds:

| What happened | Kind | What the router does |
| --- | --- | --- |
| 4xx (bad request, auth, insufficient balance), 429, not supported, misconfigured, or the provider says `failed` straight away | **refused** | Tries the next provider |
| Accepted (`pending`, `NEW`, ...) | **submitted** | Stops. The webhook tells you how it ended |
| Timeout, network error, 5xx, 409 duplicate, or an unexpected throw | **unknown** | Stops, and keeps the reference with that provider until you know |

Each reference is remembered with every provider it was sent to. Calling `payout()` again with the same request never resends: it returns the earlier result. Only a **confirmed** failure, from a webhook or from `resolve()`, frees the reference, and then the next `payout()` call tries a provider it hasn't used yet.

A provider can still change its mind. If one reports success after confirming a failure, the attempt becomes a **conflict**: the beneficiary may have been paid twice (if the payout was rerouted) or paid with money already released. A conflict is final. `payout()` returns `conflict` for that reference, nothing is rerouted or settled automatically, and `onConflict` is called once so you can alert a person.

A step before the money call (an auth token, a record the payment needs) that fails, even by timing out, throws `NotSentError` from the adapter. Nothing can have been paid, so the router treats it as a refusal.

## Returns after completion

Some providers send no webhook when a completed payout comes back. `monitorSettled()` asks the provider about payouts completed in the last 14 days (by default) and turns any return into a reversal, with the event that books it. Run it a few times a day; it pages with `cursor`. The gateway does this every 6 hours.

## Routing a payout

```ts
import { createAdapter } from '@finxjs/adapters';
import { PayoutRouter, PostgresRouteStore } from '@finxjs/orchestration';

const store = new PostgresRouteStore({ pool });
await store.migrate();

const router = new PayoutRouter({
  store,
  strategy: 'cheapest',                       // or 'reliable', 'priority', or your own comparator
  routes: [
    {
      provider: 'flutterwave',
      adapter: createAdapter('flutterwave', { secretKey, webhookSecretHash }),
      currencies: ['NGN', 'GHS', 'KES'],
      cost: (r) => 1_000 + Math.round(r.amount * 0.001),   // what Flutterwave charges you
    },
    {
      provider: 'nuvion',
      adapter: createAdapter('nuvion', { apiKey, webhookSecret }),
      currencies: ['NGN', 'GBP'],
      maxAmount: 50_000_000,
      prepare: (r) => ({ ...r, sourceAccountId: process.env.NUVION_NGN_ACCOUNT }),
    },
  ],
});

const result = await router.payout({ reference: 'inv-42', amount: 400_000, currency: 'NGN', beneficiary });
```

| `result.status` | Meaning | You should |
| --- | --- | --- |
| `submitted` / `completed` | A provider has it | Wait for the webhook |
| `unknown` | A provider may have it | Check with `result.provider` (dashboard or `getPayout`), then call `resolve()` |
| `not_sent` | Nobody took it; no money moved | Release the reservation, tell the customer. `result.candidates` says why each route was skipped |
| `reversed` | It completed, then came back | Decide by hand; the router won't resend it on its own |

`router.plan(request)` shows the ranking without sending anything: each route's cost, success rate and circuit state, and the reason any route was ruled out (`currency`, `country`, `above_max`, `circuit_open`, ...). It's useful for an admin screen or for explaining a routing decision to support.

## Learning from webhooks

```ts
inbox.on('events.payout.failed', async (event) => {
  const { canReroute } = await router.observe(event);
  if (canReroute) {
    const next = await router.payout(await loadPayoutRequest(event.data.reference));
    if (next.status !== 'not_sent') return;   // another provider has it: keep the money reserved
  }
  await payouts.settle(event);                 // release the reservation
});
inbox.on('events.payout.completed', async (event) => {
  await router.observe(event);
  await payouts.settle(event);
});
```

`observe` updates the attempt and the provider's health. `canReroute` is true only when no provider has the payout and an untried route supports its currency. A failure after a completion is recorded as a reversal and is never rerouted automatically.

## Payouts stuck in flight

Webhooks get lost. `sweep()` finds payouts that have been submitted or unknown for longer than `olderThanMs` (15 minutes by default) and asks the provider what happened: `adapter.getPayout()` when the provider returned an id, or a `lookup` function you supply when it didn't (for example after a timeout).

```ts
for (const r of await router.sweep({ olderThanMs: 15 * 60_000 })) {
  if (r.event) await payouts.settle(r.event);                 // completed or failed: settle the ledger
  if (r.canReroute) await router.payout(await loadPayoutRequest(r.reference));
  if (r.outcome === 'needs_manual_check') alert(r);           // no id and no lookup
}
```

Outcomes are `completed`, `failed`, `still_pending`, `needs_manual_check` and `check_failed` (the status call itself failed; nothing was changed). For daily settlement reports, see [`@finxjs/reconciliation`](../reconciliation/README.md).

## Health and circuit breakers

Success is tracked per **corridor** (provider and currency: a provider can be fine for NGN and down for KES). When at least half of the last outcomes in a corridor failed (after 10 samples), its circuit opens and the router skips it. After 30 seconds, one probe payout is let through: success closes the circuit, failure keeps it open. Tune it with `health: { windowSize, minSamples, failureRateToOpen, cooldownMs }`, and set `minSuccessRate` to skip corridors that work but too rarely.

Each payout counts once: an accepted payout counts as a success, and if its webhook later says it failed, that success becomes a failure. Health lives in memory, so each server learns on its own. Routing state (which provider has which reference) lives in the store and is shared.

## Storage

| Store | Use it for | Notes |
| --- | --- | --- |
| `MemoryRouteStore` (default) | tests, one server | |
| `PostgresRouteStore` | production, many servers | One atomic statement per change: one server routes a reference at a time, and a webhook racing a new attempt is never lost |

Write your own by implementing `RouteStore`; the conformance suite in the repo checks the guarantees, including 20 servers racing for one reference.
