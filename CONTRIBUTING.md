# Contributing to Finx

Thanks for helping. Finx aims to make it easy for anyone, anywhere, to build on payment providers without rewriting their integration for each one. Every contribution moves that forward, including small ones.

## Ways to help

- **Try an adapter in a provider's sandbox** and tell us what happened. Real-world reports are how adapters move from *beta* to *stable*.
- **Fix a mapping**: a status, field or event that does not match what the provider actually sends.
- **Add a provider** (see below), or [request one](https://github.com/bajoski34/finx/issues/new?template=provider_request.yml).
- **Improve docs and examples**, including in languages other than English.
- **Answer questions** in issues and discussions.

Issues labelled `good first issue` are a gentle place to start.

## Development setup

You need Node.js 20+ and npm (the published packages themselves run on Node 18+).

```bash
git clone https://github.com/<you>/finx.git
cd finx
npm install
npm run ci                 # lint, test and build everything
npx nx test adapter        # just the adapters
npx nx test adapter --watch
```

The repo is an [Nx](https://nx.dev) workspace. `packages/core-domain` holds the shared contract, `packages/adapter` holds every provider.

## Adding or improving a provider

1. Create `packages/adapter/src/<provider>/` with:
   - `manifest.ts`: key, display name, maturity, docs URL, capabilities and config schema.
   - `<provider>-adapter.ts`: a class extending `BaseAdapter`. Implement what the provider supports; anything else already throws `NotSupportedError`. Use `HttpClient` from `common/http` so retries, timeouts and errors behave like every other adapter.
   - `<provider>-adapter.spec.ts`: tests using `mockFetch` from `testing/mock-fetch`. Assert on the exact requests sent (URL, headers, body) and on webhook verification with a real signature.
2. Register it in `packages/adapter/src/registry.ts` and export it from `src/index.ts`.
3. Add a section to `docs/providers.md` and a row to the table in `README.md`.

House rules for adapters:

- **Minor units in, minor units out.** Convert at the edge with `minorToDecimalString` / `decimalToMinor`; never use floating-point maths on money.
- **Verify webhooks against the raw body** with constant-time comparison. Never trust a parsed-and-re-serialised payload.
- **Idempotency:** use `reference` as the provider's idempotency key or unique reference where one exists.
- **Cite the docs.** If behaviour is inferred rather than documented, say so in a comment and mark the adapter *preview*.
- **No live credentials** in code, tests or fixtures. Tests must not hit the network.
- **Do not copy** provider SDK code or documentation text into the repo; write your own implementation from the public API reference.

## Pull requests

- Branch from `main`, keep PRs focused, and describe what you tested (unit tests, provider sandbox, or both).
- `npm run ci` must pass. CI runs the same command.
- Use clear commit messages, e.g. `feat(nuvion): support cross-currency payouts` or `fix(bridge): map undeliverable to failed`.
- By contributing you agree your work is released under the project's [ISC license](LICENSE).

## Releasing (maintainers)

1. Bump `version` in `packages/core-domain/package.json` and `packages/adapter/package.json` (keep them in lockstep, and update the adapter's `@finxjs/core-domain` dependency).
2. Merge to `main`, then publish a GitHub release tagged `vX.Y.Z`.
3. The Release workflow runs CI, installs the packed packages into an empty project, checks the tag matches, and publishes to npm with provenance. It needs an `NPM_TOKEN` repository secret from an npm account that can publish to the `finxjs` org.

You can run the Release workflow manually with `dry_run` to see what would be published.

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md). Please read it before taking part.
