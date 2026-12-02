import { AttemptOutcome } from './types';

export type IncomingOutcome = 'completed' | 'failed' | 'reversed';

/**
 * How a confirmed result changes an attempt. A failure after completion, or a reversal at any
 * point, is a reversal: the money went out, so the payout is never rerouted automatically.
 * A completion after a confirmed failure is a conflict. Reversals, rejections and conflicts are final.
 */
export function nextOutcome(current: AttemptOutcome, incoming: IncomingOutcome): AttemptOutcome {
  if (current === 'reversed' || current === 'rejected' || current === 'conflict') return current;
  // A success after a confirmed failure: the payout may have been sent elsewhere meanwhile, or the
  // money released. Never let it pass as an ordinary completion.
  if (current === 'failed' && incoming === 'completed') return 'conflict';
  if (incoming === 'reversed') return 'reversed';
  if (current === 'completed' && incoming === 'failed') return 'reversed';
  return incoming;
}
