import { AttemptOutcome } from './types';

/**
 * How a confirmed result changes an attempt. A failure after completion is a reversal; a reversal
 * and a rejection are final.
 */
export function nextOutcome(current: AttemptOutcome, incoming: 'completed' | 'failed'): AttemptOutcome {
  if (current === 'reversed' || current === 'rejected') return current;
  if (current === 'completed' && incoming === 'failed') return 'reversed';
  return incoming;
}
