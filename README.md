# Finx

![Logo](art/logo.png)

[![CI](https://github.com/bajoski34/finx/actions/workflows/ci.yml/badge.svg)](https://github.com/bajoski34/finx/actions/workflows/ci.yml)
[![License: ISC](https://img.shields.io/badge/license-ISC-blue.svg)](LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

**Finx is an open-source toolkit for building fintech products on top of many payment providers through one interface.**

Write your payout, collection and virtual-account logic once against `RailAdapter`, then switch or combine providers (Flutterwave, Bridge, Nuvion, Sokin, and more) with configuration instead of rewrites. Amounts are always integers in minor units, every provider's errors look the same, and webhooks from every provider are verified and normalised into one event vocabulary.

> **Status: early (v0.x).** The adapter contract is settling and APIs may change between minor versions. Use the sandbox adapter freely; test real providers in their sandboxes before moving money.

---

## Providers

| Provider | Key | Rails | Payouts | Collections | Virtual accounts | Webhooks | Maturity |
|---|---|---|---|---|---|---|---|
| Sandbox | `sandbox` | all (mocked) | ✅ | ✅ | ✅ | ✅ | stable |
| [Flutterwave](https://developer.flutterwave.com) | `flutterwave` | card, bank transfer, mobile money, USSD | ✅ bank + mobile money | ✅ hosted checkout + refunds | ✅ NGN and more | ✅ `verif-hash` | beta |
| [Bridge](https://apidocs.bridge.xyz) | `bridge` | bank transfer, stablecoin, wallet | ✅ | ✅ deposit instructions | ✅ USD/EUR | ✅ RSA-signed | beta |
| [Nuvion](https://docs.nuvion.co) | `nuvion` | bank, mobile money, stablecoin, FX | ✅ | via account details | ✅ account details | ✅ HMAC-SHA256 | beta |
| [Sokin](https://docs.sokin.com) | `sokin` | bank transfer, FX | ✅ | – | – (issued at onboarding) | ✅ auth key | preview |
| [Jeeves](https://www.tryjeeves.com) | `jeeves` | bank, cards, stablecoin | – | – | – | – | planned |

**Maturity:** *stable* is tested and production-ready · *beta* is built against the provider's public docs and needs real sandbox mileage · *preview* works but some parts of the provider's API are undocumented · *planned* is listed so you can find it and help build it.

Jeeves does not publish a developer API yet, so its adapter is a placeholder that throws a clear `NotSupportedError`. If you have partner API access, [help wire it up](CONTRIBUTING.md#adding-or-improving-a-provider).

---

## Quick start

The packages run on Node.js 18+ and have no third-party runtime dependencies.

```bash
npm install @finxjs/adapters
```

### Or run it as an API, from any language

The gateway puts everything below behind one HTTP API: accounts, quotes and payouts with API keys, idempotency, safe failover and webhooks. It comes with Postgres in Docker Compose, and the sandbox provider is set up so you can try it without provider accounts.

```bash
git clone https://github.com/bajoski34/finx.git && cd finx
cp .env.example .env                                            # then set POSTGRES_PASSWORD
docker compose run --rm gateway node main.js keygen acme '*'   # put the record in FINX_API_KEYS in .env
docker compose up
```

```python
import requests, uuid

api = requests.Session()
api.headers["Authorization"] = "Bearer fx_..."          # the key keygen printed
base = "http://localhost:3000"

def post(path, body):
    r = api.post(base + path, json=body, headers={"Idempotency-Key": str(uuid.uuid4())})
    r.raise_for_status()
    return r.json()

post("/v1/accounts", {"id": "ada", "currency": "NGN"})
post("/v1/accounts/ada/fundings", {"amount": 1_000_000, "reference": "deposit-1"})
payout = post("/v1/payouts", {
    "reference": "inv-42", "account_id": "ada", "amount": 400_000, "currency": "NGN",
    "beneficiary": {"bank": {"bank_code": "044", "account_number": "0690000040"}},
})
print(payout["status"], payout["provider"])                # submitted sandbox
```

The OpenAPI document is served at `/openapi.json` and committed at [packages/contracts/openapi.json](packages/contracts/openapi.json), so you can generate a client for any language. See [apps/api-gateway](apps/api-gateway/README.md) for configuration.

### Working on Finx itself

Needs Node.js 20+:

```bash
git clone https://github.com/bajoski34/finx.git
cd finx
npm install
npm run ci          # lint + test + build every package
```

### Send a payout

```ts
import { createAdapter } from '@finxjs/adapters';

const nuvion = createAdapter('nuvion', {
  apiKey: process.env.NUVION_API_KEY!,
  entityId: process.env.NUVION_ENTITY_ID,
  accountId: process.env.NUVION_ACCOUNT_ID, // the account money leaves from
});

const payout = await nuvion.createPayout({
  amount: 10_000,              // £100.00, always minor units
  currency: 'GBP',
  reference: 'invoice-42',     // your id; used for idempotency where the provider supports it
  narration: 'Invoice 42',
  beneficiary: {
    name: 'Ada Lovelace',
    country: 'GB',
    bank: { sortCode: '040004', accountNumber: '12345678' },
  },
});

console.log(payout.status); // 'pending' | 'processing' | 'completed' | 'failed' | 'reversed' | 'cancelled'
```

Swap `'nuvion'` for `'bridge'` or `'sokin'` and the call shape stays the same. Anything provider-specific goes in `providerOptions`, so nothing is hidden from you.

### Receive webhooks from any provider

```ts
import express from 'express';
import { createAdapter } from '@finxjs/adapters';

const bridge = createAdapter('bridge', {
  apiKey: process.env.BRIDGE_API_KEY!,
  webhookPublicKey: process.env.BRIDGE_WEBHOOK_PUBLIC_KEY,
});

app.post('/webhooks/bridge', express.raw({ type: 'application/json' }), (req, res) => {
  const raw = req.body.toString('utf8'); // verify the raw body, never re-serialised JSON
  if (!bridge.verifyWebhook(req.header('x-webhook-signature') ?? '', raw, req.headers)) {
    return res.sendStatus(400);
  }
  const event = bridge.mapWebhook(JSON.parse(raw));
  // event.type is one of: events.payout.completed / failed / cancelled / reversed / pending,
  // events.virtual_account.credit, ... or events.<provider>.<raw type>
  res.sendStatus(200);
});
```

### Pick a provider by capability

```ts
import { findAdapters } from '@finxjs/adapters';

findAdapters({ currency: 'NGN', feature: 'payouts' }); // -> Flutterwave (and the sandbox)
findAdapters({ currency: 'GBP', feature: 'payouts' }); // -> Flutterwave, Nuvion, Sokin (and the sandbox)
findAdapters({ rail: 'stablecoin' });                  // -> Bridge, Nuvion manifests
```

### Keep a ledger of every payout

`@finxjs/ledger` is a double-entry ledger with two-phase transfers. A payout's amount is held the moment you create it, then settled or released by the provider's webhook. You can't spend the same balance twice, even under concurrency.

```ts
import { Ledger, PayoutLedger, PostgresLedgerStore } from '@finxjs/ledger';

const ledger = new Ledger(new PostgresLedgerStore({ pool }));        // or MemoryLedgerStore, TigerBeetleLedgerStore
const payouts = new PayoutLedger(ledger, { floatAccount: (c) => `float:${c}`, feeAccount: (c) => `fees:${c}` });

await payouts.reserve({ reference: 'inv-42', fromAccountId: 'wallet:ada', amount: 500_000, currency: 'NGN', fee: 5_000 });
await flw.createPayout({ reference: 'inv-42', /* ... */ });
// later, in the webhook handler:
await payouts.settle(flw.mapWebhook(event));                          // posts, voids or reverses
```

Storage is pluggable: in-memory, Postgres (row locks, retries) or TigerBeetle. Every driver passes the same conformance suite, which CI runs against real Postgres and TigerBeetle. See [packages/ledger](packages/ledger/README.md).

### Price it: fees, markup and signed quotes

`@finxjs/pricing` turns versioned price plans into exact quotes. It handles fixed, percentage and tiered fees with caps, fees paid by the sender or the recipient, revenue splits that add up to the kobo, and FX markup with the margin reported separately. Each quote is signed, so it can't be altered and expires on time.

```ts
import { Pricing, signQuote, verifyQuote, payoutReservation } from '@finxjs/pricing';

const quote = pricing.quote({ kind: 'payout', amount: 10_000_000, currency: 'NGN', rail: 'instant' });
const token = signQuote(quote, secret);                     // show the customer, send the token
const confirmed = verifyQuote(token, secret);               // on confirm: untouched and unexpired
await payouts.reserve(payoutReservation(confirmed, { reference: 'inv-42', fromAccountId: 'wallet:ada', feeAccount }));
```

See [packages/pricing](packages/pricing/README.md).

### Handle webhooks once: the inbox

`@finxjs/webhooks` verifies each provider callback against its raw body, stores it under a stable id, and answers 200 straight away. Your handlers run afterwards with retries, backoff and a dead-letter list, so a provider's retries never run a handler twice and a failing handler never makes the provider retry. With the Postgres store, many workers drain the inbox in parallel without taking the same event.

```ts
import { WebhookInbox, PostgresInboxStore, fastifyWebhooks } from '@finxjs/webhooks';

const inbox = new WebhookInbox({ adapters: { flutterwave: flw }, store: new PostgresInboxStore({ pool }) });
inbox.on('events.payout.completed', (event) => payouts.settle(event));
inbox.on('events.payout.failed', (event) => payouts.settle(event));

await app.register(fastifyWebhooks(inbox), { prefix: '/webhooks' });   // Express and fetch handlers too
inbox.start();
```

For your own API, `@finxjs/idempotency` gives each `Idempotency-Key` one response: retries replay it, a reused key with a different body is refused. Both packages, and the TigerBeetle driver's metadata, can live in Postgres, so Finx works the same on one server or twenty. See [packages/webhooks](packages/webhooks/README.md) and [packages/idempotency](packages/idempotency/README.md).

### Route and fail over, without resending on a guess

`@finxjs/orchestration` sends each payout through the cheapest (or most reliable) provider that supports the currency, country and amount, and moves on only when a provider definitely refused. A timeout or a 5xx means "unknown", so the payout stays with that provider instead of risking a second payment elsewhere. Every reference remembers where it went, retries return the earlier result, and a confirmed failure webhook lets the next `payout()` call try another provider. Circuit breakers per provider and currency keep traffic away from a corridor that's down.

What it guarantees, and what it can't: Finx never sends a payout to a second provider unless the first confirmed it wasn't paid. It can't stop a provider from changing its mind afterwards, so a success reported after a confirmed failure becomes a `conflict` that stops all automatic processing and alerts you, and a monitor checks completed payouts for returns the provider never announced. Reconciliation against settlement reports is the final check.

```ts
import { PayoutRouter } from '@finxjs/orchestration';

const router = new PayoutRouter({
  strategy: 'cheapest',
  routes: [
    { provider: 'flutterwave', adapter: flw, currencies: ['NGN', 'KES'], cost: (r) => 1_000 },
    { provider: 'nuvion', adapter: nuvion, currencies: ['NGN', 'GBP'], maxAmount: 50_000_000 },
  ],
});
const result = await router.payout({ reference: 'inv-42', amount: 400_000, currency: 'NGN', beneficiary });
// 'submitted' | 'unknown' | 'not_sent' (no money moved) ...; router.plan(request) explains the choice
```

See [packages/orchestration](packages/orchestration/README.md).

### Reconcile: find what webhooks missed

`@finxjs/reconciliation` checks each provider's settlement report against the ledger and the router's history. It brings the ledger up to date where a webhook was missed, and flags what needs a person: wrong amounts, money released that actually went out, and payouts made by a provider you never routed them to (a possible double payout). Between reports, `router.sweep()` asks providers about payouts that have been in flight too long.

```ts
import { reconcilePayouts, applyFixes, rowsFromCsv, toMinorUnits } from '@finxjs/reconciliation';

const result = await reconcilePayouts({ provider: 'flutterwave', rows, ledger, router });
result.bySeverity;                                  // { ok, fixable, warning, critical }
await applyFixes(result, { payouts, router });      // only missed webhooks; never the critical ones
```

See [packages/reconciliation](packages/reconciliation/README.md).

Or from the terminal:

```bash
npx nx run-many -t build
./scripts/package-app.sh cli commander
node dist/runtime/cli/main.js adapter list --currency GBP
node dist/runtime/cli/main.js adapter info bridge
```

Per-provider setup, required config and quirks are in **[docs/providers.md](docs/providers.md)**.

---

## Architecture

```mermaid
flowchart TB
    app["Your app<br/>merchant or platform"]
    hooks["Provider webhooks<br/>signed callbacks"]

    subgraph apps["apps/"]
        gateway["API gateway<br/>accounts, quotes, payouts, OpenAPI"]
        cli["finx CLI<br/>adapter list and info"]
    end

    subgraph adapters["@finxjs/adapters"]
        registry["Registry<br/>createAdapter, findAdapters"]
        common["Common toolkit<br/>HttpClient, errors, money"]
        flw["Flutterwave<br/>beta"]
        bridge["Bridge<br/>beta"]
        nuvion["Nuvion<br/>beta"]
        sokin["Sokin<br/>preview"]
        jeeves["Jeeves<br/>placeholder"]
        sandbox["Sandbox<br/>mock, dev only"]
        registry --> flw & bridge & nuvion & sokin & jeeves & sandbox
        flw & bridge & nuvion & sokin -.-> common
    end

    subgraph ledgerpkg["@finxjs/ledger"]
        ledger["Ledger<br/>reserve, commit, release"]
        payoutl["PayoutLedger<br/>webhook to ledger"]
        stores[("Memory, Postgres,<br/>TigerBeetle")]
        payoutl --> ledger --> stores
    end

    pricing["@finxjs/pricing<br/>plans, fees, FX, signed quotes"]
    pricing -.->|payoutReservation| payoutl

    subgraph inboxpkg["@finxjs/webhooks"]
        inbox["WebhookInbox<br/>verify, dedupe, store"]
        workers["Workers<br/>retries, dead letters, replay"]
        inbox --> workers
    end
    workers -->|settle| payoutl

    router["@finxjs/orchestration<br/>routing, failover, circuit breakers"]
    router -->|createPayout| registry
    workers -->|observe| router

    recon["@finxjs/reconciliation<br/>settlement reports, fixes"]
    reports["Settlement reports<br/>CSV exports"]
    reports --> recon
    recon -->|reads| ledger
    recon -->|reads, resolves| router
    recon -->|settle missed| payoutl
    inbox -->|verifyWebhook, mapWebhook| registry

    core["@finxjs/core-domain<br/>RailAdapter contract, types"]
    idem["@finxjs/idempotency<br/>memory or Postgres"]
    tele["Telemetry<br/>logging stubs"]
    providers["Payment provider APIs<br/>HTTPS only"]

    app -->|API key| gateway
    hooks -->|/webhooks/:provider| inbox
    gateway --> idem
    gateway -->|reserve| payoutl
    gateway -->|quote| pricing
    gateway -->|payout, sweep| router
    gateway --> inbox
    gateway -.-> tele
    cli --> registry
    adapters -.->|implements| core
    common --> providers

    classDef built fill:#E1F5EE,stroke:#0F6E56,color:#04342C
    classDef stub fill:#F1EFE8,stroke:#5F5E5A,color:#2C2C2A
    class cli,gateway,registry,common,flw,bridge,nuvion,sokin,sandbox,core,idem,ledger,payoutl,stores,pricing,inbox,workers,router,recon built
    class jeeves,tele stub
```

Green parts are built and tested; grey parts are stubs or placeholders, and dotted arrows aren't wired yet.

**A payout, end to end:** your app calls `POST /v1/payouts` on the gateway (or uses the packages directly). The gateway holds the amount in the customer's account, and the router picks a provider and calls its adapter's `createPayout`. The adapter checks the request, converts minor units to what the provider expects, and sends it through the shared `HttpClient`. That client only speaks HTTPS, never retries a money-moving POST that has no idempotency key, caps response size and returns typed errors. The provider later calls your webhook endpoint. The inbox checks the signature against the raw body with `verifyWebhook`, turns the payload into a Finx event such as `events.payout.completed` with `mapWebhook`, and stores it once. If you use the ledger, `PayoutLedger.reserve` holds the amount before the payout is sent, and `settle(event)` posts it, gives it back, or reverses it.

### Repository layout

```
apps/
  api-gateway/     REST API: accounts, quotes, payouts, webhooks; OpenAPI; Docker
  cli/             finx CLI: list adapters, scaffold, sandbox
packages/
  core-domain/     RailAdapter contract and shared types
  adapter/         @finxjs/adapters: every provider adapter, registry, HTTP client, errors
  idempotency/     @finxjs/idempotency: Idempotency-Key handling, memory/Postgres
  webhooks/        @finxjs/webhooks: verified, deduplicated webhook inbox with retries
  telemetry/       OpenTelemetry + Mixpanel
  contracts/       OpenAPI + event schemas
  ledger/          @finxjs/ledger: double-entry, two-phase, memory/Postgres/TigerBeetle
  pricing/         @finxjs/pricing: plans, fees, FX markup, signed quotes
  orchestration/   @finxjs/orchestration: payout routing, safe failover, circuit breakers
  reconciliation/  @finxjs/reconciliation: settlement reports vs ledger, safe fixes
  plugins/         (roadmap)
```

Each adapter implements the same contract:

```ts
interface RailAdapter {
  health(); capabilities();
  createPaymentIntent(); confirmPaymentIntent(); refund();
  createPayout(); getPayout();
  createVA(); closeVA();
  verifyWebhook(sigHeader, rawBody, headers?); mapWebhook(event);
}
```

Errors are typed: `ConfigError` (fix your setup), `NotSupportedError` (this provider can't do that), and `ProviderError` (the provider said no, with `status`, `body` and `retryable`). GETs and idempotent POSTs are retried with backoff on 429/5xx; non-idempotent requests never are.

---

## Using Finx safely

Finx moves money, so a few rules are enforced in code and a few are up to you. The full list is in [SECURITY.md](SECURITY.md#using-finx-safely).

- **Every payout needs a `reference`.** Retrying with the same reference is what stops a timeout turning into a double payment.
- **Verify every webhook** on the raw body and handle each event once. `@finxjs/webhooks` does both; keep your handlers idempotent, since delivery to them is at least once.
- **Confirm before giving value.** Re-check status with the provider (for Flutterwave, `confirmPaymentIntent` with the expected amount) instead of trusting a webhook body alone.
- **`providerOptions` is for your code, not your users.** Never pass request input straight into it.
- **Keep the sandbox out of production.** It accepts every webhook and refuses to start when `NODE_ENV=production`.

## Contributing

Finx is built in the open and welcomes contributions of every size: a new provider, a fix to a status mapping, a docs typo, or a sandbox report saying "this worked" or "this didn't".

- Read **[CONTRIBUTING.md](CONTRIBUTING.md)**. Adding a provider is a single folder and a registry line.
- Found a security issue? Please follow **[SECURITY.md](SECURITY.md)** rather than opening a public issue.
- Be kind: **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)**.

## Roadmap

- [x] Adapter contract, registry and shared HTTP client
- [x] Bridge, Nuvion, Sokin adapters; Jeeves placeholder
- [x] Flutterwave v3 adapter
- [ ] Flutterwave v4 (OAuth) support
- [ ] Paystack, Stripe, Wise, Airwallex, M-Pesa adapters ([request one](https://github.com/bajoski34/finx/issues/new?template=provider_request.yml))
- [x] npm release pipeline for every `@finxjs` package
- [ ] Publish the `finx` CLI to npm
- [x] Double-entry ledger with Postgres and TigerBeetle drivers
- [x] Pricing: fees, FX markup and signed quotes, held atomically in the ledger
- [x] Webhook inbox with deduplication, and shared Postgres storage
- [x] Routing and safe failover between providers, with circuit breakers
- [x] Reconciliation: settlement reports against the ledger, and a sweep for stuck payouts
- [ ] Sagas for multi-step flows (collect, convert, pay out)
- [x] API gateway: API keys with scopes, idempotency, accounts, quotes, payouts and webhooks; OpenAPI; Docker
- [ ] Python and PHP clients generated from the OpenAPI document, and an MCP server

## License

[ISC](LICENSE) © Abraham Olaobaju and contributors. Free for personal and commercial use.

Finx is an independent open-source project and is not affiliated with or endorsed by any of the providers listed above. Provider names are used only to identify their APIs.
