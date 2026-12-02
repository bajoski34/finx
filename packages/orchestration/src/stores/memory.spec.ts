import { MemoryRouteStore } from './memory';
import { routeStoreConformance } from '../testing/store-conformance';

routeStoreConformance('memory', { make: async () => new MemoryRouteStore(), prefix: () => '' });
