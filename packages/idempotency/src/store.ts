import { IdempotencyRecord, IdempotencyResponse } from './types';

export interface AcquireInput {
  key: string;
  bodyHash: string;
  /** The whole record, stored as-is, so `get()` can return it. */
  record: IdempotencyRecord;
  /** When the stored response stops counting and the key may be reused. */
  expiresAt: Date;
  /** When an in-flight lock is considered abandoned and may be taken over. */
  lockExpiresAt: Date;
}

export type AcquireResult =
  | { state: 'acquired' }
  | { state: 'completed'; response: IdempotencyResponse }
  | { state: 'in_progress' }
  | { state: 'mismatch' };

/**
 * Storage for idempotency keys. Drivers must make `acquire` atomic: when many servers race on one
 * key, exactly one of them gets `acquired`. The conformance suite checks this under concurrency.
 */
export interface IdempotencyStore {
  readonly name: string;
  /**
   * Take the key, unless a live record exists. A record whose `expiresAt` has passed is replaced.
   * A lock whose `lockExpiresAt` has passed is taken over, but only for the same body.
   */
  acquire(input: AcquireInput, now: Date): Promise<AcquireResult>;
  /** Save the response and release the lock. Ignored if the key is not held for this body. */
  complete(key: string, bodyHash: string, response: IdempotencyResponse): Promise<void>;
  /** Forget an in-flight key so the client can retry. Ignored if it has already completed. */
  release(key: string, bodyHash: string): Promise<void>;
  get(key: string): Promise<IdempotencyRecord | undefined>;
  /** Delete expired records. Returns how many were removed. */
  cleanup(now: Date): Promise<number>;
}
