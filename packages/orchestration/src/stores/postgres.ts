import { AcquireRouteResult, Attempt, AttemptOutcome, RouteRecord, RouteStore } from '../types';

/** The parts of a `pg` Pool this store uses. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/**
 * Postgres route store, shared by every server. Each method is one statement, so concurrent
 * payouts and webhooks never lose an update. Call `migrate()` once.
 */
export class PostgresRouteStore implements RouteStore {
  readonly name = 'postgres';
  private readonly pool: PgQueryable;
  private readonly t: string;

  constructor(options: { pool: PgQueryable; table?: string }) {
    const table = options.table ?? 'finx_payout_routes';
    if (!/^[a-z_][a-z0-9_]{0,50}$/.test(table)) throw new Error('table may only contain lower-case letters, digits and underscores');
    this.pool = options.pool;
    this.t = table;
  }

  async migrate(): Promise<void> {
    await this.pool.query(`create table if not exists ${this.t} (
      reference text primary key,
      request_hash text not null,
      attempts jsonb not null default '[]'::jsonb,
      lock_until timestamptz,
      updated_at timestamptz not null default now()
    )`);
    await this.pool.query(`create index if not exists ${this.t}_attempts on ${this.t} using gin (attempts jsonb_path_ops)`);
  }

  async acquire(reference: string, requestHash: string, leaseMs: number, now: Date): Promise<AcquireRouteResult> {
    // Insert, or take the lock if it is free and the request matches. A held lock or a different
    // request fails the WHERE, and then we read the row to say which.
    const won = await this.pool.query(
      `insert into ${this.t} as t (reference, request_hash, lock_until) values ($1, $2, $3)
       on conflict (reference) do update set lock_until = excluded.lock_until, updated_at = now()
       where t.request_hash = excluded.request_hash and (t.lock_until is null or t.lock_until <= $4)
       returning reference, request_hash, attempts`,
      [reference, requestHash, new Date(now.getTime() + leaseMs), now],
    );
    if (won.rows[0]) return { state: 'acquired', record: toRecord(won.rows[0]) };
    const { rows } = await this.pool.query(`select request_hash from ${this.t} where reference = $1`, [reference]);
    return rows[0] && rows[0].request_hash !== requestHash ? { state: 'mismatch' } : { state: 'busy' };
  }

  async appendAttempt(reference: string, attempt: Attempt): Promise<void> {
    await this.pool.query(`update ${this.t} set attempts = attempts || $2::jsonb, updated_at = now() where reference = $1`, [reference, JSON.stringify([attempt])]);
  }

  async release(reference: string): Promise<void> {
    await this.pool.query(`update ${this.t} set lock_until = null, updated_at = now() where reference = $1`, [reference]);
  }

  async setOutcome(reference: string, provider: string, outcome: AttemptOutcome, _at: Date): Promise<RouteRecord | undefined> {
    // Same rules as nextOutcome(): reversed, rejected and conflict are final; a completion after a failure is a
    // conflict; a reversal, or a failure after completion, is a reversal.
    const { rows } = await this.pool.query(
      `update ${this.t} set updated_at = now(), attempts = (
         select jsonb_agg(
           case when a->>'provider' = $2 then a || jsonb_build_object('outcome',
             case
               when a->>'outcome' in ('reversed', 'rejected', 'conflict') then a->>'outcome'
               when a->>'outcome' = 'failed' and $3 = 'completed' then 'conflict'
               when $3 = 'reversed' then 'reversed'
               when a->>'outcome' = 'completed' and $3 = 'failed' then 'reversed'
               else $3
             end)
           else a end order by ord)
         from jsonb_array_elements(attempts) with ordinality as x(a, ord))
       where reference = $1 and attempts @> jsonb_build_array(jsonb_build_object('provider', $2::text))
       returning reference, request_hash, attempts`,
      [reference, provider, outcome],
    );
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async listOpen(before: Date, limit: number): Promise<RouteRecord[]> {
    const { rows } = await this.pool.query(
      `select reference, request_hash, attempts, open_at from (
         select t.reference, t.request_hash, t.attempts,
           (select min((a->>'at')::timestamptz) from jsonb_array_elements(t.attempts) a
             where a->>'outcome' in ('submitted', 'unknown')) as open_at
         from ${this.t} t
         where t.attempts @> '[{"outcome":"submitted"}]'::jsonb or t.attempts @> '[{"outcome":"unknown"}]'::jsonb
       ) x
       where open_at <= $1
       order by open_at, reference
       limit $2`,
      [before, limit],
    );
    return rows.map(toRecord);
  }

  async listCompleted(sentAfter: Date, limit: number, afterReference?: string): Promise<RouteRecord[]> {
    const { rows } = await this.pool.query(
      `select reference, request_hash, attempts from ${this.t} t
       where t.attempts @> '[{"outcome":"completed"}]'::jsonb
         and exists (select 1 from jsonb_array_elements(t.attempts) a
                     where a->>'outcome' = 'completed' and (a->>'at')::timestamptz >= $1)
         and ($2::text is null or t.reference > $2)
       order by t.reference collate "C"
       limit $3`,
      [sentAfter, afterReference ?? null, limit],
    );
    return rows.map(toRecord);
  }

  async get(reference: string): Promise<RouteRecord | undefined> {
    const { rows } = await this.pool.query(`select reference, request_hash, attempts from ${this.t} where reference = $1`, [reference]);
    return rows[0] ? toRecord(rows[0]) : undefined;
  }
}

function toRecord(r: any): RouteRecord {
  return { reference: r.reference, requestHash: r.request_hash, attempts: r.attempts ?? [] };
}
