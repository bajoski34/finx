import { LedgerError } from '../errors';
import { Account, AccountInput, Balance, LedgerStore, PendingStatus, Transfer, TransferInput, TransferKind } from '../types';
import { NORMAL_BALANCE, balanceFrom, kindOf, sameAccount, sameTransfer, toBig, validateAccount, validateTransfer } from '../util';

/** The parts of a `pg` Pool this store uses, so `pg` stays your dependency, not ours. */
export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
}
export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
  release(err?: unknown): void;
}

export interface PostgresLedgerStoreOptions {
  pool: PgPoolLike;
  /** Table name prefix. Letters, digits and underscores only. Default "finx_ledger_". */
  tablePrefix?: string;
  /** Retries after a deadlock, serialization failure or concurrent insert. Default 3. */
  maxRetries?: number;
}

const RETRYABLE = new Set(['40P01', '40001', '23505']);

interface AccountRow {
  id: string;
  currency: string;
  type: Account['type'];
  no_overdraft: boolean;
  normal_balance: 'debit' | 'credit';
  metadata: Record<string, unknown> | null;
  debits_posted: string;
  credits_posted: string;
  debits_pending: string;
  credits_pending: string;
}

interface TransferRow {
  id: string;
  kind: TransferKind;
  debit_account_id: string;
  credit_account_id: string;
  amount: string;
  currency: string;
  pending_id: string | null;
  timeout_seconds: number | null;
  expires_at: Date | null;
  code: number;
  metadata: Record<string, unknown> | null;
  pending_status: PendingStatus | null;
}

/**
 * Postgres ledger store. Balances live on the account rows and are changed only inside a
 * transaction that locks every account it touches, in id order, so concurrent batches cannot
 * overspend and cannot deadlock each other. Call `migrate()` once to create the tables.
 */
export class PostgresLedgerStore implements LedgerStore {
  readonly name = 'postgres';
  private readonly pool: PgPoolLike;
  private readonly accounts: string;
  private readonly transfers: string;
  private readonly maxRetries: number;

  constructor(options: PostgresLedgerStoreOptions) {
    const prefix = options.tablePrefix ?? 'finx_ledger_';
    if (!/^[a-z_][a-z0-9_]{0,40}$/.test(prefix)) throw new LedgerError('invalid_input', 'tablePrefix may only contain lower-case letters, digits and underscores');
    this.pool = options.pool;
    this.accounts = `${prefix}accounts`;
    this.transfers = `${prefix}transfers`;
    this.maxRetries = options.maxRetries ?? 3;
  }

  /** Create the tables and indexes if they do not exist. Safe to run on every start. */
  async migrate(): Promise<void> {
    const A = this.accounts;
    const T = this.transfers;
    await this.tx(async (c) => {
      await c.query(`create table if not exists ${A} (
        id text primary key,
        currency text not null,
        type text not null,
        no_overdraft boolean not null,
        normal_balance text not null,
        metadata jsonb,
        debits_posted numeric(39,0) not null default 0 check (debits_posted >= 0),
        credits_posted numeric(39,0) not null default 0 check (credits_posted >= 0),
        debits_pending numeric(39,0) not null default 0 check (debits_pending >= 0),
        credits_pending numeric(39,0) not null default 0 check (credits_pending >= 0),
        created_at timestamptz not null default now()
      )`);
      await c.query(`create table if not exists ${T} (
        id text primary key,
        kind text not null check (kind in ('single','pending','post','void')),
        debit_account_id text not null references ${A}(id),
        credit_account_id text not null references ${A}(id),
        amount numeric(39,0) not null check (amount >= 0),
        currency text not null,
        pending_id text references ${T}(id),
        timeout_seconds integer,
        expires_at timestamptz,
        code integer not null,
        metadata jsonb,
        pending_status text,
        created_at timestamptz not null default now()
      )`);
      // A pending transfer can be settled once: one post or one void, enforced by the database too.
      await c.query(`create unique index if not exists ${T}_one_settlement on ${T}(pending_id) where kind in ('post','void')`);
      await c.query(`create index if not exists ${T}_due on ${T}(expires_at) where pending_status = 'pending'`);
      await c.query(`create index if not exists ${T}_debit on ${T}(debit_account_id)`);
      await c.query(`create index if not exists ${T}_credit on ${T}(credit_account_id)`);
    });
  }

  async createAccounts(inputs: AccountInput[]): Promise<void> {
    inputs.forEach(validateAccount);
    await this.retrying(() =>
      this.tx(async (c) => {
        const ids = inputs.map((a) => a.id);
        const { rows } = await c.query(`select * from ${this.accounts} where id = any($1) for update`, [ids]);
        const existing = new Map<string, AccountRow>(rows.map((r: AccountRow) => [r.id, r]));
        const seen = new Map<string, AccountInput>();
        for (const a of inputs) {
          const prior = existing.get(a.id);
          const other = prior ? { id: prior.id, currency: prior.currency, type: prior.type, noOverdraft: prior.no_overdraft } : seen.get(a.id);
          if (other) {
            if (!sameAccount(other, a)) throw new LedgerError('exists_with_different_fields', `account ${a.id} already exists with different fields`, a.id);
            continue;
          }
          seen.set(a.id, a);
          await c.query(
            `insert into ${this.accounts} (id, currency, type, no_overdraft, normal_balance, metadata) values ($1,$2,$3,$4,$5,$6)`,
            [a.id, a.currency, a.type, Boolean(a.noOverdraft), NORMAL_BALANCE[a.type], a.metadata ? JSON.stringify(a.metadata) : null],
          );
        }
      }),
    );
  }

  async createTransfers(inputs: TransferInput[]): Promise<void> {
    inputs.forEach(validateTransfer);
    await this.releaseExpired();
    await this.retrying(() => this.tx((c) => this.applyBatch(c, inputs)));
  }

  async getAccount(id: string): Promise<Account | undefined> {
    const c = await this.pool.connect();
    try {
      const { rows } = await c.query(`select * from ${this.accounts} where id = $1`, [id]);
      return rows[0] ? toAccount(rows[0]) : undefined;
    } finally {
      c.release();
    }
  }

  async getBalance(accountId: string): Promise<Balance> {
    await this.releaseExpired();
    const c = await this.pool.connect();
    try {
      const { rows } = await c.query(`select * from ${this.accounts} where id = $1`, [accountId]);
      if (!rows[0]) throw new LedgerError('account_not_found', `account ${accountId} not found`, accountId);
      const r: AccountRow = rows[0];
      return balanceFrom(r.id, r.currency, r.normal_balance, totals(r));
    } finally {
      c.release();
    }
  }

  async getTransfer(id: string): Promise<Transfer | undefined> {
    await this.releaseExpired();
    const c = await this.pool.connect();
    try {
      const { rows } = await c.query(`select * from ${this.transfers} where id = $1`, [id]);
      return rows[0] ? toTransfer(rows[0]) : undefined;
    } finally {
      c.release();
    }
  }

  /** Release every reservation whose timeout has passed, in one statement. */
  async releaseExpired(): Promise<void> {
    await this.retrying(async () => {
      const c = await this.pool.connect();
      try {
        await c.query(
          `with due as (
             update ${this.transfers} set pending_status = 'expired'
             where kind = 'pending' and pending_status = 'pending' and expires_at is not null and expires_at <= now()
             returning debit_account_id, credit_account_id, amount
           ), d as (select debit_account_id as id, sum(amount) as s from due group by 1),
              k as (select credit_account_id as id, sum(amount) as s from due group by 1)
           update ${this.accounts} a set
             debits_pending = a.debits_pending - coalesce((select s from d where d.id = a.id), 0),
             credits_pending = a.credits_pending - coalesce((select s from k where k.id = a.id), 0)
           where a.id in (select id from d union select id from k)`,
        );
        c.release();
      } catch (e) {
        c.release(e);
        throw e;
      }
    });
  }

  private async applyBatch(c: PgClientLike, inputs: TransferInput[]): Promise<void> {
    const T = this.transfers;
    // 1. Transfers this batch refers to: its own ids (for idempotency) and the pending ones it settles.
    const refIds = [...new Set(inputs.flatMap((t) => [t.id, ...(t.pendingId ? [t.pendingId] : [])]))];
    const { rows: trows } = await c.query(`select * from ${T} where id = any($1) for update`, [refIds]);
    const transfers = new Map<string, TransferRow & { dirty?: boolean; isNew?: boolean }>(trows.map((r: TransferRow) => [r.id, r]));

    // 2. Lock every account touched, in id order, so concurrent batches queue instead of deadlocking.
    const accountIds = new Set<string>();
    for (const t of inputs) {
      if (t.debitAccountId) accountIds.add(t.debitAccountId);
      if (t.creditAccountId) accountIds.add(t.creditAccountId);
    }
    for (const r of trows as TransferRow[]) {
      accountIds.add(r.debit_account_id);
      accountIds.add(r.credit_account_id);
    }
    const { rows: arows } = await c.query(`select * from ${this.accounts} where id = any($1) order by id for update`, [[...accountIds].sort()]);
    const accounts = new Map<string, { row: AccountRow; t: ReturnType<typeof totals>; dirty?: boolean }>(
      arows.map((r: AccountRow) => [r.id, { row: r, t: totals(r) }]),
    );
    const nowMs = Date.now();

    // 3. Apply the batch in memory, with the same rules as the other stores.
    for (const input of inputs) {
      const kind = kindOf(input);
      const code = input.code ?? 1;
      const existing = transfers.get(input.id);

      if (kind === 'single' || kind === 'pending') {
        const amount = toBig(input.amount!, input.id);
        if (existing) {
          if (!sameTransfer(fromRow(existing), { kind, debitAccountId: input.debitAccountId, creditAccountId: input.creditAccountId, amount, code, timeoutSeconds: input.timeoutSeconds })) {
            throw new LedgerError('exists_with_different_fields', `transfer ${input.id} already exists with different fields`, input.id);
          }
          continue;
        }
        const debit = accounts.get(input.debitAccountId!);
        const credit = accounts.get(input.creditAccountId!);
        if (!debit) throw new LedgerError('account_not_found', `debit account ${input.debitAccountId} not found`, input.id);
        if (!credit) throw new LedgerError('account_not_found', `credit account ${input.creditAccountId} not found`, input.id);
        if (debit.row.currency !== credit.row.currency) {
          throw new LedgerError('currency_mismatch', `accounts ${debit.row.id} and ${credit.row.id} hold different currencies`, input.id);
        }
        if (debit.row.no_overdraft && debit.row.normal_balance === 'credit' && debit.t.debitsPending + debit.t.debitsPosted + amount > debit.t.creditsPosted) {
          throw new LedgerError('insufficient_funds', `account ${debit.row.id} has insufficient funds`, input.id);
        }
        if (credit.row.no_overdraft && credit.row.normal_balance === 'debit' && credit.t.creditsPending + credit.t.creditsPosted + amount > credit.t.debitsPosted) {
          throw new LedgerError('insufficient_funds', `account ${credit.row.id} has insufficient funds`, input.id);
        }
        if (kind === 'single') {
          debit.t.debitsPosted += amount;
          credit.t.creditsPosted += amount;
        } else {
          debit.t.debitsPending += amount;
          credit.t.creditsPending += amount;
        }
        debit.dirty = credit.dirty = true;
        transfers.set(input.id, {
          id: input.id,
          kind,
          debit_account_id: debit.row.id,
          credit_account_id: credit.row.id,
          amount: amount.toString(),
          currency: debit.row.currency,
          pending_id: null,
          timeout_seconds: kind === 'pending' && input.timeoutSeconds ? input.timeoutSeconds : null,
          expires_at: kind === 'pending' && input.timeoutSeconds ? new Date(nowMs + input.timeoutSeconds * 1000) : null,
          code,
          metadata: input.metadata ?? null,
          pending_status: kind === 'pending' ? 'pending' : null,
          isNew: true,
        });
        continue;
      }

      const requested = input.amount === undefined ? undefined : toBig(input.amount, input.id);
      if (existing) {
        if (!sameTransfer(fromRow(existing), { kind, pendingId: input.pendingId, amount: requested, code })) {
          throw new LedgerError('exists_with_different_fields', `transfer ${input.id} already exists with different fields`, input.id);
        }
        continue;
      }
      const pending = transfers.get(input.pendingId!);
      if (!pending || pending.kind !== 'pending') throw new LedgerError('pending_not_found', `pending transfer ${input.pendingId} not found`, input.id);
      // The sweep may not have caught a reservation that expired a moment ago.
      if (pending.pending_status === 'pending' && pending.expires_at && new Date(pending.expires_at).getTime() <= nowMs) {
        const d = accounts.get(pending.debit_account_id)!;
        const k = accounts.get(pending.credit_account_id)!;
        d.t.debitsPending -= BigInt(pending.amount);
        k.t.creditsPending -= BigInt(pending.amount);
        d.dirty = k.dirty = true;
        pending.pending_status = 'expired';
        pending.dirty = true;
      }
      if (pending.pending_status === 'posted') throw new LedgerError('pending_already_posted', `pending transfer ${pending.id} was already posted`, input.id);
      if (pending.pending_status === 'voided') throw new LedgerError('pending_already_voided', `pending transfer ${pending.id} was already voided`, input.id);
      if (pending.pending_status === 'expired') throw new LedgerError('pending_expired', `pending transfer ${pending.id} expired`, input.id);

      const reserved = BigInt(pending.amount);
      const debit = accounts.get(pending.debit_account_id)!;
      const credit = accounts.get(pending.credit_account_id)!;
      debit.t.debitsPending -= reserved;
      credit.t.creditsPending -= reserved;
      let amount = reserved;
      if (kind === 'post') {
        amount = requested ?? reserved;
        if (amount > reserved) throw new LedgerError('post_exceeds_pending', `cannot post ${amount}, only ${reserved} is reserved`, input.id);
        debit.t.debitsPosted += amount;
        credit.t.creditsPosted += amount;
        pending.pending_status = 'posted';
      } else {
        pending.pending_status = 'voided';
      }
      debit.dirty = credit.dirty = true;
      pending.dirty = true;
      transfers.set(input.id, {
        id: input.id,
        kind,
        debit_account_id: pending.debit_account_id,
        credit_account_id: pending.credit_account_id,
        amount: amount.toString(),
        currency: pending.currency,
        pending_id: pending.id,
        timeout_seconds: null,
        expires_at: null,
        code,
        metadata: input.metadata ?? null,
        pending_status: null,
        isNew: true,
      });
    }

    // 4. Write everything back. The transaction makes it all-or-nothing.
    for (const { row, t, dirty } of accounts.values()) {
      if (!dirty) continue;
      await c.query(
        `update ${this.accounts} set debits_posted = $2, credits_posted = $3, debits_pending = $4, credits_pending = $5 where id = $1`,
        [row.id, t.debitsPosted.toString(), t.creditsPosted.toString(), t.debitsPending.toString(), t.creditsPending.toString()],
      );
    }
    // Insert in batch order so a post or void lands after the pending transfer it refers to.
    for (const input of inputs) {
      const r = transfers.get(input.id)!;
      if (!r.isNew) continue;
      r.isNew = false;
      await c.query(
        `insert into ${T} (id, kind, debit_account_id, credit_account_id, amount, currency, pending_id, timeout_seconds, expires_at, code, metadata, pending_status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [r.id, r.kind, r.debit_account_id, r.credit_account_id, r.amount, r.currency, r.pending_id, r.timeout_seconds, r.expires_at, r.code, r.metadata ? JSON.stringify(r.metadata) : null, r.pending_status],
      );
    }
    for (const r of transfers.values()) {
      if (r.dirty) await c.query(`update ${T} set pending_status = $2 where id = $1`, [r.id, r.pending_status]);
    }
  }

  private async tx<T>(fn: (c: PgClientLike) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const out = await fn(c);
      await c.query('commit');
      c.release();
      return out;
    } catch (e) {
      try {
        await c.query('rollback');
        c.release();
      } catch (rollbackError) {
        c.release(rollbackError);
      }
      throw e;
    }
  }

  private async retrying<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e: any) {
        if (e instanceof LedgerError) throw e;
        if (RETRYABLE.has(e?.code) && attempt < this.maxRetries) {
          await new Promise((r) => setTimeout(r, 10 * 2 ** attempt + Math.random() * 10));
          continue;
        }
        throw new LedgerError('store_error', `postgres ledger store: ${e?.message ?? e}`);
      }
    }
  }
}

function totals(r: AccountRow) {
  return {
    debitsPosted: BigInt(r.debits_posted),
    creditsPosted: BigInt(r.credits_posted),
    debitsPending: BigInt(r.debits_pending),
    creditsPending: BigInt(r.credits_pending),
  };
}

function toAccount(r: AccountRow): Account {
  return {
    id: r.id,
    currency: r.currency,
    type: r.type,
    noOverdraft: r.no_overdraft,
    normalBalance: r.normal_balance,
    ...(r.metadata ? { metadata: r.metadata } : {}),
  };
}

function fromRow(r: TransferRow) {
  return {
    kind: r.kind,
    debitAccountId: r.debit_account_id,
    creditAccountId: r.credit_account_id,
    amount: BigInt(r.amount),
    pendingId: r.pending_id ?? undefined,
    code: r.code,
    timeoutSeconds: r.timeout_seconds ?? undefined,
  };
}

function toTransfer(r: TransferRow): Transfer {
  return {
    id: r.id,
    kind: r.kind,
    debitAccountId: r.debit_account_id,
    creditAccountId: r.credit_account_id,
    amount: BigInt(r.amount),
    currency: r.currency,
    code: r.code,
    ...(r.pending_id ? { pendingId: r.pending_id } : {}),
    ...(r.timeout_seconds ? { timeoutSeconds: r.timeout_seconds } : {}),
    ...(r.metadata ? { metadata: r.metadata } : {}),
    ...(r.pending_status ? { pendingStatus: r.pending_status } : {}),
  };
}
