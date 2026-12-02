# Changelog

All `@finxjs` packages share one version and are released together. This project follows [Semantic Versioning](https://semver.org); while it is 0.x, a minor version can include breaking changes, and they are listed here.

## 0.5.0 (2026-12-02)

The first release on npm. Install any package with `npm install @finxjs/<name>`.

### Packages

| Package | What it does |
| --- | --- |
| `@finxjs/core-domain` | The `RailAdapter` contract and shared types |
| `@finxjs/adapters` | Flutterwave (v3), Bridge, Nuvion, Sokin and a sandbox adapter, a registry, a hardened HTTP client and typed errors. Jeeves is listed but not implemented yet |
| `@finxjs/ledger` | Double-entry ledger with two-phase transfers, overdraft limits and `PayoutLedger` to reserve, settle and reverse payouts. Memory, Postgres and TigerBeetle drivers; TigerBeetle metadata can live in Postgres |
| `@finxjs/pricing` | Versioned price plans: fixed, percentage and tiered fees, caps, revenue splits, FX markup, and HMAC-signed quotes |
| `@finxjs/webhooks` | A durable webhook inbox: verify on the raw body, store each event once, run handlers with retries, dead letters and replay. Express, Fastify and fetch handlers |
| `@finxjs/idempotency` | `Idempotency-Key` handling with memory and Postgres stores |
| `@finxjs/orchestration` | Payout routing (cheapest, most reliable, priority), failover only when a provider definitely refused, circuit breakers per provider and currency, and a sweep for payouts stuck in flight |
| `@finxjs/reconciliation` | Settlement reports against the ledger and routing history: missed webhooks, wrong amounts, possible double payouts. CSV parsing and exact decimal conversion |

Every package has no third-party runtime dependencies and runs on Node.js 18 or later.

### API gateway (Docker)

Not on npm: run it with `docker compose up` or build it from source. It puts the packages behind one HTTP API with API keys and scopes per organisation, idempotency, accounts, quotes, payouts and provider webhooks, and serves an OpenAPI 3.1 document (also committed at `packages/contracts/openapi.json`).

### Changes since 0.4.0 (never published)

- New packages: `@finxjs/orchestration` and `@finxjs/reconciliation`; `@finxjs/idempotency` is now published.
- `@finxjs/idempotency`: storage moved behind an `IdempotencyStore` interface, with a Postgres store. The `IdempotencyService` API is unchanged; the `storage` config option is deprecated in favour of `store`.
- `@finxjs/adapters`: the sandbox adapter takes a `delayMs` option, and its default simulated latency drops from 5 seconds to 500 ms.
- `@finxjs/ledger`: `PostgresMetadataStore` for the TigerBeetle driver.

### History

Built in these pull requests: #3 (Bridge, Nuvion, Sokin, Jeeves adapters; open-source setup), #4 (Flutterwave v3 adapter, release pipeline), #5 (`@finxjs` scope), #6 (security hardening), #8 (ledger), #9 (pricing), #10 (webhook inbox, Postgres idempotency), #11 (routing and failover), #12 (reconciliation), #13 (API gateway).
