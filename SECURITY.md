# Security policy

Finx moves money, so we take security reports seriously.

## Reporting a vulnerability

**Please do not open a public issue.** Report privately through GitHub: go to the repository's **Security** tab and choose **Report a vulnerability** (GitHub private vulnerability reporting).

Include what you found, how to reproduce it, and the impact you expect. We aim to acknowledge reports within 3 working days and to agree a fix and disclosure timeline with you.

## Scope

In scope: code in this repository, for example webhook signature verification, idempotency handling, credential handling in adapters, and the API gateway.

Out of scope: vulnerabilities in the payment providers themselves. Report those to the provider directly.

## Supported versions

Finx is pre-1.0. Security fixes land on `main` and in the latest published release.

## Using Finx safely

What Finx enforces for you:

- Payouts require a `reference`, used as the provider's idempotency key or duplicate guard.
- Requests that move money are never retried automatically unless the provider supports an idempotency key.
- Adapters only talk to https URLs (localhost excepted) and cap response size.
- Provider credentials live in private fields and never appear in `console.log`, `util.inspect` or `JSON.stringify`.
- `providerOptions` cannot override validated fields such as the amount or destination.
- Webhook signatures are compared in constant time; Bridge and Nuvion webhooks older than their tolerance are rejected.
- The sandbox adapter refuses to start when `NODE_ENV=production`.
- Built-in adapters cannot be silently replaced through `registerAdapter`.

What you need to do:

- Keep provider credentials in environment variables or a secrets manager, never in code.
- Verify webhooks with `verifyWebhook` against the **raw** request body, store each event id, and ignore repeats.
- Re-check payment status with the provider before giving value; pass the expected amount and currency where the adapter supports it.
- Never fill `providerOptions` from user input.
- Reuse the same `reference` when retrying a payout whose outcome is unknown.
- Use a shared store (for example Redis) for idempotency when running more than one instance; the built-in store is in-memory.
- Use provider sandboxes until your integration is tested end to end.
