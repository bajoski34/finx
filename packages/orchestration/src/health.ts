export type CircuitState = 'closed' | 'open' | 'half_open';

export interface HealthOptions {
  /** Outcomes remembered per corridor. Default 50. */
  windowSize?: number;
  /** Outcomes needed before the circuit can open. Default 10. */
  minSamples?: number;
  /** Open the circuit when the failure rate in the window is at or above this. Default 0.5. */
  failureRateToOpen?: number;
  /** How long an open circuit stays open before one probe is allowed. Default 30s. */
  cooldownMs?: number;
  now?: () => number;
}

export interface CorridorHealth {
  /** Smoothed success rate, (successes + 1) / (samples + 2), so a new corridor starts at 0.5, not 0 or 1. */
  successRate: number;
  samples: number;
  circuit: CircuitState;
}

interface Corridor {
  outcomes: boolean[];
  state: CircuitState;
  openedAt: number;
  probing: boolean;
}

/**
 * Tracks success per corridor (provider and currency: a provider can be fine for NGN and down for
 * KES) and runs a circuit breaker on each. In-process: each server learns on its own.
 */
export class HealthTracker {
  private readonly corridors = new Map<string, Corridor>();
  private readonly o: Required<Omit<HealthOptions, 'now'>> & { now: () => number };

  constructor(options: HealthOptions = {}) {
    this.o = {
      windowSize: options.windowSize ?? 50,
      minSamples: options.minSamples ?? 10,
      failureRateToOpen: options.failureRateToOpen ?? 0.5,
      cooldownMs: options.cooldownMs ?? 30_000,
      now: options.now ?? Date.now,
    };
  }

  record(provider: string, currency: string, ok: boolean): void {
    const c = this.corridor(provider, currency);
    if (c.state === 'half_open') {
      c.probing = false;
      if (ok) {
        c.state = 'closed';
        c.outcomes = [true];
      } else {
        c.state = 'open';
        c.openedAt = this.o.now();
      }
      return;
    }
    c.outcomes.push(ok);
    if (c.outcomes.length > this.o.windowSize) c.outcomes.shift();
    const failures = c.outcomes.filter((x) => !x).length;
    if (c.state === 'closed' && c.outcomes.length >= this.o.minSamples && failures / c.outcomes.length >= this.o.failureRateToOpen) {
      c.state = 'open';
      c.openedAt = this.o.now();
    }
  }

  /**
   * A payout counted as a success when the provider accepted it has now failed: turn the newest
   * success into a failure, so one payout is counted once.
   */
  amendToFailure(provider: string, currency: string): void {
    const c = this.corridor(provider, currency);
    const i = c.outcomes.lastIndexOf(true);
    if (i === -1 || c.state === 'half_open') return this.record(provider, currency, false);
    c.outcomes[i] = false;
    const failures = c.outcomes.filter((x) => !x).length;
    if (c.state === 'closed' && c.outcomes.length >= this.o.minSamples && failures / c.outcomes.length >= this.o.failureRateToOpen) {
      c.state = 'open';
      c.openedAt = this.o.now();
    }
  }

  /** Whether a payout may be sent now. An open circuit lets one probe through after the cooldown. */
  allow(provider: string, currency: string): boolean {
    const c = this.corridor(provider, currency);
    this.tick(c);
    if (c.state === 'closed') return true;
    if (c.state === 'half_open' && !c.probing) {
      c.probing = true;
      return true;
    }
    return false;
  }

  get(provider: string, currency: string): CorridorHealth {
    const c = this.corridor(provider, currency);
    this.tick(c);
    const ok = c.outcomes.filter(Boolean).length;
    return { successRate: (ok + 1) / (c.outcomes.length + 2), samples: c.outcomes.length, circuit: c.state };
  }

  /** Close a circuit by hand, e.g. after the provider confirms an incident is over. */
  reset(provider: string, currency: string): void {
    this.corridors.delete(`${provider}:${currency}`);
  }

  private tick(c: Corridor): void {
    if (c.state === 'open' && this.o.now() - c.openedAt >= this.o.cooldownMs) {
      c.state = 'half_open';
      c.probing = false;
    }
  }

  private corridor(provider: string, currency: string): Corridor {
    const key = `${provider}:${currency}`;
    let c = this.corridors.get(key);
    if (!c) {
      c = { outcomes: [], state: 'closed', openedAt: 0, probing: false };
      this.corridors.set(key, c);
    }
    return c;
  }
}
