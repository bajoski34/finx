import { MemoryLedgerStore } from './memory';
import { ledgerConformance } from '../testing/conformance';

let clock = Date.now();

ledgerConformance('memory', {
  make: async () => new MemoryLedgerStore({ now: () => clock }),
  advance: async (ms) => {
    clock += ms;
  },
  releasesExpiredBalancesImmediately: true,
  concurrent: true,
  prefix: () => '',
});
