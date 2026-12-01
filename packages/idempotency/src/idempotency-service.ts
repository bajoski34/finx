/**
 * Idempotency service for safe request retries.
 *
 * Requests are identified by the client's Idempotency-Key, scoped to org + method + path.
 * The body is fingerprinted separately so a reused key with a different body is rejected
 * instead of silently returning the wrong response. Two genuinely identical payouts are
 * therefore both allowed, as long as the client sends two different keys.
 *
 * Storage is pluggable. The default MemoryIdempotencyStore is per-process; with more than one
 * server, pass `store: new PostgresIdempotencyStore({ pool })` so every server sees the same keys.
 */

import * as crypto from 'node:crypto';
import { IdempotencyStore } from './store';
import { MemoryIdempotencyStore } from './stores/memory';
import {
  IdempotencyConfig,
  IdempotencyConflictError,
  IdempotencyKey,
  IdempotencyMismatchError,
  IdempotencyResponse,
} from './types';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export class IdempotencyService {
  private readonly config: IdempotencyConfig;
  readonly store: IdempotencyStore;

  constructor(config: Partial<IdempotencyConfig> & { store?: IdempotencyStore } = {}) {
    const { store, ...rest } = config;
    this.config = {
      defaultTtlSeconds: 24 * 60 * 60, // 24 hours
      // Longer than an adapter call can take: 30s timeout x 3 attempts plus backoff.
      lockTimeoutSeconds: 120,
      maxEntries: 100_000,
      storage: { type: 'memory' },
      ...rest,
    };
    this.store = store ?? new MemoryIdempotencyStore({ maxEntries: this.config.maxEntries });
  }

  /**
   * Build the key for a request.
   * @param clientKey the client's Idempotency-Key header. If omitted, a hash of the body is used,
   *                  which means identical bodies are treated as the same request.
   */
  generateKey(method: string, path: string, body: string, orgId: string, clientKey?: string): IdempotencyKey {
    const bodyHash = sha256(body);
    const effectiveClientKey = clientKey ?? `body:${bodyHash}`;
    // JSON encoding keeps fields unambiguous, so no two (org, path, key) tuples share a storage key.
    const hash = sha256(JSON.stringify([orgId, method.toUpperCase(), path, effectiveClientKey]));
    const now = new Date();
    return {
      key: `idem_${hash}`,
      method,
      path,
      orgId,
      clientKey: effectiveClientKey,
      bodyHash,
      hash,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.config.defaultTtlSeconds * 1000).toISOString(),
    };
  }

  /**
   * Returns the stored response for a repeat request, or null if the caller should process it
   * (in which case a lock is taken). Throws IdempotencyConflictError while another attempt is in
   * flight and IdempotencyMismatchError if the key was used with a different body.
   */
  async checkIdempotency(key: IdempotencyKey): Promise<IdempotencyResponse | null> {
    const now = new Date();
    const result = await this.store.acquire(
      {
        key: key.key,
        bodyHash: key.bodyHash,
        record: { key, locked: true },
        expiresAt: new Date(key.expiresAt),
        lockExpiresAt: new Date(now.getTime() + this.config.lockTimeoutSeconds * 1000),
      },
      now,
    );
    switch (result.state) {
      case 'acquired':
        return null;
      case 'completed':
        return result.response;
      case 'mismatch':
        throw new IdempotencyMismatchError();
      default:
        throw new IdempotencyConflictError();
    }
  }

  /** Store the response for future repeats and release the lock. */
  storeResponse(key: IdempotencyKey, response: IdempotencyResponse): Promise<void> {
    return this.store.complete(key.key, key.bodyHash, response);
  }

  /** Release the lock after a failure the client may retry. The key is forgotten entirely. */
  releaseLock(key: IdempotencyKey): Promise<void> {
    return this.store.release(key.key, key.bodyHash);
  }

  /** Delete expired records (call periodically). Returns how many were removed. */
  cleanup(): Promise<number> {
    return this.store.cleanup(new Date());
  }

  /** Key counts. Only the memory store can report these cheaply; other stores return zeros. */
  getStats(): { totalKeys: number; lockedKeys: number; expiredKeys: number } {
    const s = this.store as { stats?: () => { totalKeys: number; lockedKeys: number; expiredKeys: number } };
    return s.stats ? s.stats() : { totalKeys: 0, lockedKeys: 0, expiredKeys: 0 };
  }
}
