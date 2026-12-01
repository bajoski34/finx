import { InboxEvent, InboxStatus, InboxStore, NewInboxEvent } from '../types';

/** In-process inbox store for tests, demos and single-process tools. Nothing survives a restart. */
export class MemoryInboxStore implements InboxStore {
  readonly name = 'memory';
  private readonly events = new Map<string, InboxEvent>();

  constructor(private readonly options: { maxEvents?: number } = {}) {}

  async insert(event: NewInboxEvent, now: Date): Promise<boolean> {
    if (this.events.has(event.id)) return false;
    this.trim();
    const at = now.toISOString();
    this.events.set(event.id, { ...event, status: 'pending', attempts: 0, receivedAt: at, nextAttemptAt: at });
    return true;
  }

  async claim(limit: number, leaseMs: number, now: Date): Promise<InboxEvent[]> {
    const t = now.getTime();
    const due = [...this.events.values()]
      .filter((e) => (e.status === 'pending' && Date.parse(e.nextAttemptAt) <= t) || (e.status === 'processing' && Date.parse(e.leaseUntil!) <= t))
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
      .slice(0, limit);
    for (const e of due) {
      e.status = 'processing';
      e.attempts += 1;
      e.leaseUntil = new Date(t + leaseMs).toISOString();
    }
    return due.map((e) => ({ ...e }));
  }

  async complete(id: string, now: Date): Promise<void> {
    const e = this.events.get(id);
    if (!e) return;
    e.status = 'done';
    e.processedAt = now.toISOString();
    e.leaseUntil = undefined;
    e.lastError = undefined;
  }

  async fail(id: string, error: string, retryAt: Date | null): Promise<void> {
    const e = this.events.get(id);
    if (!e) return;
    e.lastError = error;
    e.leaseUntil = undefined;
    if (retryAt) {
      e.status = 'pending';
      e.nextAttemptAt = retryAt.toISOString();
    } else {
      e.status = 'dead';
    }
  }

  async get(id: string): Promise<InboxEvent | undefined> {
    const e = this.events.get(id);
    return e ? { ...e } : undefined;
  }

  async list(filter: { status?: InboxStatus; limit?: number }): Promise<InboxEvent[]> {
    return [...this.events.values()]
      .filter((e) => !filter.status || e.status === filter.status)
      .slice(0, filter.limit ?? 100)
      .map((e) => ({ ...e }));
  }

  async requeue(id: string, now: Date): Promise<boolean> {
    const e = this.events.get(id);
    if (!e || (e.status !== 'done' && e.status !== 'dead')) return false;
    e.status = 'pending';
    e.attempts = 0;
    e.nextAttemptAt = now.toISOString();
    e.lastError = undefined;
    return true;
  }

  /** Keep memory bounded by forgetting the oldest finished events. Their ids can then repeat. */
  private trim(): void {
    const max = this.options.maxEvents ?? 100_000;
    if (this.events.size < max) return;
    for (const [id, e] of this.events) {
      if (this.events.size < max) break;
      if (e.status === 'done') this.events.delete(id);
    }
  }
}
