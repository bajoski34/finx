# @finx/core-domain

Shared types for [Finx](https://github.com/bajoski34/finx), including the `RailAdapter` contract every payment provider adapter implements.

```bash
npm install @finx/core-domain
```

Use it to write your own adapter or to type code that works with any provider:

```ts
import type { RailAdapter, PayoutRequest } from '@finx/core-domain';

async function pay(adapter: RailAdapter, req: PayoutRequest) {
  const payout = await adapter.createPayout(req);
  return payout.status;
}
```

Most people want [`@finx/adapters`](https://www.npmjs.com/package/@finx/adapters), which depends on this package. ISC licensed.
