# Provider guide

Every adapter is created the same way:

```ts
import { createAdapter } from '@finxjs/adapters';
const adapter = createAdapter('<key>', config);
```

Amounts you pass to Finx are always **integers in minor units** (pence, cents, kobo). Adapters convert to whatever the provider expects. Anything Finx does not model yet can be sent with `providerOptions` and read back from `raw` on every result.

Rules that apply to every adapter:

- **`createPayout` requires `reference`.** It is sent as the provider's idempotency key or duplicate guard. If a payout times out or the outcome is unknown, retry with the **same** reference, then look the payout up; only use a new reference after the provider has confirmed the payout failed.
- **`providerOptions` can add fields but never replace the ones Finx validated** (amount, currency, destination, reference). Treat it as trusted, server-side configuration and never fill it from user input.
- **Webhooks:** verify with the raw body, store each event id and ignore repeats, and re-check the status with the provider before giving value. Flutterwave (`verif-hash`) and Sokin (`x-api-key`) use static shared secrets with no timestamp, so deduplicating events is the only protection against replays there.
- **Transport:** adapters refuse non-https base URLs (localhost is allowed for testing) and responses larger than 5 MB.
- **Secrets** are kept in private fields, so logging or serialising an adapter never prints them.

---

## Bridge (`bridge`) · beta

Stablecoin orchestration: move between fiat and stablecoins, issue USD/EUR virtual accounts, pay out to bank accounts and wallets. [API docs](https://apidocs.bridge.xyz)

| Config | Required | Notes |
|---|---|---|
| `apiKey` | yes | Sent as `Api-Key` |
| `environment` | no | `sandbox` (default) or `production` |
| `customerId` | often | Default `on_behalf_of` customer |
| `webhookPublicKey` | for webhooks | PEM returned when you create the webhook endpoint |
| `webhookToleranceMs` | no | Default 10 minutes |

How Finx maps to Bridge:

- `createPayout` creates a transfer. Source defaults to a Bridge wallet (`sourceAccountId`) in USDC. Destination is `beneficiary.id` (an external account, sent over ACH, or SEPA for EUR) or `beneficiary.wallet`. Override either with `providerOptions.source` / `providerOptions.destination`.
- `createPaymentIntent` creates a transfer the payer funds. Pass `providerOptions.destination`; the payer's bank details come back in `nextAction.instructions`.
- `createVA` needs `providerOptions.destination` (where deposits are forwarded). The returned id is `customerId:virtualAccountId`, which `closeVA` accepts.
- `refund` is not supported: Bridge returns and refunds automatically.
- Every POST sends `Idempotency-Key`: your `reference` for payouts (required), a generated UUID for payment intents and virtual accounts unless you pass `providerOptions.idempotencyKey`.
- Webhooks: `X-Webhook-Signature: t=<ms>,v0=<base64>`, RSA over SHA-256 of `<t>.<raw body>`.

## Nuvion (`nuvion`) · beta

Multi-currency accounts, local account details, payouts over bank, mobile money and stablecoin rails, FX. [API docs](https://docs.nuvion.co)

| Config | Required | Notes |
|---|---|---|
| `apiKey` | yes | Bearer token |
| `baseUrl` | no | Defaults to `https://api.nuvion.dev` |
| `entityId` | usually | Entity payouts and counterparties belong to |
| `accountId` | usually | Default source account / account to issue details on |
| `webhookSecret` | for webhooks | Full secret including the `nv_wsk_` prefix |
| `webhookToleranceMs` | no | Reject webhooks whose signed timestamp is older than this. Default 5 minutes |

- `createPayout` runs Nuvion's three steps (counterparty, payment details, transfer). To reuse saved ones pass `beneficiary.id` (counterparty) and `providerOptions.paymentDetailId`.
- `reference` (required) becomes `unique_reference`, Nuvion's duplicate guard. Retry a timed-out transfer with the same reference; a transfer Nuvion has confirmed as failed still uses up its reference, so only then use a new one.
- Business counterparties need `providerOptions.counterpartyProfile` (see Nuvion's Counterparties guide).
- Cross-currency payouts: pass `providerOptions.fxQuoteId`.
- `createVA` issues account details on `providerOptions.accountId` / `config.accountId`. They start `inactive` (Nuvion `pending`) until `account_details.updated` arrives.
- Collections arrive on account details as `inflows.completed`, mapped to `events.virtual_account.credit`.
- Webhooks: pass all headers. HMAC-SHA256 hex of `<x-nuvion-event-timestamp>.<raw body>`, and the timestamp must be within `webhookToleranceMs` of now.

## Sokin (`sokin`) · preview

Embedded global payments from corporate currency accounts, 70+ payout currencies, FX. [API docs](https://docs.sokin.com)

| Config | Required | Notes |
|---|---|---|
| `clientId`, `clientSecret` | yes | OAuth client credentials |
| `audience` | usually | Provided by Sokin with your credentials |
| `environment` | no | `uat` (default) or `production` |
| `baseUrl`, `authUrl` | production | Sokin has not published production URLs; get them from your account manager |
| `apiVersion` | no | `x-api-version`, default `2025-12-01` |
| `webhookAuthKey` | for webhooks | The `auth_key` you set on your webhook subscription |

- `createPayout` creates a Payment Instruction Request: `sourceAccountId` is the corporate currency account reference, `beneficiary.id` a saved beneficiary reference, and `providerOptions.purposeOfPayment` is required.
- `getPayout` follows the instruction request to the instruction it created to read the status.
- Tokens are cached until shortly before expiry.
- Why preview: Sokin's docs do not yet describe a signed webhook scheme (only an `x-api-key` echo) or the webhook payload fields, so event mapping is best effort. Reports from real UAT traffic are very welcome.

## Jeeves (`jeeves`) · planned

Corporate cards, Jeeves Pay cross-border vendor payments and stablecoin-powered Instant Pay. Jeeves does not publish a developer API, so every operation throws `NotSupportedError`. The adapter is registered so it appears in listings and the contract is ready when access exists.

## Flutterwave (`flutterwave`) · beta

Hosted checkout (cards, bank transfer, USSD, mobile money), payouts to bank accounts and mobile wallets, refunds and virtual accounts across Africa. Uses the [v3 API](https://developer.flutterwave.com).

| Config | Required | Notes |
|---|---|---|
| `secretKey` | yes | `FLWSECK_TEST-...` for test mode, `FLWSECK-...` for live. Same base URL for both |
| `webhookSecretHash` | for webhooks | The secret hash from your dashboard webhook settings |
| `redirectUrl` | for checkout | Default redirect after hosted checkout; override per call with `providerOptions.redirectUrl` |

- `createPaymentIntent` starts Flutterwave Standard checkout. The intent id is your `reference` (Flutterwave's `tx_ref`); send the customer to `nextAction.url`. `customer.email` is required.
- `confirmPaymentIntent(txRef, { amount, currency })` verifies by `tx_ref`. **Always pass the expected amount and currency**: a payment for less, or in another currency, comes back as `failed` so you never give value for an underpayment.
- `refund(transactionId, amountMinor?, currency?)` takes Flutterwave's numeric transaction id (`providerId` from confirm). Omit the amount for a full refund.
- `createPayout` needs `beneficiary.bank.bankCode` (e.g. `044`, or a mobile money code such as `MPS`) and `accountNumber` (or phone number). `reference` is Flutterwave's duplicate guard: reuse it when retrying a payout so it is never sent twice. Corridor-specific fields (e.g. `meta` for USD/GBP/EUR) go in `providerOptions.transfer`.
- `createVA` needs `providerOptions.email`. Static accounts (`isPermanent: true`) also need `bvn`; dynamic accounts take a one-off `providerOptions.amount` in minor units. The id returned is the `order_ref`, which `closeVA` deactivates.
- Flutterwave sometimes answers HTTP 200 with `"status": "error"`; the adapter raises that as a `ProviderError`.
- Webhooks: `verif-hash` must equal your secret hash. A base64 HMAC-SHA256 `flutterwave-signature` header keyed with the same secret is also accepted. `charge.completed` maps to `events.payment.succeeded` / `.failed`, `transfer.completed` to `events.payout.completed` / `.failed`.
- Not yet: v4 (OAuth client credentials), direct card charges (need PCI DSS and encryption), bulk transfers.

## Sandbox (`sandbox`) · stable

No network calls. Payment intents over 100000 minor units fail; confirmations succeed 90% of the time. Use `setMockDelay(ms)` to speed up tests. **Development only:** it treats every webhook as valid, so it refuses to start when `NODE_ENV=production` (override with `allowInProduction: true` only for demos).

---

## Normalised webhook events

| Event | Meaning | Emitted by |
|---|---|---|
| `events.payment.succeeded` / `.failed` / `.pending` | Customer payment outcome | Flutterwave |
| `events.payout.pending` | Payout accepted or in progress | Bridge, Nuvion, Flutterwave |
| `events.payout.completed` | Payout delivered | Bridge, Nuvion, Flutterwave, Sokin* |
| `events.payout.failed` | Payout failed or rejected; the money never left | Bridge, Nuvion, Flutterwave, Sokin* |
| `events.payout.cancelled` | Payout cancelled; the money never left | Bridge, Nuvion |
| `events.payout.reversed` | Payout delivered, then returned or refunded | Bridge |
| `events.payment.refunded` | A collected payment was returned | Bridge |
| `events.virtual_account.credit` | Money arrived on a virtual account / account details | Bridge, Nuvion, Sokin |
| `events.<provider>.<raw type>` | Anything not mapped yet; `raw` holds the original | all |

Bridge reports a transfer as a payout or a payment by where the fiat is: from a Bridge wallet or out to a bank is a payout, from a bank in to crypto is a payment. Transfers it can't place (crypto to crypto, bank to bank, a rail it doesn't know) come as `events.bridge.transfer.<state>` and settle nothing; pass `classifyTransfer` to decide yourself.

Every payout event carries `data.reference`, the reference you passed to `createPayout`, which is how the router and the ledger find the payout. These names are fixed in `PAYOUT_EVENTS` (from `@finxjs/core-domain`), and a shared lifecycle suite checks every adapter end to end (`packages/orchestration/src/adapter-lifecycle.spec.ts`).

\* Sokin's webhooks carry Sokin's ids, not your reference, and its docs don't yet describe a field that echoes it. Sokin payouts are settled by `PayoutRouter.sweep()`, which looks each one up with `getPayout`. Flutterwave and Nuvion don't send a webhook for returned payouts; reconciliation and the sweep catch those.
