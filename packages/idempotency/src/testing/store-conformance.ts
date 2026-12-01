/* Behaviour every IdempotencyStore must have. */
import { IdempotencyStore } from '../store';

export function idempotencyStoreConformance(name: string, h: { make(): Promise<IdempotencyStore>; prefix(): string }): void {
  describe(`${name} idempotency store conformance`, () => {
    let store: IdempotencyStore;
    let p: string;
    const t0 = new Date('2026-12-01T12:00:00Z');
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    const res = { statusCode: 201, headers: {}, body: { id: 'po_1' }, createdAt: t0.toISOString() };
    const input = (k: string, body = 'A', ttl = 3600, lock = 120, now = t0) => ({
      key: p + k,
      bodyHash: body,
      expiresAt: new Date(now.getTime() + ttl * 1000),
      lockExpiresAt: new Date(now.getTime() + lock * 1000),
      record: {
        key: { key: p + k, method: 'POST', path: '/payouts', orgId: 'o', clientKey: k, bodyHash: body, hash: k, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + ttl * 1000).toISOString() },
        locked: true,
      },
    });

    beforeEach(async () => {
      store = await h.make();
      p = h.prefix();
    });

    it('hands out a key once, then replays the stored response', async () => {
      expect(await store.acquire(input('a'), t0)).toEqual({ state: 'acquired' });
      expect(await store.acquire(input('a'), at(1))).toEqual({ state: 'in_progress' });
      await store.complete(p + 'a', 'A', res);
      expect(await store.acquire(input('a'), at(2))).toEqual({ state: 'completed', response: res });
      expect(await store.get(p + 'a')).toMatchObject({ locked: false, response: res, key: { clientKey: 'a' } });
    });

    it('rejects a reused key with a different body, in flight or done', async () => {
      await store.acquire(input('a'), t0);
      expect(await store.acquire(input('a', 'B'), at(1))).toEqual({ state: 'mismatch' });
      await store.complete(p + 'a', 'B', res); // wrong body: ignored
      expect(await store.acquire(input('a'), at(1))).toEqual({ state: 'in_progress' });
      await store.complete(p + 'a', 'A', res);
      expect(await store.acquire(input('a', 'B'), at(2))).toEqual({ state: 'mismatch' });
    });

    it('takes over an abandoned lock, but only for the same body', async () => {
      await store.acquire(input('a', 'A', 3600, 60), t0);
      expect(await store.acquire(input('a', 'B', 3600, 60, at(61)), at(61))).toEqual({ state: 'mismatch' });
      expect(await store.acquire(input('a', 'A', 3600, 60, at(61)), at(61))).toEqual({ state: 'acquired' });
    });

    it('lets the key be reused once the record expires, and cleans it up', async () => {
      await store.acquire(input('a', 'A', 10), t0);
      await store.complete(p + 'a', 'A', res);
      await store.acquire(input('b', 'A', 10), t0);
      expect(await store.acquire(input('a', 'B', 10, 120, at(11)), at(11))).toEqual({ state: 'acquired' });
      expect(await store.cleanup(at(11))).toBeGreaterThanOrEqual(1);
      expect(await store.get(p + 'b')).toBeUndefined();
    });

    it('forgets a released key, but never a completed one', async () => {
      await store.acquire(input('a'), t0);
      await store.release(p + 'a', 'A');
      expect(await store.acquire(input('a'), at(1))).toEqual({ state: 'acquired' });
      await store.complete(p + 'a', 'A', res);
      await store.release(p + 'a', 'A');
      expect(await store.acquire(input('a'), at(2))).toMatchObject({ state: 'completed' });
    });

    it('gives the key to exactly one of many racing requests', async () => {
      const results = await Promise.all(Array.from({ length: 20 }, () => store.acquire(input('race'), t0)));
      expect(results.filter((r) => r.state === 'acquired')).toHaveLength(1);
      expect(results.filter((r) => r.state === 'in_progress')).toHaveLength(19);
    });
  });
}
