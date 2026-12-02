import * as crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt) as (password: crypto.BinaryLike, salt: crypto.BinaryLike, keylen: number, options: crypto.ScryptOptions) => Promise<Buffer>;

export const SCOPES = ['payouts:read', 'payouts:write', 'accounts:read', 'accounts:write', 'accounts:fund', 'quotes:write'] as const;
export type Scope = (typeof SCOPES)[number] | '*';

export interface Principal {
  keyId: string;
  orgId: string;
  scopes: Scope[];
}

/** What you store for a key. Never the key itself. */
export interface ApiKeyRecord {
  id: string;
  orgId: string;
  scopes: Scope[];
  /** scrypt$N$r$p$salt$hash, base64url. */
  hash: string;
}

const ID = /^[a-z0-9]{8,32}$/;
export const ORG_ID = /^[a-z0-9]{1,32}$/;
const PARAMS = { N: 16384, r: 8, p: 1 };

/** Make a new key. Show `token` to its owner once; store only `record`. */
export async function createApiKey(orgId: string, scopes: Scope[]): Promise<{ token: string; record: ApiKeyRecord }> {
  if (!ORG_ID.test(orgId)) throw new Error('orgId must be 1 to 32 lower-case letters or digits');
  for (const s of scopes) if (s !== '*' && !(SCOPES as readonly string[]).includes(s)) throw new Error(`unknown scope ${s}`);
  const id = crypto.randomBytes(8).toString('hex');
  const secret = crypto.randomBytes(32).toString('base64url');
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(secret, salt, 32, PARAMS);
  return {
    token: `fx_${id}_${secret}`,
    record: { id, orgId, scopes, hash: `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64url')}$${derived.toString('base64url')}` },
  };
}

/**
 * Checks bearer tokens against stored key records. Successful checks are cached for a few minutes
 * so scrypt runs about once per key, not once per request.
 */
export class ApiKeyAuthenticator {
  private readonly keys = new Map<string, ApiKeyRecord>();
  private readonly cache = new Map<string, { principal: Principal; until: number }>();

  constructor(
    records: ApiKeyRecord[],
    private readonly options: { cacheMs?: number; now?: () => number } = {},
  ) {
    for (const r of records) {
      if (!ID.test(r.id) || !ORG_ID.test(r.orgId) || !r.hash?.startsWith('scrypt$')) throw new Error(`invalid API key record ${r.id}`);
      this.keys.set(r.id, r);
    }
  }

  async authenticate(header: string | undefined): Promise<Principal | undefined> {
    const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
    const m = token ? /^fx_([a-z0-9]{8,32})_([A-Za-z0-9_-]{20,100})$/.exec(token) : null;
    if (!token || !m) return undefined;
    const now = (this.options.now ?? Date.now)();
    const hit = this.cache.get(token);
    if (hit && hit.until > now) return hit.principal;

    const record = this.keys.get(m[1]);
    if (!record) return undefined;
    const [, n, r, p, salt, hash] = record.hash.split('$');
    const expected = Buffer.from(hash, 'base64url');
    const derived = await scrypt(m[2], Buffer.from(salt, 'base64url'), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
    if (!crypto.timingSafeEqual(derived, expected)) return undefined;

    const principal: Principal = { keyId: record.id, orgId: record.orgId, scopes: record.scopes };
    if (this.cache.size >= 10_000) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(token, { principal, until: now + (this.options.cacheMs ?? 5 * 60_000) });
    return principal;
  }
}

export const hasScope = (p: Principal, scope: Scope) => p.scopes.includes('*') || p.scopes.includes(scope);
