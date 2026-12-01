import { ProviderError } from './errors';

export type FetchLike = (input: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface HttpClientOptions {
  provider: string;
  baseUrl: string;
  /** Returns auth headers. Called before every request so tokens can be refreshed. */
  authHeaders: () => Promise<Record<string, string>> | Record<string, string>;
  /** Name of the provider's idempotency header, if it has one. */
  idempotencyHeader?: string;
  defaultHeaders?: Record<string, string>;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Retries for 429/5xx/network errors. Only used for GETs or requests carrying an idempotency key. */
  maxRetries?: number;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  idempotencyKey?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Tiny dependency-free HTTP client shared by all adapters.
 * Uses the global fetch (Node 18+) unless one is injected, which also makes adapters easy to test.
 */
export class HttpClient {
  private readonly fetchImpl: FetchLike;

  constructor(private readonly opts: HttpClientOptions) {
    const f = opts.fetch ?? (globalThis as any).fetch;
    if (!f) {
      throw new Error('No fetch implementation found. Use Node 18+ or pass `fetch` in the adapter config.');
    }
    this.fetchImpl = f;
  }

  get<T = any>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.request<T>('GET', path, options);
  }

  post<T = any>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.request<T>('POST', path, options);
  }

  async request<T = any>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...this.opts.defaultHeaders,
      ...(await this.opts.authHeaders()),
      ...options.headers,
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey && this.opts.idempotencyHeader) {
      headers[this.opts.idempotencyHeader] = options.idempotencyKey;
    }

    const safeToRetry = method === 'GET' || Boolean(options.idempotencyKey && this.opts.idempotencyHeader);
    const maxRetries = safeToRetry ? (this.opts.maxRetries ?? 2) : 0;

    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 30_000);
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: controller.signal,
        });
        const text = await res.text();
        const parsed = parseJson(text);
        if (!res.ok) {
          const err = new ProviderError(this.opts.provider, res.status, parsed, errorMessage(this.opts.provider, res.status, parsed));
          if (err.retryable && attempt < maxRetries) {
            await sleep(backoff(attempt));
            continue;
          }
          throw err;
        }
        return parsed as T;
      } catch (e) {
        if (e instanceof ProviderError) throw e;
        if (attempt < maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new ProviderError(this.opts.provider, 0, null, `${this.opts.provider} request failed: ${(e as Error).message}`);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const base = this.opts.baseUrl.replace(/\/+$/, '');
    const url = `${base}/${path.replace(/^\/+/, '')}`;
    if (!query) return url;
    const qs = Object.entries(query)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    return qs ? `${url}?${qs}` : url;
  }
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errorMessage(provider: string, status: number, body: any): string {
  const detail = body && typeof body === 'object' ? body.message ?? body.error?.message ?? body.error : undefined;
  return `${provider} request failed with HTTP ${status}${typeof detail === 'string' ? `: ${detail}` : ''}`;
}

function backoff(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 2_000) + Math.floor(Math.random() * 100);
}
