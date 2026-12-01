import { InboxEvent, InboxStatus, InboxStore, NewInboxEvent } from '../types';

/** The parts of a `pg` Pool this store uses, so `pg` stays your dependency, not ours. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface PostgresInboxStoreOptions {
  pool: PgQueryable;
  /** Table name. Letters, digits and underscores only. Default "finx_webhook_inbox". */
  table?: string;
}

/**
 * Postgres inbox. The primary key makes each delivery unique, and claim uses
 * FOR UPDATE SKIP LOCKED, so many workers can drain the inbox in parallel without ever taking
 * the same event. Call `migrate()` once to create the table.
 */
export class PostgresInboxStore implements InboxStore {
  readonly name = 'postgres';
  private readonly pool: PgQueryable;
  private readonly t: string;

  constructor(options: PostgresInboxStoreOptions) {
    const table = options.table ?? 'finx_webhook_inbox';
    if (!/^[a-z_][a-z0-9_]{0,50}$/.test(table)) throw new Error('table may only contain lower-case letters, digits and underscores');
    this.pool = options.pool;
    this.t = table;
  }

  async migrate(): Promise<void> {
    await this.pool.query(`create table if not exists ${this.t} (
      id text primary key,
      provider text not null,
      type text not null,
      provider_event_id text,
      data jsonb,
      payload jsonb,
      status text not null check (status in ('pending','processing','done','dead')),
      attempts integer not null default 0,
      received_at timestamptz not null,
      next_attempt_at timestamptz not null,
      lease_until timestamptz,
      last_error text,
      processed_at timestamptz
    )`);
    await this.pool.query(`create index if not exists ${this.t}_due on ${this.t} (next_attempt_at) where status = 'pending'`);
    await this.pool.query(`create index if not exists ${this.t}_lease on ${this.t} (lease_until) where status = 'processing'`);
  }

  async insert(e: NewInboxEvent, now: Date): Promise<boolean> {
    const r = await this.pool.query(
      `insert into ${this.t} (id, provider, type, provider_event_id, data, payload, status, received_at, next_attempt_at)
       values ($1,$2,$3,$4,$5,$6,'pending',$7,$7) on conflict (id) do nothing`,
      [e.id, e.provider, e.type, e.providerEventId ?? null, json(e.data), json(e.payload), now],
    );
    return (r.rowCount ?? 0) === 1;
  }

  async claim(limit: number, leaseMs: number, now: Date): Promise<InboxEvent[]> {
    const { rows } = await this.pool.query(
      `update ${this.t} set status = 'processing', attempts = attempts + 1, lease_until = $3
       where id in (
         select id from ${this.t}
         where (status = 'pending' and next_attempt_at <= $2) or (status = 'processing' and lease_until <= $2)
         order by received_at, id
         limit $1
         for update skip locked
       )
       returning *`,
      [limit, now, new Date(now.getTime() + leaseMs)],
    );
    return rows.map(toEvent).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  }

  async complete(id: string, now: Date): Promise<void> {
    await this.pool.query(`update ${this.t} set status = 'done', processed_at = $2, lease_until = null, last_error = null where id = $1`, [id, now]);
  }

  async fail(id: string, error: string, retryAt: Date | null): Promise<void> {
    await this.pool.query(
      `update ${this.t} set status = $2, next_attempt_at = coalesce($3, next_attempt_at), lease_until = null, last_error = $4 where id = $1`,
      [id, retryAt ? 'pending' : 'dead', retryAt, error.slice(0, 2000)],
    );
  }

  async get(id: string): Promise<InboxEvent | undefined> {
    const { rows } = await this.pool.query(`select * from ${this.t} where id = $1`, [id]);
    return rows[0] ? toEvent(rows[0]) : undefined;
  }

  async list(filter: { status?: InboxStatus; limit?: number }): Promise<InboxEvent[]> {
    const { rows } = await this.pool.query(
      `select * from ${this.t} where ($1::text is null or status = $1) order by received_at limit $2`,
      [filter.status ?? null, filter.limit ?? 100],
    );
    return rows.map(toEvent);
  }

  async requeue(id: string, now: Date): Promise<boolean> {
    const r = await this.pool.query(
      `update ${this.t} set status = 'pending', attempts = 0, next_attempt_at = $2, last_error = null where id = $1 and status in ('done','dead')`,
      [id, now],
    );
    return (r.rowCount ?? 0) === 1;
  }
}

function json(v: unknown): string | null {
  return v === undefined ? null : JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
}

function iso(v: Date | string | null): string | undefined {
  return v === null || v === undefined ? undefined : new Date(v).toISOString();
}

function toEvent(r: any): InboxEvent {
  return {
    id: r.id,
    provider: r.provider,
    type: r.type,
    ...(r.provider_event_id ? { providerEventId: r.provider_event_id } : {}),
    data: r.data,
    payload: r.payload,
    status: r.status,
    attempts: r.attempts,
    receivedAt: iso(r.received_at)!,
    nextAttemptAt: iso(r.next_attempt_at)!,
    ...(r.lease_until ? { leaseUntil: iso(r.lease_until) } : {}),
    ...(r.last_error ? { lastError: r.last_error } : {}),
    ...(r.processed_at ? { processedAt: iso(r.processed_at) } : {}),
  };
}
