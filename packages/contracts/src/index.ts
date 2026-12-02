/**
 * Finx's contracts, each defined once:
 * - The HTTP API: `packages/contracts/openapi.json`, generated from the gateway's route schemas
 *   (a test fails if it falls behind). Generate clients from it.
 * - Events: defined in `@finxjs/core-domain` and re-exported here, so there is one source.
 */
export { PAYOUT_EVENTS } from '@finxjs/core-domain';
export type { CoreEvent, PayoutEventType } from '@finxjs/core-domain';
