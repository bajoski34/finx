import { NotSupportedError, ProviderError } from '@finxjs/adapters';
import { PayoutRequest } from '@finxjs/core-domain';
import { PayoutRouter, RoutingError } from './router';
import { HealthTracker } from './health';
import { fakeAdapter } from './testing/fake-adapter';

const req = (over: Partial<PayoutRequest> = {}): PayoutRequest => ({
  amount: 500_000,
  currency: 'NGN',
  reference: 'po-1',
  beneficiary: { country: 'NG', bank: { bankCode: '044', accountNumber: '0690000040' } },
  ...over,
});
const reject = (status: number) => () => {
  throw new ProviderError('x', status, null);
};

function setup(opts: { strategy?: any; maxAttempts?: number; health?: any } = {}) {
  const a = fakeAdapter('a');
  const b = fakeAdapter('b');
  const c = fakeAdapter('c');
  const attempts: string[] = [];
  const router = new PayoutRouter({
    routes: [
      { provider: 'a', adapter: a.adapter, currencies: ['NGN', 'KES'], cost: () => 1000, priority: 3 },
      { provider: 'b', adapter: b.adapter, currencies: ['NGN'], cost: () => 2000, priority: 1 },
      { provider: 'c', adapter: c.adapter, currencies: ['ngn'], cost: () => 3000n, priority: 2, countries: ['NG', 'GH'] },
    ],
    onAttempt: (x) => attempts.push(`${x.provider}:${x.outcome}`),
    ...opts,
  });
  return { router, a, b, c, attempts };
}

describe('PayoutRouter.plan', () => {
  it('ranks by cost by default and explains every exclusion', () => {
    const k = fakeAdapter('k');
    const router = new PayoutRouter({
      routes: [
        { provider: 'pricey', adapter: k.adapter, currencies: ['NGN'], cost: () => 900 },
        { provider: 'cheap', adapter: k.adapter, currencies: ['NGN'], cost: () => 100 },
        { provider: 'nocost', adapter: k.adapter, currencies: ['NGN'] },
        { provider: 'off', adapter: k.adapter, currencies: ['NGN'], enabled: false },
        { provider: 'usd', adapter: k.adapter, currencies: ['USD'] },
        { provider: 'gh', adapter: k.adapter, currencies: ['NGN'], countries: ['GH'] },
        { provider: 'small', adapter: k.adapter, currencies: ['NGN'], maxAmount: 1000 },
        { provider: 'big', adapter: k.adapter, currencies: ['NGN'], minAmount: 10_000_000 },
        { provider: 'broken', adapter: k.adapter, currencies: ['NGN'], cost: () => { throw new Error('rate card missing'); } },
      ],
    });
    expect(router.plan(req()).map((c) => [c.provider, c.eligible ? 'ok' : c.reason])).toEqual([
      ['cheap', 'ok'],
      ['pricey', 'ok'],
      ['nocost', 'ok'],
      ['off', 'disabled'],
      ['usd', 'currency'],
      ['gh', 'country'],
      ['small', 'above_max'],
      ['big', 'below_min'],
      ['broken', 'cost_error'],
    ]);
  });

  it('supports reliable, priority and custom strategies', () => {
    expect(setup({ strategy: 'priority' }).router.plan(req()).map((c) => c.provider)).toEqual(['b', 'c', 'a']);
    const { router } = setup({ strategy: 'reliable' });
    for (let i = 0; i < 5; i++) router.health.record('a', 'NGN', false);
    for (let i = 0; i < 5; i++) router.health.record('c', 'NGN', true);
    expect(router.plan(req()).map((c) => c.provider)).toEqual(['c', 'b', 'a']);
    expect(setup({ strategy: (x: any, y: any) => y.provider.localeCompare(x.provider) }).router.plan(req()).map((c) => c.provider)).toEqual(['c', 'b', 'a']);
  });

  it('rejects bad route lists', () => {
    const k = fakeAdapter('k').adapter;
    expect(() => new PayoutRouter({ routes: [{ provider: 'x', adapter: k, currencies: ['NGN'] }, { provider: 'x', adapter: k, currencies: ['NGN'] }] })).toThrow(RoutingError);
    expect(() => new PayoutRouter({ routes: [{ provider: 'x', adapter: k, currencies: [] }] })).toThrow(/currency/);
  });
});

describe('PayoutRouter.payout', () => {
  it('sends through the cheapest provider', async () => {
    const { router, a, b } = setup();
    expect(await router.payout(req())).toMatchObject({ status: 'submitted', provider: 'a', providerPayoutId: 'a_po-1', reused: false });
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
  });

  it('fails over when a provider definitely refused', async () => {
    const { router, a, b, attempts } = setup();
    a.respond(reject(429));
    b.respond(() => {
      throw new NotSupportedError('b', 'createPayout');
    });
    const r = await router.payout(req());
    expect(r).toMatchObject({ status: 'submitted', provider: 'c' });
    expect(attempts).toEqual(['a:rejected', 'b:rejected', 'c:submitted']);
    expect(r.attempts[0]).toMatchObject({ provider: 'a', outcome: 'rejected', status: 429 });
  });

  it.each([0, 408, 409, 500, 503])('never fails over after an ambiguous %s, and never resends', async (status) => {
    const { router, a, b, c } = setup();
    a.respond(reject(status));
    expect(await router.payout(req())).toMatchObject({ status: 'unknown', provider: 'a' });
    expect(b.calls.length + c.calls.length).toBe(0);
    // The caller retries: still pinned to a, nothing sent anywhere.
    expect(await router.payout(req())).toMatchObject({ status: 'unknown', provider: 'a', reused: true });
    expect(a.calls).toHaveLength(1);
    expect(b.calls.length + c.calls.length).toBe(0);
  });

  it('treats an unexpected throw as unknown', async () => {
    const { router, a, b } = setup();
    a.respond(() => {
      throw new TypeError('cannot read properties of undefined');
    });
    expect((await router.payout(req())).status).toBe('unknown');
    expect(b.calls).toHaveLength(0);
  });

  it('returns the same result for a retried reference without calling anyone', async () => {
    const { router, a } = setup();
    await router.payout(req());
    expect(await router.payout(req())).toMatchObject({ status: 'submitted', provider: 'a', reused: true });
    expect(a.calls).toHaveLength(1);
  });

  it('moves on when a provider reports failure straight away', async () => {
    const { router, a } = setup();
    a.respond(() => ({ id: 'x', transactionId: 't', status: 'failed' }));
    expect(await router.payout(req())).toMatchObject({ status: 'submitted', provider: 'b' });
  });

  it('says not_sent, with reasons, when nobody takes it', async () => {
    const { router, a, b, c } = setup();
    [a, b, c].forEach((x) => x.respond(reject(400)));
    const r = await router.payout(req());
    expect(r.status).toBe('not_sent');
    expect(r.status === 'not_sent' && r.candidates.map((x) => x.reason)).toEqual(['already_tried', 'already_tried', 'already_tried']);
  });

  it('stops after maxAttempts', async () => {
    const { router, a, b, c } = setup({ maxAttempts: 2 });
    [a, b].forEach((x) => x.respond(reject(400)));
    expect((await router.payout(req())).status).toBe('not_sent');
    expect(c.calls).toHaveLength(0);
  });

  it('requires a reference and refuses to reuse one for a different payout', async () => {
    const { router } = setup();
    await expect(router.payout(req({ reference: undefined }))).rejects.toMatchObject({ code: 'reference_required' });
    await router.payout(req());
    await expect(router.payout(req({ amount: 999_999 }))).rejects.toMatchObject({ code: 'reference_reused' });
    await expect(router.payout(req({ beneficiary: { country: 'NG', bank: { bankCode: '058', accountNumber: '1111111111' } } }))).rejects.toMatchObject({ code: 'reference_reused' });
    await expect(router.payout(req({ sourceAccountId: 'other-wallet' }))).rejects.toMatchObject({ code: 'reference_reused' });
    await expect(router.payout(req({ providerOptions: { purposeOfPayment: 'salary' } }))).rejects.toMatchObject({ code: 'reference_reused' });
    // Key order and narration don't matter.
    expect((await router.payout({ narration: 'x', currency: 'ngn', amount: 500_000, reference: 'po-1', beneficiary: { bank: { accountNumber: '0690000040', bankCode: '044' }, country: 'NG' } })).reused).toBe(true);
  });

  it('lets only one of two concurrent calls route a reference', async () => {
    const { router, a } = setup();
    let release!: () => void;
    a.respond((r) => new Promise((res) => (release = () => res({ id: 'a1', transactionId: 't', status: 'pending', reference: r.reference } as any))));
    const first = router.payout(req());
    await new Promise((r) => setTimeout(r, 5));
    await expect(router.payout(req())).rejects.toMatchObject({ code: 'in_progress' });
    release();
    expect((await first).status).toBe('submitted');
    expect(a.calls).toHaveLength(1);
  });

  it('lets each route prepare its own request, but never change the amount or reference', async () => {
    const { b } = setup();
    const k = fakeAdapter('k');
    const router = new PayoutRouter({
      routes: [{ provider: 'k', adapter: k.adapter, currencies: ['NGN'], prepare: (r) => ({ ...r, amount: 1, reference: 'hijack', sourceAccountId: 'k-wallet' }) }],
    });
    await router.payout(req());
    expect(k.calls[0]).toMatchObject({ amount: 500_000, reference: 'po-1', currency: 'NGN', sourceAccountId: 'k-wallet' });
    expect(b.calls).toHaveLength(0);
  });

  it('skips a provider whose circuit is open, then probes it after the cooldown', async () => {
    let clock = Date.parse('2026-12-02T08:00:00Z');
    const a = fakeAdapter('a');
    const b = fakeAdapter('b');
    const router = new PayoutRouter({
      routes: [
        { provider: 'a', adapter: a.adapter, currencies: ['NGN'], cost: () => 1 },
        { provider: 'b', adapter: b.adapter, currencies: ['NGN'], cost: () => 2 },
      ],
      health: { minSamples: 3, cooldownMs: 60_000 },
      now: () => new Date(clock),
    });
    a.respond(reject(429));
    for (let i = 0; i < 3; i++) expect(await router.payout(req({ reference: `r${i}` }))).toMatchObject({ provider: 'b' });
    expect(router.health.get('a', 'NGN').circuit).toBe('open');
    await router.payout(req({ reference: 'r3' }));
    expect(a.calls).toHaveLength(3); // skipped while open

    clock += 60_000;
    a.respond((r) => ({ id: `a_${r.reference}`, transactionId: 't', status: 'pending' }));
    expect(await router.payout(req({ reference: 'r4' }))).toMatchObject({ provider: 'a' });
    expect(router.health.get('a', 'NGN').circuit).toBe('closed');
  });

  it('accepts a shared HealthTracker', () => {
    const health = new HealthTracker();
    const { router } = setup({ health });
    expect(router.health).toBe(health);
  });
});

describe('PayoutRouter.observe and resolve', () => {
  const event = (type: string, provider: string, reference = 'po-1') => ({ type, provider, data: { reference, currency: 'NGN' } });

  it('reroutes after a confirmed failure, never back to the failed provider', async () => {
    const { router, a, b } = setup();
    await router.payout(req());
    expect(await router.observe(event('events.payout.failed', 'a'))).toEqual({ reference: 'po-1', outcome: 'failed', canReroute: true });
    expect(await router.payout(req())).toMatchObject({ status: 'submitted', provider: 'b', reused: false });
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });

  it('cannot reroute when every route has been tried or none takes the currency', async () => {
    const only = fakeAdapter('only');
    const router = new PayoutRouter({ routes: [{ provider: 'only', adapter: only.adapter, currencies: ['NGN'] }] });
    await router.payout(req());
    expect(await router.observe(event('events.payout.failed', 'only'))).toMatchObject({ outcome: 'failed', canReroute: false });
    const { router: r2 } = setup();
    await r2.payout(req({ reference: 'k', currency: 'KES' }));
    expect(await r2.observe({ type: 'events.payout.failed', provider: 'a', data: { reference: 'k', currency: 'KES' } })).toMatchObject({ canReroute: false });
  });

  it('resolves an unknown payout by hand, then reroutes only if it failed', async () => {
    const { router, a, b } = setup();
    a.respond(reject(0));
    await router.payout(req());
    expect(await router.resolve('po-1', 'a', 'completed', 'NGN')).toMatchObject({ outcome: 'completed', canReroute: false });
    expect(await router.payout(req())).toMatchObject({ status: 'completed', provider: 'a', reused: true });
    expect(b.calls).toHaveLength(0);
  });

  it('never reroutes a reversal on its own', async () => {
    const { router, b } = setup();
    await router.payout(req());
    await router.observe(event('events.payout.completed', 'a'));
    expect(await router.observe(event('events.payout.failed', 'a'))).toMatchObject({ outcome: 'reversed', canReroute: false });
    expect(await router.payout(req())).toMatchObject({ status: 'reversed', provider: 'a' });
    expect(b.calls).toHaveLength(0);
  });

  it('ignores events it cannot use', async () => {
    const { router } = setup();
    expect(await router.observe(event('events.payout.pending', 'a'))).toMatchObject({ ignored: 'not_a_final_payout_event' });
    expect(await router.observe({ type: 'events.payout.failed', data: {} })).toMatchObject({ ignored: 'no_reference_or_provider' });
    expect(await router.observe(event('events.payout.failed', 'a', 'never-routed'))).toMatchObject({ ignored: 'unknown_reference_or_provider' });
  });

  it('learns from webhooks', async () => {
    const { router } = setup();
    for (let i = 0; i < 4; i++) {
      await router.payout(req({ reference: `w${i}` }));
      await router.observe(event('events.payout.failed', 'a', `w${i}`));
    }
    expect(router.health.get('a', 'NGN').successRate).toBeLessThan(0.5);
  });
});

describe('PayoutRouter.sweep', () => {
  let clock = Date.parse('2026-12-02T08:00:00Z');
  const make = () => {
    const a = fakeAdapter('a');
    const b = fakeAdapter('b');
    const statuses: Record<string, string | Error> = {};
    (a.adapter as any).getPayout = async (id: string) => {
      const s = statuses[id];
      if (s instanceof Error) throw s;
      return { id, transactionId: 't', status: s };
    };
    const router = new PayoutRouter({
      routes: [
        { provider: 'a', adapter: a.adapter, currencies: ['NGN'], cost: () => 1 },
        { provider: 'b', adapter: b.adapter, currencies: ['NGN'], cost: () => 2 },
      ],
      now: () => new Date(clock),
    });
    return { router, a, b, statuses };
  };

  it('asks the provider about old open payouts and returns events to settle', async () => {
    const { router, statuses } = make();
    for (const ref of ['done', 'bounced', 'slow', 'fresh']) {
      if (ref === 'fresh') clock += 20 * 60 * 1000;
      await router.payout(req({ reference: ref }));
    }
    Object.assign(statuses, { a_done: 'completed', a_bounced: 'failed', a_slow: 'processing', a_fresh: 'completed' });
    const results = await router.sweep({ olderThanMs: 15 * 60 * 1000 });
    expect(results.map((r) => [r.reference, r.outcome, r.canReroute])).toEqual([
      ['done', 'completed', false],
      ['bounced', 'failed', true],
      ['slow', 'still_pending', undefined],
    ]);
    expect(results[0].event).toMatchObject({ type: 'events.payout.completed', provider: 'a', data: { reference: 'done' } });
    // Recorded: the next sweep only sees the slow one, and the bounced one can be rerouted.
    expect((await router.sweep({ olderThanMs: 15 * 60 * 1000 })).map((r) => r.reference)).toEqual(['slow']);
    expect(await router.payout(req({ reference: 'bounced' }))).toMatchObject({ status: 'submitted', provider: 'b' });
  });

  it('uses a lookup for unknown payouts with no provider id, and flags them when there is none', async () => {
    const { router, a } = make();
    a.respond(reject(0));
    await router.payout(req({ reference: 'lost' }));
    clock += 60 * 60 * 1000;
    expect(await router.sweep()).toEqual([{ reference: 'lost', provider: 'a', outcome: 'needs_manual_check' }]);
    const lookup = jest.fn(async () => 'completed' as const);
    expect((await router.sweep({ lookup }))[0]).toMatchObject({ outcome: 'completed', canReroute: false });
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ reference: 'lost', provider: 'a' }));
  });

  it('reports a failed status check without changing anything', async () => {
    const { router, statuses } = make();
    await router.payout(req({ reference: 'x' }));
    statuses['a_x'] = new Error('provider down');
    clock += 60 * 60 * 1000;
    expect(await router.sweep()).toEqual([{ reference: 'x', provider: 'a', outcome: 'check_failed', error: 'provider down' }]);
    expect((await router.getRecord('x'))?.attempts[0].outcome).toBe('submitted');
  });
});

describe('conflicting outcomes', () => {
  const event = (type: string, provider: string, reference = 'po-1') => ({ type, provider, data: { reference, currency: 'NGN' } });

  it('flags a late success from a provider that already failed, after the payout was rerouted', async () => {
    const conflicts: unknown[] = [];
    const a = fakeAdapter('a');
    const b = fakeAdapter('b');
    const router = new PayoutRouter({
      routes: [
        { provider: 'a', adapter: a.adapter, currencies: ['NGN'], cost: () => 1 },
        { provider: 'b', adapter: b.adapter, currencies: ['NGN'], cost: () => 2 },
      ],
      onConflict: (c) => conflicts.push(c),
    });
    await router.payout(req());
    expect(await router.observe(event('events.payout.failed', 'a'))).toMatchObject({ canReroute: true });
    expect(await router.payout(req())).toMatchObject({ status: 'submitted', provider: 'b' });

    // Provider A changes its mind.
    expect(await router.observe(event('events.payout.completed', 'a'))).toEqual({ reference: 'po-1', outcome: 'conflict', canReroute: false, conflict: true });
    expect(conflicts).toHaveLength(1);
    expect(await router.payout(req())).toMatchObject({ status: 'conflict', provider: 'a', reused: true });

    // B completing doesn't hide the conflict, repeats don't re-alert, and nothing is resent anywhere.
    await router.observe(event('events.payout.completed', 'b'));
    await router.observe(event('events.payout.completed', 'a'));
    expect(await router.payout(req())).toMatchObject({ status: 'conflict' });
    expect(conflicts).toHaveLength(1);
    expect(a.calls.length + b.calls.length).toBe(2);
    expect((await router.getRecord('po-1'))?.attempts.map((x) => `${x.provider}:${x.outcome}`)).toEqual(['a:conflict', 'b:completed']);
  });

  it('flags a late success even when nothing was rerouted', async () => {
    const only = fakeAdapter('only');
    const router = new PayoutRouter({ routes: [{ provider: 'only', adapter: only.adapter, currencies: ['NGN'] }] });
    await router.payout(req());
    await router.observe(event('events.payout.failed', 'only'));
    expect(await router.observe(event('events.payout.completed', 'only'))).toMatchObject({ outcome: 'conflict', conflict: true });
  });
});

describe('PayoutRouter.monitorSettled', () => {
  it('pages through completed payouts and reports returns, failures to check, and unclear states', async () => {
    let clock = Date.parse('2026-12-02T08:00:00Z');
    const a = fakeAdapter('a');
    const statuses: Record<string, any> = {};
    (a.adapter as any).getPayout = async (id: string) => {
      if (statuses[id] instanceof Error) throw statuses[id];
      return { id, transactionId: 't', status: statuses[id] ?? 'completed' };
    };
    const router = new PayoutRouter({ routes: [{ provider: 'a', adapter: a.adapter, currencies: ['NGN'] }], now: () => new Date(clock) });
    for (const ref of ['p1', 'p2', 'p3', 'p4', 'p5']) {
      await router.payout(req({ reference: ref }));
      await router.resolve(ref, 'a', 'completed');
    }
    Object.assign(statuses, { 'a_p2': 'reversed', 'a_p3': 'failed', 'a_p4': new Error('provider down'), 'a_p5': 'pending' });
    clock += 60 * 60 * 1000;

    const first = await router.monitorSettled({ limit: 3 });
    expect(first.results.map((r) => `${r.reference}:${r.outcome}`)).toEqual(['p1:still_completed', 'p2:reversed', 'p3:reversed']);
    expect(first.results[1].event).toMatchObject({ type: 'events.payout.reversed', provider: 'a', data: { reference: 'p2' } });
    const second = await router.monitorSettled({ limit: 3, cursor: first.nextCursor });
    expect(second.results.map((r) => `${r.reference}:${r.outcome}`)).toEqual(['p4:check_failed', 'p5:needs_manual_check']);
    expect(second.nextCursor).toBeUndefined();
    expect((await router.getRecord('p2'))?.attempts[0].outcome).toBe('reversed');
    expect((await router.getRecord('p4'))?.attempts[0].outcome).toBe('completed');

    // Outside the window, nothing is checked.
    clock += 30 * 24 * 60 * 60 * 1000;
    expect((await router.monitorSettled()).results).toEqual([]);
  });
});
