import { TbAccount, TbTransfer, TigerBeetleClientLike } from '../stores/tigerbeetle';

const CREATED = 4294967295;
const AMOUNT_MAX = (1n << 128n) - 1n;
const F = { linked: 1, pending: 2, post: 4, void: 8 };
const A = { dmnec: 2, cmned: 4 };

/**
 * A small in-memory stand-in for a TigerBeetle cluster, following its documented rules and the
 * 0.18 status codes, so the TigerBeetle driver can be tested without a server. CI also runs the
 * same tests against a real cluster.
 */
export class FakeTigerBeetle implements TigerBeetleClientLike {
  accounts = new Map<bigint, TbAccount>();
  transfers = new Map<bigint, TbTransfer & { state?: 'pending' | 'posted' | 'voided' | 'expired' }>();
  constructor(private readonly nowMs: () => number = Date.now) {}

  async createAccounts(batch: TbAccount[]) {
    this.expire();
    const snapshot = this.clone();
    const results = batch.map(() => ({ status: CREATED, timestamp: 0n }));
    for (let i = 0; i < batch.length; i++) {
      const a = batch[i];
      const prior = this.accounts.get(a.id);
      let status = CREATED;
      if (prior) {
        status = prior.flags !== (a.flags & ~F.linked) ? 15 : prior.ledger !== a.ledger ? 19 : prior.code !== a.code ? 20 : 21;
      } else if (a.ledger === 0) status = 13;
      else if (a.code === 0) status = 14;
      else this.accounts.set(a.id, { ...a, flags: a.flags & ~F.linked, timestamp: this.ns() });
      results[i].status = status;
      if (status !== CREATED && status !== 21) return this.fail(snapshot, results, i, status);
    }
    return results;
  }

  async createTransfers(batch: TbTransfer[]) {
    this.expire();
    const snapshot = this.clone();
    const results = batch.map(() => ({ status: CREATED, timestamp: 0n }));
    for (let i = 0; i < batch.length; i++) {
      const status = this.apply(batch[i]);
      results[i].status = status;
      if (status !== CREATED) return this.fail(snapshot, results, i, status);
    }
    return results;
  }

  async lookupAccounts(ids: bigint[]) {
    this.expire();
    return ids.map((id) => this.accounts.get(id)).filter((a): a is TbAccount => Boolean(a)).map((a) => ({ ...a }));
  }

  async lookupTransfers(ids: bigint[]) {
    return ids.map((id) => this.transfers.get(id)).filter((t): t is TbTransfer => Boolean(t)).map((t) => ({ ...t }));
  }

  private apply(t: TbTransfer): number {
    const flags = t.flags & ~F.linked;
    const prior = this.transfers.get(t.id);
    if (prior) {
      if (prior.flags !== flags) return 36;
      if ((flags & (F.post | F.void)) === 0 && prior.amount !== t.amount) return 39;
      return 46;
    }
    if (flags & (F.post | F.void)) {
      const p = this.transfers.get(t.pending_id);
      if (!p) return 25;
      if (!(p.flags & F.pending)) return 26;
      if (p.state === 'posted') return 33;
      if (p.state === 'voided') return 34;
      if (p.state === 'expired') return 35;
      const amount = flags & F.post ? (t.amount === AMOUNT_MAX ? p.amount : t.amount) : p.amount;
      if (amount > p.amount) return 31;
      const d = this.accounts.get(p.debit_account_id)!;
      const c = this.accounts.get(p.credit_account_id)!;
      d.debits_pending -= p.amount;
      c.credits_pending -= p.amount;
      if (flags & F.post) {
        d.debits_posted += amount;
        c.credits_posted += amount;
      }
      p.state = flags & F.post ? 'posted' : 'voided';
      this.transfers.set(t.id, { ...t, flags, amount, debit_account_id: p.debit_account_id, credit_account_id: p.credit_account_id, ledger: p.ledger, code: p.code, timestamp: this.ns() });
      return CREATED;
    }
    if (t.debit_account_id === t.credit_account_id) return 12;
    const d = this.accounts.get(t.debit_account_id);
    const c = this.accounts.get(t.credit_account_id);
    if (!d) return 21;
    if (!c) return 22;
    if (d.ledger !== c.ledger) return 23;
    if (t.ledger !== d.ledger) return 24;
    if (d.flags & A.dmnec && d.debits_pending + d.debits_posted + t.amount > d.credits_posted) return 54;
    if (c.flags & A.cmned && c.credits_pending + c.credits_posted + t.amount > c.debits_posted) return 55;
    if (flags & F.pending) {
      d.debits_pending += t.amount;
      c.credits_pending += t.amount;
    } else {
      d.debits_posted += t.amount;
      c.credits_posted += t.amount;
    }
    this.transfers.set(t.id, { ...t, flags, timestamp: this.ns(), ...(flags & F.pending ? { state: 'pending' as const } : {}) });
    return CREATED;
  }

  private expire() {
    for (const p of this.transfers.values()) {
      if (p.state === 'pending' && p.timeout > 0 && Number(p.timestamp / 1_000_000n) + p.timeout * 1000 <= this.nowMs()) {
        const d = this.accounts.get(p.debit_account_id)!;
        const c = this.accounts.get(p.credit_account_id)!;
        d.debits_pending -= p.amount;
        c.credits_pending -= p.amount;
        p.state = 'expired';
      }
    }
  }

  private fail(snapshot: ReturnType<FakeTigerBeetle['clone']>, results: Array<{ status: number; timestamp: bigint }>, at: number, status: number) {
    this.accounts = snapshot.accounts;
    this.transfers = snapshot.transfers;
    return results.map((r, i) => ({ ...r, status: i === at ? status : 1 }));
  }

  private clone() {
    return {
      accounts: new Map([...this.accounts].map(([k, v]) => [k, { ...v }])),
      transfers: new Map([...this.transfers].map(([k, v]) => [k, { ...v }])),
    };
  }

  private ns() {
    return BigInt(this.nowMs()) * 1_000_000n;
  }
}
