# @finxjs/core-domain

Shared types for [Finx](https://github.com/bajoski34/finx), including the `RailAdapter` contract every payment provider adapter implements.

```bash
npm install @finxjs/core-domain
```

Use it to write your own adapter or to type code that works with any provider:

```ts
import type { RailAdapter, PayoutRequest } from '@finxjs/core-domain';

async function pay(adapter: RailAdapter, req: PayoutRequest) {
  const payout = await adapter.createPayout(req);
  return payout.status;
}
```

Most people want [`@finxjs/adapters`](https://www.npmjs.com/package/@finxjs/adapters), which depends on this package. ISC licensed.
