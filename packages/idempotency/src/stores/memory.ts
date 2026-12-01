import { AcquireInput, AcquireResult, IdempotencyStore } from '../store';
import { IdempotencyCapacityError, IdempotencyRecord, IdempotencyResponse } from '../types';

/**
 * In-process store. Every server keeps its own keys, so use it for development, tests and
 * single-instance deployments only. Bounded by `maxEntries`.
 */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly name = 'memory';
  private readonly records = new Map<string, IdempotencyRecord>();

  constructor(private readonly options: { maxEntries?: number } = {}) {}

  async acquire(input: AcquireInput, now: Date): Promise<AcquireResult> {
    const t = now.getTime();
    const existing = this.records.get(input.key);
    if (existing && t <= Date.parse(existing.key.expiresAt)) {
      if (existing.key.bodyHash !== input.bodyHash) return { state: 'mismatch' };
      if (!existing.locked) return existing.response ? { state: 'completed', response: existing.response } : { state: 'in_progress' };
      if (!existing.lockExpiry || t <= Date.parse(existing.lockExpiry)) return { state: 'in_progress' };
    } else if (!existing) {
      this.makeRoom(now);
    }
    this.records.set(input.key, { ...input.record, locked: true, lockExpiry: input.lockExpiresAt.toISOString(), response: undefined });
    return { state: 'acquired' };
  }

  async complete(key: string, bodyHash: string, response: IdempotencyResponse): Promise<void> {
    const r = this.records.get(key);
    if (r && r.locked && r.key.bodyHash === bodyHash) {
      r.response = response;
      r.locked = false;
      r.lockExpiry = undefined;
    }
  }

  async release(key: string, bodyHash: string): Promise<void> {
    const r = this.records.get(key);
    if (r && r.locked && r.key.bodyHash === bodyHash) this.records.delete(key);
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    const r = this.records.get(key);
    return r ? structuredClone(r) : undefined;
  }

  async cleanup(now: Date): Promise<number> {
    return this.cleanupSync(now.getTime());
  }

  stats(now = new Date()): { totalKeys: number; lockedKeys: number; expiredKeys: number } {
    let lockedKeys = 0;
    let expiredKeys = 0;
    for (const r of this.records.values()) {
      if (r.locked) lockedKeys++;
      if (Date.parse(r.key.expiresAt) < now.getTime()) expiredKeys++;
    }
    return { totalKeys: this.records.size, lockedKeys, expiredKeys };
  }

  private cleanupSync(t: number): number {
    let removed = 0;
    for (const [k, r] of this.records) {
      if (Date.parse(r.key.expiresAt) < t) {
        this.records.delete(k);
        removed++;
      }
    }
    return removed;
  }

  /** Drop expired records, then the oldest completed ones. Never drops an in-flight lock. */
  private makeRoom(now: Date): void {
    const max = this.options.maxEntries ?? 100_000;
    if (this.records.size < max) return;
    this.cleanupSync(now.getTime());
    for (const [k, r] of this.records) {
      if (this.records.size < max) return;
      if (!r.locked) this.records.delete(k);
    }
    if (this.records.size >= max) throw new IdempotencyCapacityError();
  }
}
