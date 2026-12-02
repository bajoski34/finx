# contracts

- **`openapi.json`**: the OpenAPI 3.1 document for the Finx API gateway. It is generated from the same JSON schemas that validate requests, so it can't drift; `apps/api-gateway/src/openapi.spec.ts` fails if this file is stale (`UPDATE_OPENAPI=1` regenerates it). CI lints it. Generate API clients from it.
- **Events**: the payout lifecycle (`PAYOUT_EVENTS`) and `CoreEvent` are defined in `@finxjs/core-domain`; `src/index.ts` re-exports them so nothing defines them twice.
