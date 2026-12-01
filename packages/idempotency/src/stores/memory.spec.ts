import { MemoryIdempotencyStore } from './memory';
import { idempotencyStoreConformance } from '../testing/store-conformance';

idempotencyStoreConformance('memory', { make: async () => new MemoryIdempotencyStore(), prefix: () => '' });
