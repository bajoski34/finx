# Finx API gateway

One HTTP API over the Finx packages: accounts, quotes and payouts across providers, with API keys, idempotency, safe failover, webhooks and a background sweep for stuck payouts. Any language can use it; the OpenAPI document is at `/openapi.json` and in [packages/contracts/openapi.json](../../packages/contracts/openapi.json).

## Run it

With Docker (gateway and Postgres):

```bash
cp .env.example .env                                            # then set POSTGRES_PASSWORD
docker compose run --rm gateway node main.js keygen acme '*'   # add the printed record to FINX_API_KEYS
docker compose up
```

From source:

```bash
npx nx run-many -t build
./scripts/package-app.sh api-gateway fastify @fastify/helmet @fastify/rate-limit pg
node dist/runtime/api-gateway/main.js keygen acme '*'
FINX_API_KEYS='[...]' FINX_PROVIDERS='[...]' DATABASE_URL=postgres://... node dist/runtime/api-gateway/main.js
```

## The API

| Method and path | Scope | What it does |
| --- | --- | --- |
| `POST /v1/accounts` | `accounts:write` | Open a customer account (a wallet that can't go below zero) |
| `GET /v1/accounts/{id}` | `accounts:read` | Posted balance, available balance, and what's held for payouts in flight |
| `POST /v1/accounts/{id}/fundings` | `accounts:fund` | Credit an account, e.g. after a collection. Back-office keys only |
| `POST /v1/quotes` | `quotes:write` | Price a payout and get a signed quote token |
| `POST /v1/payouts` | `payouts:write` | Hold the money and send the payout through the best provider |
| `GET /v1/payouts/{reference}` | `payouts:read` | Status, provider and every attempt |
| `GET /v1/providers` | `payouts:read` | Providers and the currencies they pay out in |
| `POST /webhooks/{provider}` | none (signed) | Point each provider's webhooks here |
| `GET /health`, `GET /openapi.json` | none | |

Amounts are integers in minor units. Every `POST` under `/v1` needs an `Idempotency-Key` header: a retry with the same key and body gets the same response (with `Idempotent-Replayed: true`), and the same key with a different body is refused. Errors always look like `{"error": {"code": "insufficient_funds", "message": "..."}}`.

A payout's `reference` is unique within your organisation. Sending it again never sends it again: you get the payout as it stands. Statuses:

| Status | Meaning |
| --- | --- |
| `submitted` | A provider has it; the webhook will finish it |
| `unknown` | A provider may have it (timeout or 5xx). The gateway won't send it elsewhere; the sweep asks the provider |
| `completed` / `failed` / `reversed` | Final. Failed payouts are rerouted to another provider first when one can take them. Completed payouts are checked for returns for 14 days |
| `conflict` | A provider reported success after confirming a failure, so the beneficiary may have been paid twice. Nothing more happens automatically: reconcile it with the providers |
| `not_sent` | No provider took it; the money is back in the account |
| `declined` | Not enough available funds; fund the account and send the same reference again |

## Configuration

| Variable | Required | |
| --- | --- | --- |
| `FINX_API_KEYS` | yes | JSON array of key records from `keygen`. Only scrypt hashes are stored |
| `FINX_PROVIDERS` | yes | JSON array of routes: `provider`, `currencies`, optional `adapter`, `countries`, `minAmount`, `maxAmount`, `cost: {fixed, bps}`, `priority`, `enabled`, `defaults` (provider-specific request fields) and `config`. Write secrets as `"env:NAME"` |
| `DATABASE_URL` | in production | Postgres. Tables are created on start. Keep the password out of the URL by setting `PGPASSWORD` (and the other standard `PG*` variables), which the driver reads. Without it, storage is in memory and the gateway refuses to start when `NODE_ENV=production` (override: `FINX_ALLOW_MEMORY_STORAGE=true`) |
| `FINX_PRICING`, `FINX_QUOTE_SECRET` | no | Pricing plans (JSON, as `@finxjs/pricing` takes them) and a 32+ character secret for signing quotes |
| `FINX_ROUTING_STRATEGY` | no | `cheapest` (default), `reliable` or `priority` |
| `FINX_RATE_LIMIT_PER_MINUTE` | no | Per API key, else per IP. Default 600 |
| `FINX_TRUST_PROXY` | no | `true` behind a load balancer, so rate limits see client IPs |
| `FINX_SWEEP_INTERVAL_MS`, `FINX_SWEEP_AFTER_MS` | no | How often to look for stuck payouts (5 min) and how old they must be (15 min) |
| `FINX_MONITOR_INTERVAL_MS`, `FINX_MONITOR_WINDOW_DAYS` | no | How often to check completed payouts for returns that came without a webhook (6 hours), and how far back (14 days) |
| `FINX_WORKERS` | no | `false` to run an API-only instance; run workers elsewhere |
| `PORT`, `HOST`, `FINX_LOG`, `FINX_LOG_LEVEL`, `DATABASE_POOL_SIZE` | no | |

## Running more than one

The gateway keeps no state in memory that matters: balances, payouts, routing history, idempotency keys and webhook events all live in Postgres, and every store is safe under concurrency (the tests run two gateways against one database). Put as many instances as you need behind a load balancer. Each runs the webhook worker and the sweep unless `FINX_WORKERS=false`; they coordinate through Postgres, so running them everywhere is safe.

## Security notes

- Keys are `fx_<id>_<secret>` and stored as scrypt hashes; each belongs to one organisation, and every account, payout and reference is scoped to it.
- Authentication runs before request validation, so callers without a key learn nothing about the API.
- Provider error text is never returned to clients; attempts show provider and outcome only.
- Request bodies are capped at 100 KB, unknown fields are rejected, and the `Authorization` header is redacted from logs.
- `accounts:fund` creates balances: give it only to back-office keys.
