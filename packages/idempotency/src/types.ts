/**
 * Idempotency types and interfaces
 */

export interface IdempotencyKey {
  /** Storage key, derived from org, method, path and the client's Idempotency-Key. */
  key: string;
  method: string;
  path: string;
  orgId: string;
  /** The Idempotency-Key header the client sent. */
  clientKey: string;
  /** SHA-256 of the request body, used to reject a reused key with a different body. */
  bodyHash: string;
  /** @deprecated use `key`. Kept for compatibility. */
  hash: string;
  createdAt: string;
  expiresAt: string;
}

export interface IdempotencyResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: any;
  createdAt: string;
}

export interface IdempotencyRecord {
  key: IdempotencyKey;
  response?: IdempotencyResponse;
  locked: boolean;
  lockExpiry?: string;
}

export interface IdempotencyConfig {
  defaultTtlSeconds: number;
  /**
   * How long an in-flight request holds its key. Must be longer than the slowest provider call
   * including retries, or a retry can slip through while the first attempt is still running.
   */
  lockTimeoutSeconds: number;
  /** Upper bound on stored keys for the in-memory store. */
  maxEntries: number;
  /** @deprecated pass `store` to the IdempotencyService constructor instead. */
  storage: {
    type: 'memory' | 'redis' | 'database';
    connection?: any;
  };
}

/** Thrown when a key is still being processed. Map to HTTP 409. */
export class IdempotencyConflictError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('Request is currently being processed');
    this.name = 'IdempotencyConflictError';
  }
}

/** Thrown when a key is reused with a different request body. Map to HTTP 422. */
export class IdempotencyMismatchError extends Error {
  readonly statusCode = 422;
  constructor() {
    super('Idempotency-Key was already used with a different request body');
    this.name = 'IdempotencyMismatchError';
  }
}

/** Thrown when the in-memory store is full of in-flight requests. Map to HTTP 503. */
export class IdempotencyCapacityError extends Error {
  readonly statusCode = 503;
  constructor() {
    super('Idempotency store is full');
    this.name = 'IdempotencyCapacityError';
  }
}
