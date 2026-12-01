# @finxjs/idempotency

Idempotency keys for APIs built on [Finx](https://github.com/bajoski34/finx). A client that retries `POST /payouts` after a timeout gets the first response back instead of sending money twice.

```bash
npm install @finxjs/idempotency
```

No runtime dependencies. Bring your own `pg` pool if you use the Postgres store.

## How it behaves

| The same `Idempotency-Key`... | Result |
| --- | --- |
| first time | `null`: process the request (the key is now locked) |
| while the first request is still running | `IdempotencyConflictError` (409) |
| after it finished | the stored response, replayed |
| with a different body | `IdempotencyMismatchError` (422) |
| after the first attempt failed and released it | `null`: process again |
| after the TTL (24 hours by default) | `null`: treated as new |

Keys are scoped to organisation, method and path, so two customers can't collide. A lock left behind by a crashed server expires after `lockTimeoutSeconds` (120 by default, longer than an adapter call with retries) and can then be taken over, but only by a request with the same body.

```ts
import { IdempotencyService, PostgresIdempotencyStore } from '@finxjs/idempotency';

const store = new PostgresIdempotencyStore({ pool });
await store.migrate();
const idem = new IdempotencyService({ store });

app.post('/payouts', async (req, res) => {
  const key = idem.generateKey('POST', '/payouts', req.rawBody, req.orgId, req.header('Idempotency-Key'));
  const cached = await idem.checkIdempotency(key);       // throws 409 / 422 errors with statusCode
  if (cached) return res.status(cached.statusCode).set(cached.headers).send(cached.body);

  try {
    const payout = await flw.createPayout(req.body);
    const response = { statusCode: 201, headers: {}, body: payout, createdAt: new Date().toISOString() };
    await idem.storeResponse(key, response);
    res.status(201).send(payout);
  } catch (e) {
    await idem.releaseLock(key);                          // only for failures that are safe to retry
    throw e;
  }
});

setInterval(() => idem.cleanup(), 60 * 60 * 1000);
```

Only release the lock when you know nothing happened at the provider. After a timeout, keep it locked and check the payout's status by `reference` instead.

## Storage

| Store | Use it for | Notes |
| --- | --- | --- |
| `MemoryIdempotencyStore` (default) | development, one server | Bounded by `maxEntries`; never evicts an in-flight lock |
| `PostgresIdempotencyStore` | production, many servers | `acquire` is a single conditional upsert, so exactly one racing request wins |

Write your own by implementing `IdempotencyStore` (acquire, complete, release, get, cleanup). The repo's conformance suite checks the guarantees, including 20 concurrent requests for one key.
