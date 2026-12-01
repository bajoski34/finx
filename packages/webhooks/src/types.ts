export type InboxStatus = 'pending' | 'processing' | 'done' | 'dead';

export interface NewInboxEvent {
  /** Deduplication key: the same delivery always gets the same id. */
  id: string;
  provider: string;
  /** Normalised Finx event type, e.g. "events.payout.completed". */
  type: string;
  /** The provider's own event id, when it sends one. */
  providerEventId?: string;
  /** Normalised event data from the adapter's mapWebhook. */
  data: unknown;
  /** The parsed provider payload, kept for audit and replay. */
  payload: unknown;
}

export interface InboxEvent extends NewInboxEvent {
  status: InboxStatus;
  /** Delivery attempts to your handlers so far. */
  attempts: number;
  receivedAt: string;
  nextAttemptAt: string;
  /** While processing: when the lease ends and another worker may pick the event up. */
  leaseUntil?: string;
  lastError?: string;
  processedAt?: string;
}

/**
 * Storage for the inbox. Drivers must guarantee, and the conformance suite checks, that:
 * - insert stores an id once; a second insert of the same id returns false
 * - claim never hands the same event to two workers while its lease is live
 * - an event whose lease ran out (a crashed worker) can be claimed again
 */
export interface InboxStore {
  readonly name: string;
  /** Returns false if an event with this id was already received. */
  insert(event: NewInboxEvent, now: Date): Promise<boolean>;
  /** Leases up to `limit` due events, oldest first, and counts the attempt. */
  claim(limit: number, leaseMs: number, now: Date): Promise<InboxEvent[]>;
  complete(id: string, now: Date): Promise<void>;
  /** Records a failed attempt. `retryAt` null moves the event to dead. */
  fail(id: string, error: string, retryAt: Date | null): Promise<void>;
  get(id: string): Promise<InboxEvent | undefined>;
  list(filter: { status?: InboxStatus; limit?: number }): Promise<InboxEvent[]>;
  /** Puts a done or dead event back in the queue, e.g. to replay it after a fix. */
  requeue(id: string, now: Date): Promise<boolean>;
}
