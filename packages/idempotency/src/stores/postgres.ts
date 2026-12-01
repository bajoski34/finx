import { AcquireInput, AcquireResult, IdempotencyStore } from '../store';
import { IdempotencyRecord, IdempotencyResponse } from '../types';

/** The parts of a `pg` Pool this store uses, so `pg` stays your dependency, not ours. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/**
 * Postgres store, shared by every server. `acquire` is one conditional upsert, so the database
 * decides which racing request gets the key, without explicit transactions. Call `migrate()`
 * once, and `cleanup()` on a schedule.
 */
export class PostgresIdempotencyStore implements IdempotencyStore {
  readonly name = 'postgres';
  private readonly pool: PgQueryable;
  private readonly t: string;

  constructor(options: { pool: PgQueryable; table?: string }) {
    const table = options.table ?? 'finx_idempotency_keys';
    if (!/^[a-z_][a-z0-9_]{0,50}$/.test(table)) throw new Error('table may only contain lower-case letters, digits and underscores');
    this.pool = options.pool;
    this.t = table;
  }

  async migrate(): Promise<void> {
    await this.pool.query(`create table if not exists ${this.t} (
      key text primary key,
      body_hash text not null,
      record jsonb not null,
      locked boolean not null,
      lock_expires_at timestamptz,
      response jsonb,
      expires_at timestamptz not null
    )`);
    await this.pool.query(`create index if not exists ${this.t}_expires on ${this.t} (expires_at)`);
  }

  async acquire(input: AcquireInput, now: Date): Promise<AcquireResult> {
    for (let attempt = 0; attempt < 3; attempt++) {
      // Insert, or take over a row that has expired, or whose lock was abandoned by a request
      // with the same body. A live row fails the WHERE, so nothing is returned.
      const won = await this.pool.query(
        `insert into ${this.t} as t (key, body_hash, record, locked, lock_expires_at, response, expires_at)
         values ($1, $2, $3, true, $4, null, $5)
         on conflict (key) do update set
           body_hash = excluded.body_hash, record = excluded.record, locked = true,
           lock_expires_at = excluded.lock_expires_at, response = null, expires_at = excluded.expires_at
         where t.expires_at < $6 or (t.locked and t.lock_expires_at < $6 and t.body_hash = excluded.body_hash)
         returning key`,
        [input.key, input.bodyHash, JSON.stringify(input.record), input.lockExpiresAt, input.expiresAt, now],
      );
      if ((won.rowCount ?? 0) === 1) return { state: 'acquired' };

      const { rows } = await this.pool.query(`select body_hash, locked, response from ${this.t} where key = $1`, [input.key]);
      const row = rows[0];
      if (!row) continue; // released between the two statements: try again
      if (row.body_hash !== input.bodyHash) return { state: 'mismatch' };
      if (row.locked || !row.response) return { state: 'in_progress' };
      return { state: 'completed', response: row.response };
    }
    return { state: 'in_progress' };
  }

  async complete(key: string, bodyHash: string, response: IdempotencyResponse): Promise<void> {
    await this.pool.query(
      `update ${this.t} set locked = false, lock_expires_at = null, response = $3 where key = $1 and body_hash = $2 and locked`,
      [key, bodyHash, JSON.stringify(response)],
    );
  }

  async release(key: string, bodyHash: string): Promise<void> {
    await this.pool.query(`delete from ${this.t} where key = $1 and body_hash = $2 and locked`, [key, bodyHash]);
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    const { rows } = await this.pool.query(`select * from ${this.t} where key = $1`, [key]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      ...r.record,
      locked: r.locked,
      lockExpiry: r.lock_expires_at ? new Date(r.lock_expires_at).toISOString() : undefined,
      response: r.response ?? undefined,
    };
  }

  async cleanup(now: Date): Promise<number> {
    const r = await this.pool.query(`delete from ${this.t} where expires_at < $1`, [now]);
    return r.rowCount ?? 0;
  }
}
