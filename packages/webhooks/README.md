# @finxjs/webhooks

A durable webhook inbox for [Finx](https://github.com/bajoski34/finx). Each provider callback is checked, recorded and handled once, even when the provider sends it five times, your handler throws, or you run ten servers.

```bash
npm install @finxjs/webhooks @finxjs/adapters
```

No runtime dependencies. Bring your own `pg` pool if you use the Postgres store.

## Why an inbox

Providers retry webhooks until they get a 2xx, sometimes for days, and they sometimes send the same event twice anyway. If your handler credits a wallet and then times out, the retry credits it again. The inbox splits the work in two:

1. **Receive** (while the provider waits): verify the signature against the raw body, normalise the payload into a Finx event, store it under a stable id, answer 200. A repeat delivery hits the same id and is dropped.
2. **Process** (later, from any worker): lease due events, run your handlers, mark them done. A failure is retried with exponential backoff, then moved to a dead-letter list you can replay after a fix.

```ts
import { createAdapter } from '@finxjs/adapters';
import { WebhookInbox, PostgresInboxStore } from '@finxjs/webhooks';

const store = new PostgresInboxStore({ pool });   // or new MemoryInboxStore() for tests
await store.migrate();

const inbox = new WebhookInbox({
  adapters: {
    flutterwave: createAdapter('flutterwave', { secretKey, webhookSecretHash }),
    nuvion: createAdapter('nuvion', { apiKey, webhookSecret }),
  },
  store,
  maxAttempts: 8,
});

inbox.on('events.payout.completed', (event) => payouts.settle(event));
inbox.on('events.payout.failed', (event) => payouts.settle(event));
inbox.on('*', (event) => audit.log(event.type, event.id));

const stop = inbox.start({ intervalMs: 1000 });   // or call inbox.process() from your own job runner
```

Delivery to handlers is **at least once**: a worker can crash after your handler ran but before the event was marked done. Make handlers idempotent. `PayoutLedger.settle` from `@finxjs/ledger` already is.

## Wiring it to HTTP

The body must reach the inbox exactly as sent, or the signature can't be checked.

**Express**

```ts
import express from 'express';
import { expressWebhookHandler } from '@finxjs/webhooks';

app.post('/webhooks/:provider', express.raw({ type: '*/*' }), expressWebhookHandler(inbox));
```

**Fastify** (raw bodies only inside the plugin; the rest of your app keeps normal JSON parsing)

```ts
import { fastifyWebhooks } from '@finxjs/webhooks';

await app.register(fastifyWebhooks(inbox), { prefix: '/webhooks' });
```

**Next.js, Hono, Bun, Deno, Workers**

```ts
import { handleFetchWebhook } from '@finxjs/webhooks';

export const POST = (req: Request, { params }) => handleFetchWebhook(inbox, params.provider, req);
```

| Outcome | HTTP | Meaning |
| --- | --- | --- |
| `accepted` | 200 | New event stored |
| `duplicate` | 200 | Already have it; the provider can stop retrying |
| `rejected` | 401 | Signature missing or wrong |
| `unknown_provider` | 404 | No adapter for that path |
| `invalid_payload` | 400 | Not JSON, or the adapter couldn't map it |
| `too_large` | 413 | Over `maxBodyBytes` (1 MB by default) |

Responses only ever carry the outcome. The payload is never echoed, and a 401 doesn't say why.

## Deduplication

The inbox id is `provider:providerEventId:type`. Including the type matters: Flutterwave reuses the transfer id when a transfer moves from pending to completed, and those are two different events. When a provider sends no id, the id is a SHA-256 of the raw body.

## Operating it

```ts
await inbox.deadLetters();          // events that ran out of attempts, with lastError
await inbox.replay(eventId);        // put one back in the queue after fixing the bug
await inbox.get(eventId);           // status, attempts, payload, timings
```

`onError` is called for each handler failure, for your logging and alerting. With `processOnReceive: true` the inbox also processes right after accepting, which is handy in development and in serverless functions without a background worker.

## Storage

| Store | Use it for | Notes |
| --- | --- | --- |
| `MemoryInboxStore` | tests, demos, one process | Bounded; forgets finished events first |
| `PostgresInboxStore` | production, many servers | `FOR UPDATE SKIP LOCKED` claims, so workers never take the same event; a crashed worker's lease expires and another picks it up |

Write your own by implementing `InboxStore` (insert, claim, complete, fail, get, list, requeue). The conformance suite in the repo checks the guarantees, including parallel workers.
