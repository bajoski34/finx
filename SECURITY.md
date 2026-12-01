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

- Keep provider credentials in environment variables or a secrets manager, never in code.
- Always verify webhooks with `verifyWebhook` against the raw request body before acting on them.
- Use provider sandboxes until your integration is tested end to end.
