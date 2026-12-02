import { PayoutRequest } from '@finxjs/core-domain';

export type PayoutState = 'reserving' | 'declined' | 'submitted' | 'unknown' | 'completed' | 'failed' | 'not_sent' | 'reversed' | 'conflict';

/** What the gateway keeps per payout: who owns it, what was asked, and where it is now. */
export interface PayoutRecord {
  /** `<orgId>_<reference>`: the reference providers, the router and the ledger see. */
  id: string;
  orgId: string;
  reference: string;
  accountId: string;
  amount: string;
  currency: string;
  fee: string;
  quoteId?: string;
  /** Fingerprint of what the client asked for, so a reference can't be reused for another payout. */
  requestHash: string;
  /** The request sent to providers. Kept so a failed payout can be rerouted. */
  request: PayoutRequest;
  state: PayoutState;
  provider?: string;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PayoutRecordStore {
  /** Returns false if the id exists. */
  create(record: PayoutRecord): Promise<boolean>;
  get(id: string): Promise<PayoutRecord | undefined>;
  update(id: string, patch: Partial<Pick<PayoutRecord, 'state' | 'provider' | 'reason'>>, now: Date): Promise<PayoutRecord | undefined>;
}

export class MemoryPayoutRecordStore implements PayoutRecordStore {
  private readonly records = new Map<string, PayoutRecord>();
  async create(r: PayoutRecord) {
    if (this.records.has(r.id)) return false;
    this.records.set(r.id, structuredClone(r));
    return true;
  }
  async get(id: string) {
    const r = this.records.get(id);
    return r ? structuredClone(r) : undefined;
  }
  async update(id: string, patch: Partial<Pick<PayoutRecord, 'state' | 'provider' | 'reason'>>, now: Date) {
    const r = this.records.get(id);
    if (!r) return undefined;
    Object.assign(r, patch, { updatedAt: now.toISOString() });
    return structuredClone(r);
  }
}

export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export class PostgresPayoutRecordStore implements PayoutRecordStore {
  constructor(
    private readonly pool: PgQueryable,
    private readonly table = 'finx_gateway_payouts',
  ) {
    if (!/^[a-z_][a-z0-9_]{0,50}$/.test(table)) throw new Error('invalid table name');
  }

  async migrate(): Promise<void> {
    await this.pool.query(`create table if not exists ${this.table} (id text primary key, org_id text not null, doc jsonb not null, updated_at timestamptz not null)`);
    await this.pool.query(`create index if not exists ${this.table}_org on ${this.table} (org_id, updated_at desc)`);
  }

  async create(r: PayoutRecord) {
    const res = await this.pool.query(`insert into ${this.table} (id, org_id, doc, updated_at) values ($1, $2, $3, $4) on conflict (id) do nothing`, [r.id, r.orgId, JSON.stringify(r), r.updatedAt]);
    return (res.rowCount ?? 0) === 1;
  }

  async get(id: string) {
    const { rows } = await this.pool.query(`select doc from ${this.table} where id = $1`, [id]);
    return rows[0]?.doc as PayoutRecord | undefined;
  }

  async update(id: string, patch: Partial<Pick<PayoutRecord, 'state' | 'provider' | 'reason'>>, now: Date) {
    const { rows } = await this.pool.query(`update ${this.table} set doc = doc || $2::jsonb, updated_at = $3 where id = $1 returning doc`, [id, JSON.stringify({ ...patch, updatedAt: now.toISOString() }), now]);
    return rows[0]?.doc as PayoutRecord | undefined;
  }
}
