# @finxjs/adapters

Payment provider adapters for [Finx](https://github.com/bajoski34/finx): one `RailAdapter` interface over Flutterwave, Bridge, Nuvion, Sokin and more.

```bash
npm install @finxjs/adapters
```

Requires Node.js 18+ (uses the built-in `fetch`). No third-party runtime dependencies.

```ts
import { createAdapter } from '@finxjs/adapters';

const flw = createAdapter('flutterwave', {
  secretKey: process.env.FLW_SECRET_KEY!,
  webhookSecretHash: process.env.FLW_SECRET_HASH,
});

const payout = await flw.createPayout({
  amount: 1_500_000,        // ₦15,000.00 in minor units
  currency: 'NGN',
  reference: 'salary-2026-12-ada',
  beneficiary: { name: 'Ada Lovelace', bank: { bankCode: '044', accountNumber: '0690000040' } },
});
```

| Key | Provider | Maturity |
|---|---|---|
| `flutterwave` | Flutterwave (v3) | beta |
| `bridge` | Bridge | beta |
| `nuvion` | Nuvion | beta |
| `sokin` | Sokin | preview |
| `jeeves` | Jeeves | planned |
| `sandbox` | Mock provider for tests | stable |

Every adapter: amounts in minor units, typed errors (`ConfigError`, `NotSupportedError`, `ProviderError`), webhook verification against the raw body, and webhook events normalised to one vocabulary.

- Provider setup and quirks: [docs/providers.md](https://github.com/bajoski34/finx/blob/main/docs/providers.md)
- Contributing a provider: [CONTRIBUTING.md](https://github.com/bajoski34/finx/blob/main/CONTRIBUTING.md)

Independent open-source project, not affiliated with any provider. ISC licensed.
