import { IncomingOutcome, nextOutcome } from '../outcome';
import { AcquireRouteResult, Attempt, AttemptOutcome, RouteRecord, RouteStore } from '../types';

/** In-process route store for tests, demos and single-server deployments. */
export class MemoryRouteStore implements RouteStore {
  readonly name = 'memory';
  private readonly records = new Map<string, RouteRecord & { lockUntil?: number }>();

  async acquire(reference: string, requestHash: string, leaseMs: number, now: Date): Promise<AcquireRouteResult> {
    let r = this.records.get(reference);
    if (r && r.requestHash !== requestHash) return { state: 'mismatch' };
    if (r?.lockUntil !== undefined && r.lockUntil > now.getTime()) return { state: 'busy' };
    if (!r) {
      r = { reference, requestHash, attempts: [] };
      this.records.set(reference, r);
    }
    r.lockUntil = now.getTime() + leaseMs;
    return { state: 'acquired', record: copy(r) };
  }

  async appendAttempt(reference: string, attempt: Attempt): Promise<void> {
    this.records.get(reference)?.attempts.push({ ...attempt });
  }

  async release(reference: string): Promise<void> {
    const r = this.records.get(reference);
    if (r) r.lockUntil = undefined;
  }

  async setOutcome(reference: string, provider: string, outcome: AttemptOutcome, _at: Date): Promise<RouteRecord | undefined> {
    const r = this.records.get(reference);
    const a = r?.attempts.find((x) => x.provider === provider);
    if (!r || !a) return undefined;
    a.outcome = nextOutcome(a.outcome, outcome as IncomingOutcome);
    return copy(r);
  }

  async listOpen(before: Date, limit: number): Promise<RouteRecord[]> {
    const t = before.getTime();
    const open = (r: RouteRecord) => r.attempts.find((a) => (a.outcome === 'submitted' || a.outcome === 'unknown') && Date.parse(a.at) <= t);
    return [...this.records.values()]
      .filter(open)
      .sort((a, b) => Date.parse(open(a)!.at) - Date.parse(open(b)!.at))
      .slice(0, limit)
      .map(copy);
  }

  async listCompleted(sentAfter: Date, limit: number, afterReference?: string): Promise<RouteRecord[]> {
    const t = sentAfter.getTime();
    return [...this.records.values()]
      .filter((r) => r.attempts.some((a) => a.outcome === 'completed' && Date.parse(a.at) >= t))
      .filter((r) => afterReference === undefined || r.reference > afterReference)
      .sort((a, b) => (a.reference < b.reference ? -1 : a.reference > b.reference ? 1 : 0))
      .slice(0, limit)
      .map(copy);
  }

  async get(reference: string): Promise<RouteRecord | undefined> {
    const r = this.records.get(reference);
    return r ? copy(r) : undefined;
  }
}

function copy(r: RouteRecord): RouteRecord {
  return { reference: r.reference, requestHash: r.requestHash, attempts: r.attempts.map((a) => ({ ...a })) };
}
