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

To work on Finx itself (needs Node.js 20+):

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
  // event.type is one of: events.payout.completed, events.payout.failed,
  // events.transfer.completed, events.virtual_account.credit, ... or events.<provider>.<raw type>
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

Or from the terminal:

```bash
npx nx build cli
node dist/apps/cli/src/main.js adapter list --currency GBP
node dist/apps/cli/src/main.js adapter info bridge
```

Per-provider setup, required config and quirks are in **[docs/providers.md](docs/providers.md)**.

---

## How it fits together

```
apps/
  api-gateway/     REST API + webhooks (Fastify)
  cli/             finx CLI: list adapters, scaffold, sandbox
packages/
  core-domain/     RailAdapter contract and shared types
  adapter/         @finxjs/adapters: every provider adapter, registry, HTTP client, errors
  idempotency/     request keys, locks and cached responses
  telemetry/       OpenTelemetry + Mixpanel
  contracts/       OpenAPI + event schemas
  ledger/ orchestration/ storage/ plugins/   (roadmap)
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
- [x] npm release pipeline for `@finxjs/core-domain` and `@finxjs/adapters`
- [ ] Publish the `finx` CLI to npm
- [ ] Double-entry ledger and routing / failover between providers
- [ ] Python and PHP clients for the API gateway

## License

[ISC](LICENSE) © Abraham Olaobaju and contributors. Free for personal and commercial use.

Finx is an independent open-source project and is not affiliated with or endorsed by any of the providers listed above. Provider names are used only to identify their APIs.
