/* Shared behaviour every LedgerStore must have. Used by each driver's spec. */
import { LedgerError } from '../errors';
import { Ledger } from '../ledger';
import { LedgerStore } from '../types';

export interface ConformanceHarness {
  /** A fresh, empty store. */
  make(): Promise<LedgerStore>;
  /** Move time forward: a fake clock for in-memory stores, a real sleep for servers. */
  advance(ms: number): Promise<void>;
  /** Whether an expired reservation's balance is released as soon as it expires. */
  releasesExpiredBalancesImmediately: boolean;
  /** Whether separate clients can race on the same accounts (Postgres, TigerBeetle). */
  concurrent?: boolean;
  /** Unique id prefix per test, so tests against a shared server do not collide. */
  prefix: () => string;
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e) => (e instanceof LedgerError ? e.code : `unexpected: ${e?.message ?? e}`),
  );

export function ledgerConformance(name: string, h: ConformanceHarness): void {
  describe(`${name} ledger store conformance`, () => {
    let ledger: Ledger;
    let p: string;
    let wallet: string, float: string, fees: string, equity: string;

    beforeEach(async () => {
      ledger = new Ledger(await h.make());
      p = h.prefix();
      wallet = `${p}wallet`;
      float = `${p}float`;
      fees = `${p}fees`;
      equity = `${p}equity`;
      await ledger.openAccounts([
        { id: wallet, currency: 'NGN', type: 'liability', noOverdraft: true },
        { id: float, currency: 'NGN', type: 'asset' },
        { id: fees, currency: 'NGN', type: 'revenue' },
        { id: equity, currency: 'NGN', type: 'equity' },
      ]);
      // Fund the wallet with 10,000.00: money arrives at the float, owed to the customer.
      await ledger.record({ id: `${p}fund`, legs: [{ debit: float, credit: wallet, amount: 1_000_000 }] });
    });

    it('opens accounts idempotently and rejects conflicting duplicates', async () => {
      await ledger.openAccount({ id: wallet, currency: 'NGN', type: 'liability', noOverdraft: true });
      expect(await code(ledger.openAccount({ id: wallet, currency: 'NGN', type: 'asset' }))).toBe('exists_with_different_fields');
      expect((await ledger.getAccount(wallet))?.normalBalance).toBe('credit');
    });

    it('records money and reports balances on the normal side', async () => {
      expect((await ledger.balance(wallet)).posted).toBe(1_000_000n);
      expect((await ledger.balance(float)).posted).toBe(1_000_000n);
      expect((await ledger.balance(wallet)).available).toBe(1_000_000n);
    });

    it('never lets a noOverdraft account go below zero', async () => {
      expect(await code(ledger.record({ id: `${p}too-much`, legs: [{ debit: wallet, credit: float, amount: 1_000_001 }] }))).toBe('insufficient_funds');
      expect((await ledger.balance(wallet)).posted).toBe(1_000_000n);
    });

    it('applies all legs of an entry or none', async () => {
      const r = await code(
        ledger.record({
          id: `${p}atomic`,
          legs: [
            { debit: wallet, credit: float, amount: 500_000 },
            { debit: wallet, credit: fees, amount: 600_000 },
          ],
        }),
      );
      expect(r).toBe('insufficient_funds');
      expect((await ledger.balance(wallet)).posted).toBe(1_000_000n);
      expect((await ledger.balance(fees)).posted).toBe(0n);
      expect(await ledger.getEntry(`${p}atomic`)).toBeUndefined();
    });

    it('rejects transfers between currencies and unknown accounts', async () => {
      await ledger.openAccount({ id: `${p}usd`, currency: 'USD', type: 'asset' });
      expect(await code(ledger.record({ id: `${p}x`, legs: [{ debit: `${p}usd`, credit: wallet, amount: 1 }] }))).toBe('currency_mismatch');
      expect(await code(ledger.record({ id: `${p}y`, legs: [{ debit: `${p}nope`, credit: wallet, amount: 1 }] }))).toBe('account_not_found');
    });

    it('treats a repeated entry as a no-op and a conflicting one as an error', async () => {
      const entry = { id: `${p}pay`, legs: [{ debit: wallet, credit: float, amount: 1000 }] };
      await ledger.record(entry);
      await ledger.record(entry);
      expect((await ledger.balance(wallet)).posted).toBe(999_000n);
      expect(await code(ledger.record({ ...entry, legs: [{ ...entry.legs[0], amount: 2000 }] }))).toBe('exists_with_different_fields');
    });

    it('reserves funds so they cannot be spent twice', async () => {
      await ledger.reserve({ id: `${p}r1`, legs: [{ debit: wallet, credit: float, amount: 800_000 }] });
      const b = await ledger.balance(wallet);
      expect(b.posted).toBe(1_000_000n);
      expect(b.available).toBe(200_000n);
      expect(await code(ledger.reserve({ id: `${p}r2`, legs: [{ debit: wallet, credit: float, amount: 200_001 }] }))).toBe('insufficient_funds');
      expect((await ledger.getEntry(`${p}r1`))?.status).toBe('pending');
    });

    it('commits a reservation, idempotently', async () => {
      await ledger.reserve({ id: `${p}c`, legs: [{ debit: wallet, credit: float, amount: 300_000 }, { debit: wallet, credit: fees, amount: 5_000 }] });
      await ledger.commit(`${p}c`);
      await ledger.commit(`${p}c`);
      const b = await ledger.balance(wallet);
      expect(b.posted).toBe(695_000n);
      expect(b.available).toBe(695_000n);
      expect((await ledger.balance(fees)).posted).toBe(5_000n);
      expect((await ledger.getEntry(`${p}c`))?.status).toBe('committed');
      expect(await code(ledger.release(`${p}c`))).toBe('pending_already_posted');
    });

    it('releases a reservation and refuses to commit it afterwards', async () => {
      await ledger.reserve({ id: `${p}v`, legs: [{ debit: wallet, credit: float, amount: 300_000 }] });
      await ledger.release(`${p}v`);
      await ledger.release(`${p}v`);
      expect(await ledger.balance(wallet)).toMatchObject({ posted: 1_000_000n, available: 1_000_000n });
      expect((await ledger.getEntry(`${p}v`))?.status).toBe('released');
      expect(await code(ledger.commit(`${p}v`))).toBe('pending_already_voided');
    });

    it('posts part of a reservation and releases the rest', async () => {
      await ledger.reserve({ id: `${p}part`, legs: [{ debit: wallet, credit: float, amount: 300_000 }] });
      expect(await code(ledger.commit(`${p}part`, { amounts: [300_001] }))).toBe('post_exceeds_pending');
      await ledger.commit(`${p}part`, { amounts: [100_000] });
      expect(await ledger.balance(wallet)).toMatchObject({ posted: 900_000n, available: 900_000n });
    });

    it('settles a reservation created in the same batch', async () => {
      await ledger.store.createTransfers([
        { id: `${p}pb`, kind: 'pending', debitAccountId: wallet, creditAccountId: float, amount: 10 },
        { id: `${p}pb:post`, kind: 'post', pendingId: `${p}pb` },
      ]);
      expect((await ledger.balance(wallet)).posted).toBe(999_990n);
    });

    it('expires reservations after their timeout', async () => {
      await ledger.reserve({ id: `${p}t`, legs: [{ debit: wallet, credit: float, amount: 400_000 }] }, { timeoutSeconds: 1 });
      expect((await ledger.balance(wallet)).available).toBe(600_000n);
      await h.advance(2_100);
      expect(await code(ledger.commit(`${p}t`))).toBe('pending_expired');
      if (h.releasesExpiredBalancesImmediately) {
        expect((await ledger.balance(wallet)).available).toBe(1_000_000n);
      }
    }, 15_000);

    it('validates input before touching the store', async () => {
      expect(await code(ledger.record({ id: `${p}neg`, legs: [{ debit: wallet, credit: float, amount: -1 }] }))).toBe('invalid_input');
      expect(await code(ledger.record({ id: `${p}float`, legs: [{ debit: wallet, credit: float, amount: 1.5 }] }))).toBe('invalid_input');
      expect(await code(ledger.record({ id: `${p}same`, legs: [{ debit: wallet, credit: wallet, amount: 1 }] }))).toBe('same_account');
      expect(await code(ledger.record({ id: 'has space', legs: [{ debit: wallet, credit: float, amount: 1 }] }))).toBe('invalid_input');
    });

    if (h.concurrent) {
      it('never overspends under concurrent payouts', async () => {
        // 40 concurrent reservations of 50,000 against 1,000,000: exactly 20 may succeed.
        const results = await Promise.all(
          Array.from({ length: 40 }, (_, i) => code(ledger.reserve({ id: `${p}race${i}`, legs: [{ debit: wallet, credit: float, amount: 50_000 }] }))),
        );
        expect(results.filter((r) => r === 'ok')).toHaveLength(20);
        expect(results.filter((r) => r !== 'ok').every((r) => r === 'insufficient_funds')).toBe(true);
        expect((await ledger.balance(wallet)).available).toBe(0n);
      }, 30_000);
    }
  });
}
