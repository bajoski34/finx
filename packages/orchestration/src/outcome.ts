import { AttemptOutcome } from './types';

export type IncomingOutcome = 'completed' | 'failed' | 'reversed';

/**
 * How a confirmed result changes an attempt. A failure after completion, or a reversal at any
 * point, is a reversal: the money went out, so the payout is never rerouted automatically.
 * Reversals and rejections are final.
 */
export function nextOutcome(current: AttemptOutcome, incoming: IncomingOutcome): AttemptOutcome {
  if (current === 'reversed' || current === 'rejected') return current;
  if (incoming === 'reversed') return 'reversed';
  if (current === 'completed' && incoming === 'failed') return 'reversed';
  return incoming;
}
