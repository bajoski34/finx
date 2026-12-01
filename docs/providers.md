# Provider guide

Every adapter is created the same way:

```ts
import { createAdapter } from '@finx/adapters';
const adapter = createAdapter('<key>', config);
```

Amounts you pass to Finx are always **integers in minor units** (pence, cents, kobo). Adapters convert to whatever the provider expects. Anything Finx does not model yet can be sent with `providerOptions` and read back from `raw` on every result.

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
- Every POST sends `Idempotency-Key` (your `reference`, or a generated UUID).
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

- `createPayout` runs Nuvion's three steps (counterparty, payment details, transfer). To reuse saved ones pass `beneficiary.id` (counterparty) and `providerOptions.paymentDetailId`.
- `reference` becomes `unique_reference`, Nuvion's duplicate guard. A failed transfer still uses up its reference, so retry with a new one.
- Business counterparties need `providerOptions.counterpartyProfile` (see Nuvion's Counterparties guide).
- Cross-currency payouts: pass `providerOptions.fxQuoteId`.
- `createVA` issues account details on `providerOptions.accountId` / `config.accountId`. They start `inactive` (Nuvion `pending`) until `account_details.updated` arrives.
- Collections arrive on account details as `inflows.completed`, mapped to `events.virtual_account.credit`.
- Webhooks: pass all headers. HMAC-SHA256 hex of `<x-nuvion-event-timestamp>.<raw body>`.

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

## Flutterwave (`flutterwave`) · planned

The class exists but its methods still return mock data. A real v3/v4 implementation is on the roadmap.

## Sandbox (`sandbox`) · stable

No network calls. Payment intents over 100000 minor units fail; confirmations succeed 90% of the time. Use `setMockDelay(ms)` to speed up tests.

---

## Normalised webhook events

| Event | Meaning | Emitted by |
|---|---|---|
| `events.payout.pending` | Payout created | Nuvion |
| `events.payout.completed` | Payout delivered | Nuvion, Sokin |
| `events.payout.failed` | Payout failed or rejected | Nuvion, Sokin |
| `events.payout.cancelled` | Payout cancelled | Nuvion |
| `events.transfer.completed` / `.failed` / `.updated` | Transfer state change | Bridge |
| `events.virtual_account.credit` | Money arrived on a virtual account / account details | Bridge, Nuvion, Sokin |
| `events.<provider>.<raw type>` | Anything not mapped yet; `raw` holds the original | all |
