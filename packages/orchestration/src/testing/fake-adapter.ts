/* A payout-only adapter whose next answers are scripted by the test. */
import { PayoutRef, PayoutRequest, RailAdapter } from '@finxjs/core-domain';

export type Script = (req: PayoutRequest) => PayoutRef | Promise<PayoutRef>;

export function fakeAdapter(key: string, script: Script = (r) => ({ id: `${key}_${r.reference}`, transactionId: 't', status: 'pending' })) {
  const calls: PayoutRequest[] = [];
  let next = script;
  const adapter = {
    key,
    createPayout: async (req: PayoutRequest) => {
      calls.push(req);
      return next(req);
    },
  } as unknown as RailAdapter;
  return {
    adapter,
    calls,
    respond(s: Script) {
      next = s;
    },
  };
}
