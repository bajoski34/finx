/**
 * Idempotency service for safe request retries.
 *
 * Requests are identified by the client's Idempotency-Key, scoped to org + method + path.
 * The body is fingerprinted separately so a reused key with a different body is rejected
 * instead of silently returning the wrong response. Two genuinely identical payouts are
 * therefore both allowed, as long as the client sends two different keys.
 *
 * This in-memory store is for development and single-instance deployments. Production needs a
 * shared store (e.g. Redis with SET NX PX) so every instance sees the same locks.
 */

import * as crypto from 'node:crypto';
import {
  IdempotencyCapacityError,
  IdempotencyConfig,
  IdempotencyConflictError,
  IdempotencyKey,
  IdempotencyMismatchError,
  IdempotencyRecord,
  IdempotencyResponse,
} from './types';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export class IdempotencyService {
  private storage = new Map<string, IdempotencyRecord>();
  private config: IdempotencyConfig;

  constructor(config: Partial<IdempotencyConfig> = {}) {
    this.config = {
      defaultTtlSeconds: 24 * 60 * 60, // 24 hours
      // Longer than an adapter call can take: 30s timeout x 3 attempts plus backoff.
      lockTimeoutSeconds: 120,
      maxEntries: 100_000,
      storage: { type: 'memory' },
      ...config,
    };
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
    const now = Date.now();
    const record = this.storage.get(key.key);

    if (!record || now > Date.parse(record.key.expiresAt)) {
      if (record) this.storage.delete(key.key);
      this.createLock(key);
      return null;
    }

    if (record.key.bodyHash !== key.bodyHash) {
      throw new IdempotencyMismatchError();
    }

    if (record.locked) {
      if (record.lockExpiry && now > Date.parse(record.lockExpiry)) {
        this.createLock(key);
        return null;
      }
      throw new IdempotencyConflictError();
    }

    return record.response ?? null;
  }

  /** Store the response for future repeats and release the lock. */
  async storeResponse(key: IdempotencyKey, response: IdempotencyResponse): Promise<void> {
    const record = this.storage.get(key.key);
    if (record && record.key.bodyHash === key.bodyHash) {
      record.response = response;
      record.locked = false;
      record.lockExpiry = undefined;
    }
  }

  /** Release the lock after a failure the client may retry. The key is forgotten entirely. */
  async releaseLock(key: IdempotencyKey): Promise<void> {
    const record = this.storage.get(key.key);
    if (record && record.locked && record.key.bodyHash === key.bodyHash) {
      this.storage.delete(key.key);
    }
  }

  private createLock(key: IdempotencyKey): void {
    this.makeRoom();
    this.storage.set(key.key, {
      key,
      locked: true,
      lockExpiry: new Date(Date.now() + this.config.lockTimeoutSeconds * 1000).toISOString(),
    });
  }

  /** Keep the in-memory store bounded: drop expired entries, then the oldest completed ones. */
  private makeRoom(): void {
    if (this.storage.size < this.config.maxEntries) return;
    this.cleanupSync();
    for (const [k, r] of this.storage) {
      if (this.storage.size < this.config.maxEntries) return;
      if (!r.locked) this.storage.delete(k);
    }
    if (this.storage.size >= this.config.maxEntries) throw new IdempotencyCapacityError();
  }

  /** Clean up expired records (call periodically). */
  async cleanup(): Promise<void> {
    this.cleanupSync();
  }

  private cleanupSync(): void {
    const now = Date.now();
    for (const [k, r] of this.storage) {
      if (Date.parse(r.key.expiresAt) < now) this.storage.delete(k);
    }
  }

  getStats(): { totalKeys: number; lockedKeys: number; expiredKeys: number } {
    const now = Date.now();
    let lockedKeys = 0;
    let expiredKeys = 0;
    for (const r of this.storage.values()) {
      if (r.locked) lockedKeys++;
      if (Date.parse(r.key.expiresAt) < now) expiredKeys++;
    }
    return { totalKeys: this.storage.size, lockedKeys, expiredKeys };
  }
}
