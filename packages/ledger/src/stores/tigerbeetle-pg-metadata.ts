import { Account, PendingStatus, Transfer } from '../types';
import { LedgerMetadataStore } from './tigerbeetle';

/** The parts of a `pg` Pool this store uses. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

const encode = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? { $big: x.toString() } : x));
const decode = <T>(v: unknown): T =>
  JSON.parse(typeof v === 'string' ? v : JSON.stringify(v), (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === 1 && typeof x.$big === 'string' ? BigInt(x.$big) : x,
  );

/**
 * Keeps the TigerBeetle driver's string ids, currencies and metadata in Postgres, so every server
 * resolves the same names. TigerBeetle stays the source of truth for balances. Call `migrate()` once.
 */
export class PostgresMetadataStore implements LedgerMetadataStore {
  private readonly pool: PgQueryable;
  private readonly p: string;

  constructor(options: { pool: PgQueryable; tablePrefix?: string }) {
    const prefix = options.tablePrefix ?? 'finx_tb_';
    if (!/^[a-z_][a-z0-9_]{0,40}$/.test(prefix)) throw new Error('tablePrefix may only contain lower-case letters, digits and underscores');
    this.pool = options.pool;
    this.p = prefix;
  }

  async migrate(): Promise<void> {
    await this.pool.query(`create table if not exists ${this.p}accounts (id text primary key, doc jsonb not null)`);
    await this.pool.query(`create table if not exists ${this.p}transfers (id text primary key, doc jsonb not null)`);
  }

  async putAccount(account: Account): Promise<void> {
    await this.pool.query(`insert into ${this.p}accounts (id, doc) values ($1, $2) on conflict (id) do update set doc = excluded.doc`, [account.id, encode(account)]);
  }

  async getAccount(id: string): Promise<Account | undefined> {
    const { rows } = await this.pool.query(`select doc from ${this.p}accounts where id = $1`, [id]);
    return rows[0] ? decode<Account>(rows[0].doc) : undefined;
  }

  async putTransfers(transfers: Transfer[]): Promise<void> {
    if (transfers.length === 0) return;
    // One statement for the batch. Later fields win, as with the memory store.
    await this.pool.query(
      `insert into ${this.p}transfers as t (id, doc)
       select x.id, x.doc from jsonb_to_recordset($1::jsonb) as x(id text, doc jsonb)
       on conflict (id) do update set doc = t.doc || excluded.doc`,
      [JSON.stringify(transfers.map((t) => ({ id: t.id, doc: JSON.parse(encode(t)) })))],
    );
  }

  async getTransfer(id: string): Promise<Transfer | undefined> {
    const { rows } = await this.pool.query(`select doc from ${this.p}transfers where id = $1`, [id]);
    return rows[0] ? decode<Transfer>(rows[0].doc) : undefined;
  }

  async setPendingStatus(id: string, status: PendingStatus): Promise<void> {
    await this.pool.query(`update ${this.p}transfers set doc = doc || jsonb_build_object('pendingStatus', $2::text) where id = $1`, [id, status]);
  }
}
