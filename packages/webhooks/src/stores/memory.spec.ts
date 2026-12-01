import { MemoryInboxStore } from './memory';
import { inboxStoreConformance } from '../testing/store-conformance';

inboxStoreConformance('memory', { make: async () => new MemoryInboxStore(), prefix: () => '', concurrent: true });

it('stays bounded by forgetting finished events', async () => {
  const s = new MemoryInboxStore({ maxEvents: 2 });
  const now = new Date();
  const e = (id: string) => ({ id, provider: 'x', type: 't', data: {}, payload: {} });
  await s.insert(e('a'), now);
  await s.claim(1, 1000, now);
  await s.complete('a', now);
  await s.insert(e('b'), now);
  await s.insert(e('c'), now);
  expect(await s.get('a')).toBeUndefined();
  expect(await s.get('c')).toBeDefined();
});
