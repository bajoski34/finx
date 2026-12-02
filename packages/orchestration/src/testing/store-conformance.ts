/* Behaviour every RouteStore must have. */
import { RouteStore } from '../types';

export function routeStoreConformance(name: string, h: { make(): Promise<RouteStore>; prefix(): string }): void {
  describe(`${name} route store conformance`, () => {
    let store: RouteStore;
    let p: string;
    const t0 = new Date('2026-12-02T08:00:00Z');
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    const attempt = (provider: string, outcome: 'submitted' | 'rejected' | 'unknown' = 'submitted') => ({ provider, outcome, at: t0.toISOString() });

    beforeEach(async () => {
      store = await h.make();
      p = h.prefix();
    });

    it('locks a reference until release or the lease ends', async () => {
      expect(await store.acquire(p + 'r', 'H', 60_000, t0)).toEqual({ state: 'acquired', record: { reference: p + 'r', requestHash: 'H', attempts: [] } });
      expect(await store.acquire(p + 'r', 'H', 60_000, at(1))).toEqual({ state: 'busy' });
      expect((await store.acquire(p + 'r', 'H', 60_000, at(61))).state).toBe('acquired');
      await store.release(p + 'r');
      expect((await store.acquire(p + 'r', 'H', 60_000, at(62))).state).toBe('acquired');
    });

    it('refuses a reference reused for a different payout, locked or not', async () => {
      await store.acquire(p + 'r', 'H', 60_000, t0);
      expect(await store.acquire(p + 'r', 'OTHER', 60_000, at(1))).toEqual({ state: 'mismatch' });
      await store.release(p + 'r');
      expect(await store.acquire(p + 'r', 'OTHER', 60_000, at(2))).toEqual({ state: 'mismatch' });
    });

    it('keeps attempts in order and returns them on the next acquire', async () => {
      await store.acquire(p + 'r', 'H', 60_000, t0);
      await store.appendAttempt(p + 'r', { ...attempt('a', 'rejected'), status: 400, error: 'bad' });
      await store.appendAttempt(p + 'r', { ...attempt('b'), providerPayoutId: 'po_1' });
      await store.release(p + 'r');
      const again = await store.acquire(p + 'r', 'H', 60_000, at(1));
      expect(again.state === 'acquired' && again.record.attempts).toEqual([
        { provider: 'a', outcome: 'rejected', at: t0.toISOString(), status: 400, error: 'bad' },
        { provider: 'b', outcome: 'submitted', at: t0.toISOString(), providerPayoutId: 'po_1' },
      ]);
    });

    it('applies outcome rules: failed after completed is a reversal; rejected and reversed are final', async () => {
      await store.acquire(p + 'r', 'H', 60_000, t0);
      await store.appendAttempt(p + 'r', attempt('a', 'rejected'));
      await store.appendAttempt(p + 'r', attempt('b'));
      expect((await store.setOutcome(p + 'r', 'b', 'completed', at(1)))?.attempts.map((a) => a.outcome)).toEqual(['rejected', 'completed']);
      expect((await store.setOutcome(p + 'r', 'b', 'failed', at(2)))?.attempts[1].outcome).toBe('reversed');
      expect((await store.setOutcome(p + 'r', 'b', 'completed', at(3)))?.attempts[1].outcome).toBe('reversed');
      expect((await store.setOutcome(p + 'r', 'a', 'completed', at(3)))?.attempts[0].outcome).toBe('rejected');
      expect(await store.setOutcome(p + 'r', 'nobody', 'completed', at(3))).toBeUndefined();
      expect(await store.setOutcome(p + 'missing', 'a', 'completed', at(3))).toBeUndefined();
    });

    it('lists open payouts sent before a time, oldest first', async () => {
      const add = async (ref: string, outcome: 'submitted' | 'unknown' | 'rejected', sent: Date) => {
        await store.acquire(p + ref, 'H', 60_000, sent);
        await store.appendAttempt(p + ref, { provider: 'a', outcome, at: sent.toISOString() });
        await store.release(p + ref);
      };
      await add('late', 'submitted', at(100));
      await add('early', 'unknown', at(10));
      await add('mid', 'submitted', at(50));
      await add('refused', 'rejected', at(5));
      await add('done', 'submitted', at(6));
      await store.setOutcome(p + 'done', 'a', 'completed', at(7));
      const mine = (rs: { reference: string }[]) => rs.map((r) => r.reference).filter((r) => r.startsWith(p)).map((r) => r.slice(p.length));
      expect(mine(await store.listOpen(at(60), 100))).toEqual(['early', 'mid']);
      expect(mine(await store.listOpen(at(200), 100))).toEqual(['early', 'mid', 'late']);
    });

    it('turns a success after a confirmed failure into a final conflict', async () => {
      await store.acquire(p + 'r', 'H', 60_000, t0);
      await store.appendAttempt(p + 'r', attempt('a'));
      await store.setOutcome(p + 'r', 'a', 'failed', at(1));
      expect((await store.setOutcome(p + 'r', 'a', 'completed', at(2)))?.attempts[0].outcome).toBe('conflict');
      for (const o of ['completed', 'failed', 'reversed'] as const) {
        expect((await store.setOutcome(p + 'r', 'a', o, at(3)))?.attempts[0].outcome).toBe('conflict');
      }
    });

    it('lists completed payouts in reference order, from a cursor', async () => {
      const add = async (ref: string, sent: Date, outcome?: 'completed' | 'failed') => {
        await store.acquire(p + ref, 'H', 60_000, sent);
        await store.appendAttempt(p + ref, { provider: 'a', outcome: 'submitted', at: sent.toISOString() });
        if (outcome) await store.setOutcome(p + ref, 'a', outcome, sent);
        await store.release(p + ref);
      };
      await add('c', at(100), 'completed');
      await add('a', at(100), 'completed');
      await add('b', at(100), 'failed');
      await add('d', at(100));
      await add('old', at(1), 'completed');
      const mine = (rs: { reference: string }[]) => rs.map((r) => r.reference).filter((r) => r.startsWith(p)).map((r) => r.slice(p.length));
      expect(mine(await store.listCompleted(at(50), 100))).toEqual(['a', 'c']);
      expect(mine(await store.listCompleted(at(0), 100))).toEqual(['a', 'c', 'old']);
      expect(mine(await store.listCompleted(at(50), 100, p + 'a'))).toEqual(['c']);
    });

    it('lets exactly one of many racing callers hold a reference', async () => {
      const results = await Promise.all(Array.from({ length: 20 }, () => store.acquire(p + 'race', 'H', 60_000, t0)));
      expect(results.filter((r) => r.state === 'acquired')).toHaveLength(1);
    });

    it('never loses a webhook update that races with a new attempt', async () => {
      await store.acquire(p + 'r', 'H', 60_000, t0);
      await store.appendAttempt(p + 'r', attempt('a'));
      await Promise.all([store.setOutcome(p + 'r', 'a', 'failed', at(1)), store.appendAttempt(p + 'r', attempt('b'))]);
      expect((await store.get(p + 'r'))?.attempts.map((a) => [a.provider, a.outcome])).toEqual([
        ['a', 'failed'],
        ['b', 'submitted'],
      ]);
    });
  });
}
