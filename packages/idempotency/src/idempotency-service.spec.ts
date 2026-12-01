import { IdempotencyService } from './idempotency-service';
import { IdempotencyCapacityError, IdempotencyConflictError, IdempotencyMismatchError } from './types';

describe('IdempotencyService', () => {
  let service: IdempotencyService;

  beforeEach(() => {
    service = new IdempotencyService();
  });

  it('should generate idempotency key', () => {
    const key = service.generateKey('POST', '/api/v1/payments', '{"amount":1000}', 'org_123');
    
    expect(key.key).toMatch(/^idem_/);
    expect(key.method).toBe('POST');
    expect(key.path).toBe('/api/v1/payments');
    expect(key.orgId).toBe('org_123');
    expect(key.hash).toBeDefined();
  });

  it('should return null for first-time request', async () => {
    const key = service.generateKey('POST', '/api/v1/payments', '{"amount":1000}', 'org_123');
    
    const result = await service.checkIdempotency(key);
    
    expect(result).toBeNull();
  });

  it('should throw error for locked request', async () => {
    const key = service.generateKey('POST', '/api/v1/payments', '{"amount":1000}', 'org_123');
    
    // First request creates lock
    await service.checkIdempotency(key);
    
    // Second request should throw
    await expect(service.checkIdempotency(key))
      .rejects.toThrow('Request is currently being processed');
  });

  it('should store and return cached response', async () => {
    const key = service.generateKey('POST', '/api/v1/payments', '{"amount":1000}', 'org_123');
    
    // First request
    await service.checkIdempotency(key);
    
    const response = {
      statusCode: 201,
      headers: { 'content-type': 'application/json' },
      body: { id: 'payment_123', status: 'created' },
      createdAt: new Date().toISOString()
    };
    
    // Store response
    await service.storeResponse(key, response);
    
    // Second identical request should return cached response
    const cachedResponse = await service.checkIdempotency(key);
    
    expect(cachedResponse).toEqual(response);
  });

  it('should track statistics correctly', async () => {
    const key1 = service.generateKey('POST', '/api/v1/payments', '{"amount":1000}', 'org_123');
    const key2 = service.generateKey('GET', '/api/v1/payments/123', '', 'org_123');
    
    await service.checkIdempotency(key1);
    await service.checkIdempotency(key2);
    
    const stats = service.getStats();
    
    expect(stats.totalKeys).toBe(2);
    expect(stats.lockedKeys).toBe(2);
  });
});
describe('IdempotencyService security', () => {
  const ok = { statusCode: 201, headers: {}, body: { id: 'po_1' }, createdAt: '' };

  it('expires stored responses based on the stored record', async () => {
    const service = new IdempotencyService({ defaultTtlSeconds: 1 });
    const k1 = service.generateKey('POST', '/payouts', '{"amount":100}', 'org1', 'key-1');
    await service.checkIdempotency(k1);
    await service.storeResponse(k1, ok);
    await new Promise((r) => setTimeout(r, 1100));
    const k2 = service.generateKey('POST', '/payouts', '{"amount":100}', 'org1', 'key-1');
    expect(await service.checkIdempotency(k2)).toBeNull();
  });

  it('cannot be made to collide across organisations', () => {
    const service = new IdempotencyService();
    const a = service.generateKey('POST', '/p', 'B', 'X:Y');
    const b = service.generateKey('POST', '/p', 'B:X', 'Y');
    expect(a.key).not.toBe(b.key);
    expect(service.generateKey('POST', '/p', '{}', 'org1', 'k').key).not.toBe(service.generateKey('POST', '/p', '{}', 'org2', 'k').key);
  });

  it('lets two identical payouts through when the client sends two keys', async () => {
    const service = new IdempotencyService();
    const body = '{"amount":5000,"to":"ada"}';
    const first = service.generateKey('POST', '/payouts', body, 'org1', 'k-1');
    const second = service.generateKey('POST', '/payouts', body, 'org1', 'k-2');
    expect(await service.checkIdempotency(first)).toBeNull();
    expect(await service.checkIdempotency(second)).toBeNull();
  });

  it('rejects a reused key with a different body', async () => {
    const service = new IdempotencyService();
    const k1 = service.generateKey('POST', '/payouts', '{"amount":100}', 'org1', 'k');
    await service.checkIdempotency(k1);
    await service.storeResponse(k1, ok);
    const tampered = service.generateKey('POST', '/payouts', '{"amount":999999}', 'org1', 'k');
    await expect(service.checkIdempotency(tampered)).rejects.toBeInstanceOf(IdempotencyMismatchError);
  });

  it('holds the lock longer than an adapter call can take', async () => {
    const service = new IdempotencyService();
    const k = service.generateKey('POST', '/payouts', '{}', 'org1', 'k');
    await service.checkIdempotency(k);
    const record = (service as any).storage.get(k.key);
    expect(Date.parse(record.lockExpiry) - Date.now()).toBeGreaterThan(95_000);
    await expect(service.checkIdempotency(k)).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('forgets a key after releaseLock so the client can retry', async () => {
    const service = new IdempotencyService();
    const k = service.generateKey('POST', '/payouts', '{}', 'org1', 'k');
    await service.checkIdempotency(k);
    await service.releaseLock(k);
    expect(await service.checkIdempotency(k)).toBeNull();
  });

  it('stays bounded in size', async () => {
    const service = new IdempotencyService({ maxEntries: 3 });
    for (let i = 0; i < 3; i++) {
      const k = service.generateKey('POST', '/p', `${i}`, 'o', `k${i}`);
      await service.checkIdempotency(k);
      await service.storeResponse(k, ok);
    }
    await service.checkIdempotency(service.generateKey('POST', '/p', 'x', 'o', 'new'));
    expect(service.getStats().totalKeys).toBeLessThanOrEqual(3);
    const full = new IdempotencyService({ maxEntries: 1 });
    await full.checkIdempotency(full.generateKey('POST', '/p', 'a', 'o', 'a'));
    await expect(full.checkIdempotency(full.generateKey('POST', '/p', 'b', 'o', 'b'))).rejects.toBeInstanceOf(IdempotencyCapacityError);
  });
});
