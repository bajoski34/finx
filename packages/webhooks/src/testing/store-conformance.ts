/* Behaviour every InboxStore must have. */
import { InboxStore } from '../types';

export interface InboxHarness {
  make(): Promise<InboxStore>;
  prefix: () => string;
  concurrent?: boolean;
}

export function inboxStoreConformance(name: string, h: InboxHarness): void {
  describe(`${name} inbox store conformance`, () => {
    let store: InboxStore;
    let p: string;
    const t0 = new Date('2026-12-01T12:00:00Z');
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    const ev = (id: string) => ({ id: `${p}${id}`, provider: 'flutterwave', type: 'events.payout.completed', providerEventId: id, data: { reference: id, amount: '500' }, payload: { event: 'transfer.completed' } });

    beforeEach(async () => {
      store = await h.make();
      p = h.prefix();
    });

    it('stores each delivery once', async () => {
      expect(await store.insert(ev('a'), t0)).toBe(true);
      expect(await store.insert(ev('a'), at(1))).toBe(false);
      expect(await store.get(`${p}a`)).toMatchObject({ status: 'pending', attempts: 0, data: { reference: 'a' }, providerEventId: 'a' });
    });

    it('leases due events oldest first and counts attempts', async () => {
      await store.insert(ev('b'), at(1));
      await store.insert(ev('a'), t0);
      const claimed = await store.claim(10, 30_000, at(2));
      expect(claimed.map((e) => e.id).filter((id) => id.startsWith(p))).toEqual([`${p}a`, `${p}b`]);
      expect(claimed.every((e) => e.status === 'processing' && e.attempts === 1)).toBe(true);
      expect((await store.claim(10, 30_000, at(3))).filter((e) => e.id.startsWith(p))).toEqual([]);
    });

    it('lets another worker take an event whose lease ran out', async () => {
      await store.insert(ev('a'), t0);
      await store.claim(10, 30_000, t0);
      const again = (await store.claim(10, 30_000, at(31))).filter((e) => e.id.startsWith(p));
      expect(again.map((e) => [e.id, e.attempts])).toEqual([[`${p}a`, 2]]);
    });

    it('waits until the retry time after a failure, then dead-letters', async () => {
      await store.insert(ev('a'), t0);
      await store.claim(10, 30_000, t0);
      await store.fail(`${p}a`, 'Error: boom', at(60));
      expect(await store.get(`${p}a`)).toMatchObject({ status: 'pending', lastError: 'Error: boom' });
      expect((await store.claim(10, 30_000, at(59))).filter((e) => e.id.startsWith(p))).toHaveLength(0);
      expect((await store.claim(10, 30_000, at(60))).filter((e) => e.id.startsWith(p))).toHaveLength(1);
      await store.fail(`${p}a`, 'Error: again', null);
      expect(await store.get(`${p}a`)).toMatchObject({ status: 'dead', attempts: 2 });
      expect((await store.list({ status: 'dead', limit: 1000 })).some((e) => e.id === `${p}a`)).toBe(true);
    });

    it('completes and requeues', async () => {
      await store.insert(ev('a'), t0);
      expect(await store.requeue(`${p}a`, t0)).toBe(false); // still pending
      await store.claim(10, 30_000, t0);
      await store.complete(`${p}a`, at(1));
      expect(await store.get(`${p}a`)).toMatchObject({ status: 'done', processedAt: at(1).toISOString() });
      expect(await store.requeue(`${p}a`, at(2))).toBe(true);
      expect(await store.get(`${p}a`)).toMatchObject({ status: 'pending', attempts: 0 });
    });

    if (h.concurrent) {
      it('never gives the same event to two workers', async () => {
        for (let i = 0; i < 60; i++) await store.insert(ev(`c${i}`), t0);
        const batches = await Promise.all(Array.from({ length: 6 }, () => store.claim(15, 30_000, at(1))));
        const ids = batches.flat().map((e) => e.id).filter((id) => id.startsWith(p));
        expect(ids).toHaveLength(60);
        expect(new Set(ids).size).toBe(60);
      });
    }
  });
}
