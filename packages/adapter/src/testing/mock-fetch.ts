import { FetchLike } from '../common/http';

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

type Responder = (call: RecordedCall) => { status?: number; body?: unknown } | undefined;

/**
 * Fake fetch for adapter tests. Routes are matched in order on `METHOD path-substring`.
 * Every call is recorded so tests can assert on what was sent to the provider.
 */
export function mockFetch(routes: Array<[string, Responder | { status?: number; body?: unknown }]>) {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (url, init = {}) => {
    const call: RecordedCall = {
      url,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    for (const [pattern, responder] of routes) {
      const [method, path] = pattern.split(' ');
      if (call.method === method && url.includes(path)) {
        const res = typeof responder === 'function' ? responder(call) : responder;
        const status = res?.status ?? 200;
        return { ok: status < 400, status, text: async () => JSON.stringify(res?.body ?? {}) };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ message: `no mock for ${call.method} ${url}` }) };
  };
  return { fetch, calls };
}
