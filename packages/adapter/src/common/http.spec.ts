import { HttpClient } from './http';
import { ProviderError } from './errors';
import { timingSafeEqualStr } from './utils';

function streamingResponse(bytes: number) {
  let sent = 0;
  let cancelled = false;
  return {
    res: {
      ok: true,
      status: 200,
      text: async () => 'x'.repeat(bytes),
      body: {
        getReader: () => ({
          read: async () => {
            if (sent >= bytes) return { done: true };
            sent += 1024;
            return { done: false, value: new Uint8Array(1024) };
          },
          cancel: async () => {
            cancelled = true;
          },
        }),
      },
    },
    wasCancelled: () => cancelled,
  };
}

describe('HttpClient', () => {
  it('stops reading a response that is too large', async () => {
    const big = streamingResponse(64 * 1024);
    const http = new HttpClient({ provider: 'p', baseUrl: 'https://api.example', authHeaders: () => ({}), fetch: async () => big.res, maxResponseBytes: 8 * 1024 });
    await expect(http.get('/x')).rejects.toThrow(/exceeded/);
    expect(big.wasCancelled()).toBe(true);
  });

  it('reads responses within the limit', async () => {
    const http = new HttpClient({
      provider: 'p',
      baseUrl: 'https://api.example',
      authHeaders: () => ({}),
      fetch: async () => ({ ok: true, status: 200, text: async () => '{"a":1}' }),
    });
    await expect(http.get('/x')).resolves.toEqual({ a: 1 });
  });

  it('refuses a non-https base URL', () => {
    expect(() => new HttpClient({ provider: 'p', baseUrl: 'http://api.example', authHeaders: () => ({}), fetch: async () => ({}) as any })).toThrow(/https/);
  });

  it('does not retry a POST without an idempotency key', async () => {
    let calls = 0;
    const http = new HttpClient({
      provider: 'p',
      baseUrl: 'https://api.example',
      authHeaders: () => ({}),
      fetch: async () => {
        calls++;
        return { ok: false, status: 503, text: async () => '{}' };
      },
    });
    await expect(http.post('/payouts', { body: {} })).rejects.toBeInstanceOf(ProviderError);
    expect(calls).toBe(1);
  });
});

describe('timingSafeEqualStr', () => {
  it('compares values of any length', () => {
    expect(timingSafeEqualStr('secret', 'secret')).toBe(true);
    expect(timingSafeEqualStr('secret', 'secreT')).toBe(false);
    expect(timingSafeEqualStr('secret', 's')).toBe(false);
    expect(timingSafeEqualStr('', '')).toBe(true);
    expect(timingSafeEqualStr('secret', 'secret\u0000')).toBe(false);
    expect(timingSafeEqualStr('', 'x')).toBe(false);
  });
});
