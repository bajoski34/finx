import * as crypto from 'node:crypto';
import { CoreEvent, PAYOUT_EVENTS, PayoutRequest, PayoutStatus, RailAdapter } from '@finxjs/core-domain';
import { classifyPayoutError, Classification } from './classify';
import { CircuitState, HealthOptions, HealthTracker } from './health';
import { MemoryRouteStore } from './stores/memory';
import { IncomingOutcome } from './outcome';
import { Attempt, AttemptOutcome, PayoutRoute, RouteRecord, RouteStore } from './types';

export type RoutingStrategy = 'cheapest' | 'reliable' | 'priority';

export interface Candidate {
  provider: string;
  eligible: boolean;
  /** Why the route can't be used, when it can't. */
  reason?: 'disabled' | 'currency' | 'country' | 'below_min' | 'above_max' | 'already_tried' | 'circuit_open' | 'low_success_rate' | 'cost_error';
  cost?: bigint;
  successRate: number;
  samples: number;
  circuit: CircuitState;
  priority: number;
}

export type PayoutRouteResult =
  /** A provider has it. Wait for the webhook. */
  | { status: 'submitted' | 'completed'; reference: string; provider: string; providerPayoutId?: string; attempts: Attempt[]; reused: boolean }
  /** A provider may have it. Do not resend elsewhere: confirm with that provider, then call resolve(). */
  | { status: 'unknown'; reference: string; provider: string; attempts: Attempt[]; reused: boolean }
  /** It completed and was then returned. The router won't resend it on its own: that's your decision. */
  | { status: 'reversed'; reference: string; provider: string; attempts: Attempt[]; reused: boolean }
  /** A provider reported success after a confirmed failure. Possibly paid twice: a person must reconcile it. */
  | { status: 'conflict'; reference: string; provider: string; attempts: Attempt[]; reused: boolean }
  /** No provider took it, or every one that did confirmed a failure: no money moved. Safe to release the reservation. */
  | { status: 'not_sent'; reference: string; attempts: Attempt[]; candidates: Candidate[]; reused: boolean };

export type SweepOutcome = 'completed' | 'failed' | 'reversed' | 'still_pending' | 'needs_manual_check' | 'check_failed' | 'unknown_route';

export interface SweepResult {
  reference: string;
  provider: string;
  outcome: SweepOutcome;
  /** For completed or failed: the event to pass to `PayoutLedger.settle()` (or your own handler). */
  event?: CoreEvent & { provider: string };
  /** True when the payout failed and no provider has it now: call `payout()` again to try another. */
  canReroute?: boolean;
  error?: string;
}

export interface SettledCheck {
  reference: string;
  provider: string;
  outcome: 'still_completed' | 'reversed' | 'needs_manual_check' | 'check_failed' | 'unknown_route';
  /** For reversed: the event that books the reversal with `PayoutLedger.settle()`. */
  event?: CoreEvent & { provider: string };
  error?: string;
}

/** Ask a provider what happened to a payout you have no provider id for. */
export type PayoutLookup = (input: { reference: string; provider: string; adapter: RailAdapter }) => Promise<'completed' | 'failed' | 'reversed' | 'pending' | undefined>;

export type RoutingErrorCode = 'reference_required' | 'in_progress' | 'reference_reused' | 'invalid_route';

export class RoutingError extends Error {
  constructor(
    readonly code: RoutingErrorCode,
    message: string,
    readonly reference?: string,
  ) {
    super(message);
    this.name = 'RoutingError';
  }
}

export interface PayoutRouterOptions {
  routes: PayoutRoute[];
  /** Default "cheapest": lowest cost first, then highest success rate, then priority. */
  strategy?: RoutingStrategy | ((a: Candidate, b: Candidate) => number);
  store?: RouteStore;
  health?: HealthTracker | HealthOptions;
  /** Skip corridors whose success rate is below this, once they have enough samples. Default 0 (off). */
  minSuccessRate?: number;
  /** Providers tried per `payout()` call. Default 3. */
  maxAttempts?: number;
  /** How long one `payout()` call holds its reference. Default 10 minutes. */
  leaseMs?: number;
  /** Override how a thrown error is classified. Return undefined to use the default. */
  classify?: (error: unknown, provider: string) => Classification | undefined;
  /** Called after every attempt, for logs and metrics. Never given the request. */
  onAttempt?: (attempt: Attempt & { reference: string }) => void;
  /**
   * Called once when an attempt becomes a conflict (success reported after a confirmed failure).
   * Alert a person: the beneficiary may have been paid twice. Nothing is rerouted or settled for
   * that reference automatically afterwards.
   */
  onConflict?: (conflict: { reference: string; provider: string; attempts: Attempt[] }) => void;
  now?: () => Date;
}

/** Outcomes that mean a provider has, or may have, the money. The reference stays with it. */
const LIVE: AttemptOutcome[] = ['submitted', 'unknown', 'completed', 'reversed', 'conflict'];

/**
 * Sends each payout through the best available provider and fails over safely.
 *
 * The rule that keeps money safe: the router only moves on to another provider when the current
 * one definitely did not take the payout. A timeout, network error or 5xx is "unknown", and the
 * reference stays pinned to that provider until a webhook or `resolve()` says what happened.
 * A confirmed failure (webhook) frees the reference, and calling `payout()` again with the same
 * request tries the next provider.
 */
export class PayoutRouter {
  readonly health: HealthTracker;
  private readonly store: RouteStore;
  private readonly routes: PayoutRoute[];
  private readonly o: PayoutRouterOptions;

  constructor(options: PayoutRouterOptions) {
    const seen = new Set<string>();
    for (const r of options.routes) {
      if (!r.provider || seen.has(r.provider)) throw new RoutingError('invalid_route', `route names must be unique and non-empty: "${r.provider}"`);
      if (!r.currencies?.length) throw new RoutingError('invalid_route', `route ${r.provider} needs at least one currency`);
      seen.add(r.provider);
    }
    this.o = options;
    this.routes = options.routes;
    this.store = options.store ?? new MemoryRouteStore();
    this.health = options.health instanceof HealthTracker ? options.health : new HealthTracker({ now: () => this.now().getTime(), ...options.health });
  }

  /** Rank every route for this payout and say why any can't be used. Calls no provider. */
  plan(request: PayoutRequest, options: { exclude?: Iterable<string> } = {}): Candidate[] {
    const exclude = new Set(options.exclude ?? []);
    const currency = request.currency?.toUpperCase();
    const country = request.beneficiary?.country?.toUpperCase();
    const candidates = this.routes.map((r): Candidate => {
      const h = this.health.get(r.provider, currency);
      const c: Candidate = { provider: r.provider, eligible: true, successRate: h.successRate, samples: h.samples, circuit: h.circuit, priority: r.priority ?? 100 };
      const fail = (reason: Candidate['reason']) => ({ ...c, eligible: false, reason });
      if (r.enabled === false) return fail('disabled');
      if (!r.currencies.map((x) => x.toUpperCase()).includes(currency)) return fail('currency');
      if (r.countries && (!country || !r.countries.map((x) => x.toUpperCase()).includes(country))) return fail('country');
      if (r.minAmount !== undefined && request.amount < r.minAmount) return fail('below_min');
      if (r.maxAmount !== undefined && request.amount > r.maxAmount) return fail('above_max');
      if (exclude.has(r.provider)) return fail('already_tried');
      if (h.circuit === 'open') return fail('circuit_open');
      const min = this.o.minSuccessRate ?? 0;
      if (min > 0 && h.samples >= 10 && h.successRate < min) return fail('low_success_rate');
      if (r.cost) {
        try {
          c.cost = BigInt(r.cost(request));
        } catch {
          return fail('cost_error');
        }
      }
      return c;
    });
    const eligible = candidates.filter((c) => c.eligible).sort(this.comparator());
    return [...eligible, ...candidates.filter((c) => !c.eligible)];
  }

  /** Route a payout. Safe to call again with the same request: it never pays twice. */
  async payout(request: PayoutRequest): Promise<PayoutRouteResult> {
    const reference = request.reference;
    if (!reference) throw new RoutingError('reference_required', 'routed payouts need a reference: it is what makes retries and failover safe');
    const acquired = await this.store.acquire(reference, requestHash(request), this.o.leaseMs ?? 10 * 60 * 1000, this.now());
    if (acquired.state === 'busy') throw new RoutingError('in_progress', 'this reference is being routed right now', reference);
    if (acquired.state === 'mismatch') throw new RoutingError('reference_reused', 'this reference was used for a different payout', reference);

    try {
      const attempts = [...acquired.record.attempts];
      // A conflict anywhere on the reference outranks every other outcome: it needs a person.
      const live = attempts.find((a) => a.outcome === 'conflict') ?? [...attempts].reverse().find((a) => LIVE.includes(a.outcome));
      if (live) return fromAttempt(reference, live, attempts, true);

      const currency = request.currency.toUpperCase();
      const max = this.o.maxAttempts ?? 3;
      let tried = 0;
      for (const candidate of this.plan(request, { exclude: attempts.map((a) => a.provider) })) {
        if (!candidate.eligible || tried >= max) break;
        if (!this.health.allow(candidate.provider, currency)) continue;
        const route = this.routes.find((r) => r.provider === candidate.provider)!;
        tried++;

        let attempt: Attempt;
        try {
          const prepared = route.prepare ? route.prepare(request) : request;
          const ref = await route.adapter.createPayout({ ...prepared, reference, amount: request.amount, currency: request.currency });
          const outcome: AttemptOutcome = ref.status === 'failed' || ref.status === 'cancelled' ? 'failed' : ref.status === 'completed' ? 'completed' : 'submitted';
          attempt = { provider: route.provider, outcome, at: this.now().toISOString(), ...(ref.id ? { providerPayoutId: ref.id } : {}) };
          this.health.record(route.provider, currency, outcome !== 'failed');
        } catch (error) {
          const c = this.o.classify?.(error, route.provider) ?? classifyPayoutError(error);
          attempt = { provider: route.provider, outcome: c.kind, at: this.now().toISOString(), error: c.message, ...(c.status !== undefined ? { status: c.status } : {}) };
          if (c.countsAgainstHealth) this.health.record(route.provider, currency, false);
        }

        await this.store.appendAttempt(reference, attempt);
        attempts.push(attempt);
        this.o.onAttempt?.({ ...attempt, reference });
        if (LIVE.includes(attempt.outcome)) return fromAttempt(reference, attempt, attempts, false);
      }

      return { status: 'not_sent', reference, attempts, candidates: this.plan(request, { exclude: attempts.map((a) => a.provider) }), reused: false };
    } finally {
      await this.store.release(reference);
    }
  }

  /**
   * Feed a payout webhook back in. Updates the attempt and the provider's health, and says whether
   * the payout can now be sent elsewhere (no provider has it, and an untried route supports the
   * currency). Pass events from `@finxjs/webhooks` (they carry `provider`).
   */
  async observe(event: CoreEvent & { provider?: string }): Promise<{ reference?: string; outcome?: AttemptOutcome; canReroute: boolean; conflict?: boolean; ignored?: string }> {
    const incoming: IncomingOutcome | undefined =
      event.type === PAYOUT_EVENTS.completed ? 'completed'
      : event.type === PAYOUT_EVENTS.failed || event.type === PAYOUT_EVENTS.cancelled ? 'failed'
      : event.type === PAYOUT_EVENTS.reversed ? 'reversed'
      : undefined;
    if (!incoming) return { canReroute: false, ignored: 'not_a_final_payout_event' };
    const reference = event.data?.reference;
    if (!reference || !event.provider) return { canReroute: false, ignored: 'no_reference_or_provider' };
    return this.resolve(reference, event.provider, incoming, event.data?.currency);
  }

  /** Record what happened, e.g. after checking an "unknown" payout on the provider's dashboard. */
  async resolve(
    reference: string,
    provider: string,
    outcome: IncomingOutcome,
    currency?: string,
  ): Promise<{ reference: string; outcome?: AttemptOutcome; canReroute: boolean; conflict?: boolean; ignored?: string }> {
    const before = (await this.store.get(reference))?.attempts.find((a) => a.provider === provider)?.outcome;
    const record = await this.store.setOutcome(reference, provider, outcome, this.now());
    if (!record) return { reference, canReroute: false, ignored: 'unknown_reference_or_provider' };
    const now = record.attempts.find((a) => a.provider === provider)!.outcome;
    // Each payout counts once. Accepted payouts were counted as successes when submitted, and
    // unknown ones as failures, so only a change of verdict is recorded.
    if (currency && before !== now) {
      const cur = currency.toUpperCase();
      // A payout counted as a success when accepted (or completed) that then failed or came back.
      if ((before === 'submitted' || before === 'completed') && (now === 'failed' || now === 'reversed')) this.health.amendToFailure(provider, cur);
      if (before === 'unknown' && now === 'completed') this.health.record(provider, cur, true);
    }
    const tried = new Set(record.attempts.map((a) => a.provider));
    const cur = currency?.toUpperCase();
    // Free to reroute, and somewhere left to send it (circuits and limits are checked by payout()).
    const elsewhere = this.routes.some((r) => r.enabled !== false && !tried.has(r.provider) && (!cur || r.currencies.some((c) => c.toUpperCase() === cur)));
    if (now === 'conflict') {
      if (before !== 'conflict') this.o.onConflict?.({ reference, provider, attempts: record.attempts });
      return { reference, outcome: now, canReroute: false, conflict: true };
    }
    return { reference, outcome: now, canReroute: elsewhere && record.attempts.every((a) => !LIVE.includes(a.outcome)) };
  }

  /**
   * Look for returns on payouts that already completed. Some providers send no webhook when a
   * completed payout comes back (a closed account, a bank recall), so a payout the ledger has
   * committed can quietly be undone at the provider. This asks the provider about every payout
   * completed in the last `withinMs` (default 14 days) and records any return as a reversal, with
   * the event that books it. Run it on a schedule, e.g. a few times a day, paging with `cursor`.
   */
  async monitorSettled(
    options: { withinMs?: number; limit?: number; cursor?: string; lookup?: PayoutLookup } = {},
  ): Promise<{ results: SettledCheck[]; nextCursor?: string }> {
    const limit = options.limit ?? 200;
    const since = new Date(this.now().getTime() - (options.withinMs ?? 14 * 24 * 60 * 60 * 1000));
    const records = await this.store.listCompleted(since, limit, options.cursor);
    const results: SettledCheck[] = [];
    for (const record of records) {
      const attempt = record.attempts.find((a) => a.outcome === 'completed')!;
      const base = { reference: record.reference, provider: attempt.provider };
      const route = this.routes.find((r) => r.provider === attempt.provider);
      if (!route) {
        results.push({ ...base, outcome: 'unknown_route' });
        continue;
      }
      let status: 'completed' | 'failed' | 'reversed' | 'pending' | undefined;
      try {
        if (attempt.providerPayoutId) status = fromPayoutStatus((await route.adapter.getPayout(attempt.providerPayoutId)).status);
        else if (options.lookup) status = await options.lookup({ reference: record.reference, provider: route.provider, adapter: route.adapter });
        else {
          results.push({ ...base, outcome: 'needs_manual_check' });
          continue;
        }
      } catch (e) {
        results.push({ ...base, outcome: 'check_failed', error: (e as Error)?.message?.slice(0, 300) ?? String(e) });
        continue;
      }
      if (status === 'completed') {
        results.push({ ...base, outcome: 'still_completed' });
      } else if (status === 'reversed' || status === 'failed') {
        // A completed payout that now reads as failed or returned has come back.
        await this.resolve(record.reference, route.provider, 'reversed');
        results.push({
          ...base,
          outcome: 'reversed',
          event: { type: PAYOUT_EVENTS.reversed, provider: route.provider, id: `monitor:${record.reference}:${route.provider}:reversed`, data: { reference: record.reference } },
        });
      } else {
        // Back to pending after completing is not a state we understand: let a person look.
        results.push({ ...base, outcome: 'needs_manual_check' });
      }
    }
    return { results, ...(records.length === limit ? { nextCursor: records[records.length - 1].reference } : {}) };
  }

  /**
   * Find payouts that have been submitted or unknown for longer than `olderThanMs` (default 15
   * minutes), usually because a webhook never arrived, and ask the provider what happened.
   * Uses `adapter.getPayout()` when the provider gave an id, otherwise `lookup`. Confirmed results
   * are recorded with `resolve()` and returned with the event that settles the ledger.
   * Run it on a schedule, e.g. every few minutes.
   */
  async sweep(options: { olderThanMs?: number; limit?: number; lookup?: PayoutLookup } = {}): Promise<SweepResult[]> {
    const before = new Date(this.now().getTime() - (options.olderThanMs ?? 15 * 60 * 1000));
    const results: SweepResult[] = [];
    for (const record of await this.store.listOpen(before, options.limit ?? 100)) {
      const attempt = record.attempts.find((a) => a.outcome === 'submitted' || a.outcome === 'unknown')!;
      const base = { reference: record.reference, provider: attempt.provider };
      const route = this.routes.find((r) => r.provider === attempt.provider);
      if (!route) {
        results.push({ ...base, outcome: 'unknown_route' });
        continue;
      }
      let status: 'completed' | 'failed' | 'reversed' | 'pending' | undefined;
      try {
        if (attempt.providerPayoutId) {
          status = fromPayoutStatus((await route.adapter.getPayout(attempt.providerPayoutId)).status);
        } else if (options.lookup) {
          status = await options.lookup({ reference: record.reference, provider: route.provider, adapter: route.adapter });
        } else {
          results.push({ ...base, outcome: 'needs_manual_check' });
          continue;
        }
      } catch (e) {
        results.push({ ...base, outcome: 'check_failed', error: (e as Error)?.message?.slice(0, 300) ?? String(e) });
        continue;
      }
      if (status !== 'completed' && status !== 'failed' && status !== 'reversed') {
        results.push({ ...base, outcome: status === 'pending' ? 'still_pending' : 'needs_manual_check' });
        continue;
      }
      const r = await this.resolve(record.reference, route.provider, status);
      results.push({
        ...base,
        outcome: status,
        canReroute: r.canReroute,
        event: { type: `events.payout.${status}`, provider: route.provider, id: `sweep:${record.reference}:${route.provider}:${status}`, data: { reference: record.reference } },
      });
    }
    return results;
  }

  /** The configured routes, without adapters or cost functions: safe to show to API clients. */
  describeRoutes(): { provider: string; currencies: string[]; countries?: string[]; enabled: boolean }[] {
    return this.routes.map((r) => ({
      provider: r.provider,
      currencies: r.currencies.map((c) => c.toUpperCase()),
      ...(r.countries ? { countries: r.countries.map((c) => c.toUpperCase()) } : {}),
      enabled: r.enabled !== false,
    }));
  }

  getRecord(reference: string): Promise<RouteRecord | undefined> {
    return this.store.get(reference);
  }

  private comparator(): (a: Candidate, b: Candidate) => number {
    const s = this.o.strategy ?? 'cheapest';
    if (typeof s === 'function') return s;
    const byCost = (a: Candidate, b: Candidate) => (a.cost === undefined ? (b.cost === undefined ? 0 : 1) : b.cost === undefined ? -1 : a.cost < b.cost ? -1 : a.cost > b.cost ? 1 : 0);
    const byRate = (a: Candidate, b: Candidate) => b.successRate - a.successRate;
    const byPriority = (a: Candidate, b: Candidate) => a.priority - b.priority;
    const chain = (...fs: ((a: Candidate, b: Candidate) => number)[]) => (a: Candidate, b: Candidate) => {
      for (const f of fs) {
        const r = f(a, b);
        if (r !== 0) return r;
      }
      return 0;
    };
    if (s === 'reliable') return chain(byRate, byCost, byPriority);
    if (s === 'priority') return chain(byPriority, byCost);
    return chain(byCost, byRate, byPriority);
  }

  private now(): Date {
    return (this.o.now ?? (() => new Date()))();
  }
}

function fromAttempt(reference: string, a: Attempt, attempts: Attempt[], reused: boolean): PayoutRouteResult {
  if (a.outcome === 'submitted' || a.outcome === 'completed') {
    return { status: a.outcome, reference, provider: a.provider, ...(a.providerPayoutId ? { providerPayoutId: a.providerPayoutId } : {}), attempts, reused };
  }
  if (a.outcome === 'unknown') return { status: 'unknown', reference, provider: a.provider, attempts, reused };
  if (a.outcome === 'conflict') return { status: 'conflict', reference, provider: a.provider, attempts, reused };
  return { status: 'reversed', reference, provider: a.provider, attempts, reused };
}

function fromPayoutStatus(s: PayoutStatus | undefined): 'completed' | 'failed' | 'reversed' | 'pending' | undefined {
  if (s === 'completed') return 'completed';
  if (s === 'reversed') return 'reversed';
  if (s === 'failed' || s === 'cancelled') return 'failed';
  if (s === 'pending' || s === 'processing') return 'pending';
  return undefined;
}

/**
 * Fingerprint of what must not change between retries of one reference: who is paid, how much,
 * from which account, and the provider-specific options. Narration and metadata may change.
 */
export function requestHash(r: PayoutRequest): string {
  return crypto
    .createHash('sha256')
    .update(
      canonical({
        amount: r.amount,
        currency: r.currency.toUpperCase(),
        beneficiary: r.beneficiary ?? null,
        sourceAccountId: r.sourceAccountId ?? null,
        providerOptions: r.providerOptions ?? null,
      }),
    )
    .digest('hex');
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v as object)
    .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}
