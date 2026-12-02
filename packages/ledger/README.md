# @finxjs/ledger

A double-entry ledger for [Finx](https://github.com/bajoski34/finx). It holds funds while a payout is in flight, then settles or releases them when the provider's webhook arrives. Storage is pluggable: in-memory, Postgres or TigerBeetle. Every driver passes the same conformance suite.

```bash
npm install @finxjs/ledger
```

No runtime dependencies. You bring your own `pg` pool or `tigerbeetle-node` client.

## Why use it

- **Double-entry, integer-only.** Every entry is a set of legs that land together or not at all. Amounts are minor units held as `bigint`.
- **Two-phase transfers.** `reserve` holds money without moving it. `commit` settles it (in full or in part), and `release` gives it back. A reservation counts against the balance at once, so a wallet can't be spent twice while a payout is pending.
- **No overdrafts.** Accounts opened with `noOverdraft` can never go below zero, counting reservations. The guarantee holds under concurrency: the suite fires 40 parallel payouts at one wallet, and exactly the affordable ones succeed.
- **Safe retries.** Re-sending an entry with the same id does nothing. The same id with different amounts or accounts is an error, never a second posting.
- **Swap storage without changing code.** Start in memory, move to Postgres, scale to TigerBeetle.

## Quick start

```ts
import { Ledger, MemoryLedgerStore } from '@finxjs/ledger';

const ledger = new Ledger(new MemoryLedgerStore());

await ledger.openAccounts([
  { id: 'wallet:ada', currency: 'NGN', type: 'liability', noOverdraft: true }, // what you owe Ada
  { id: 'float:NGN', currency: 'NGN', type: 'asset' },                         // your money at the provider
  { id: 'fees:NGN', currency: 'NGN', type: 'revenue' },
]);

// Ada deposits ₦10,000.00
await ledger.record({ id: 'deposit-1', legs: [{ debit: 'float:NGN', credit: 'wallet:ada', amount: 1_000_000 }] });

// Hold a ₦5,000.00 payout plus a ₦50.00 fee
await ledger.reserve({
  id: 'payout:inv-42',
  legs: [
    { debit: 'wallet:ada', credit: 'float:NGN', amount: 500_000 },
    { debit: 'wallet:ada', credit: 'fees:NGN', amount: 5_000 },
  ],
});

await ledger.balance('wallet:ada'); // { posted: 1000000n, available: 495000n, ... }

await ledger.commit('payout:inv-42');  // provider confirmed: money moves
// or: await ledger.release('payout:inv-42');  // provider failed: money comes back
```

## Payouts end to end

`PayoutLedger` connects the ledger to any Finx adapter's webhooks:

```ts
import { createAdapter } from '@finxjs/adapters';
import { Ledger, PayoutLedger, PostgresLedgerStore } from '@finxjs/ledger';

const flw = createAdapter('flutterwave', { secretKey: process.env.FLW_SECRET_KEY!, webhookSecretHash: process.env.FLW_SECRET_HASH });
const payouts = new PayoutLedger(ledger, {
  floatAccount: (currency) => `float:${currency}`,
  feeAccount: (currency) => `fees:${currency}`,
});

// 1. Hold the money first, then ask the provider to send it
await payouts.reserve({ reference: 'inv-42', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'NGN', fee: 5_000 });
try {
  await flw.createPayout({ reference: 'inv-42', amount: 500_000, currency: 'NGN', beneficiary });
} catch (e) {
  // A ConfigError or 4xx means nothing was sent: give the money back.
  // On a timeout, keep the hold and wait for the webhook or getPayout.
  if (isDefinitelyNotSent(e)) await payouts.release('inv-42');
  throw e;
}

// 2. In your webhook handler, after verifyWebhook
const outcome = await payouts.settle(flw.mapWebhook(JSON.parse(rawBody)));
// { action: 'posted' | 'voided' | 'reversed', reference } or { action: 'ignored', reason }
```

| Webhook | Ledger action |
|---|---|
| `events.payout.completed` | Commit the reservation |
| `events.payout.failed` / `cancelled` | Release the reservation |
| `events.payout.reversed`, or a failure after the payout completed | Record a reversal that puts the money back. The fee is kept unless `refundFeeOnReversal`. A reversal of a payout still reserved releases it |

`events.transfer.completed` and `events.transfer.failed` (emitted by Finx 0.4 and earlier) are still understood.

Duplicate webhooks are harmless: each action is idempotent.

Transaction codes: `1` payout, `2` fee, `3` payout reversal, `4` fee refund.

## Storage drivers

### Memory

```ts
new MemoryLedgerStore();
```

For tests, demos and single-process tools. Nothing is saved.

### Postgres

```ts
import { Pool } from 'pg';
import { PostgresLedgerStore } from '@finxjs/ledger';

const store = new PostgresLedgerStore({ pool: new Pool({ connectionString: process.env.DATABASE_URL }) });
await store.migrate(); // creates finx_ledger_accounts and finx_ledger_transfers; safe on every start
```

- **Atomic batches:** each batch runs in one transaction that locks every account it touches, in id order. Concurrent payouts queue rather than overspend or deadlock.
- **Database-level checks:** balances can't go negative, and a reservation can be settled only once (a unique index).
- **Automatic retries:** deadlocks, serialization failures and concurrent duplicate inserts are retried.
- **Expiry:** reservations with a timeout are released by a single sweep statement before each write.
- **Table names:** use `tablePrefix` to change them (letters, digits and underscores only).

### TigerBeetle

```ts
import { createClient } from 'tigerbeetle-node'; // 0.18 or later
import { TigerBeetleLedgerStore } from '@finxjs/ledger';

const store = new TigerBeetleLedgerStore({
  client: createClient({ cluster_id: 0n, replica_addresses: process.env.TB_ADDRESS ?? '127.0.0.1:3000' }), // addresses: one comma-separated string
  currencies: { USDC: 100001, USDT: 100002 }, // ISO 4217 currencies are mapped already (NGN → 566, ...)
  metadata: yourDurableMetadataStore,           // see below
});
```

- **What TigerBeetle enforces:** balances, `noOverdraft` limits (through its account flags), two-phase transfers, and atomic batches (sent as linked events).
- **IDs:** Finx string ids map to stable 128-bit ids through `tbId(id)`. The same Finx id always gives the same TigerBeetle id, which is what makes retries safe.
- **Ledger numbers:** each currency is its own TigerBeetle ledger, using its ISO 4217 numeric code. Add tokens and stablecoins with `currencies`.
- **Metadata:** TigerBeetle stores only numbers, so names, currencies and metadata live in a `LedgerMetadataStore`. The default is in-memory. With more than one server, use `PostgresMetadataStore` so every server resolves the same names:

  ```ts
  import { TigerBeetleLedgerStore, PostgresMetadataStore } from '@finxjs/ledger';

  const metadata = new PostgresMetadataStore({ pool });
  await metadata.migrate();
  const store = new TigerBeetleLedgerStore({ client, metadata });
  ```

  Or implement the five-method `LedgerMetadataStore` interface on another database.
- **Expiry:** TigerBeetle releases expired reservations on its own schedule, so for a short while a balance may still show an expired hold.

## Testing your own driver

`src/testing/conformance.ts` holds the behaviour every store must have: atomic batches, idempotency, overdraft limits under concurrency, reservations, partial posts and expiry. Run it against your driver to plug in Blnk, Formance or anything else.

```ts
ledgerConformance('my-store', { make: async () => new MyStore(), advance: sleep, releasesExpiredBalancesImmediately: true, concurrent: true, prefix: () => uniqueId() });
```

## Errors

Every failure is a `LedgerError` with a `code`:

- `insufficient_funds`
- `account_not_found`
- `currency_mismatch`
- `exists_with_different_fields`
- `pending_already_posted`
- `pending_already_voided`
- `pending_expired`
- `post_exceeds_pending`
- `invalid_input`
- `same_account`
- `store_error`

ISC licensed. Part of [Finx](https://github.com/bajoski34/finx).
