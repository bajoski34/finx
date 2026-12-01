import * as crypto from 'node:crypto';
import { CoreEvent, RailAdapter, WebhookHeaders } from '@finxjs/core-domain';
import { InboxEvent, InboxStore } from './types';

/** The header each built-in adapter reads its signature from. */
export const SIGNATURE_HEADERS: Record<string, string> = {
  flutterwave: 'verif-hash',
  bridge: 'x-webhook-signature',
  nuvion: 'x-nuvion-event-signature',
  sokin: 'x-api-key',
};

export type ReceiveStatus = 'accepted' | 'duplicate' | 'rejected' | 'unknown_provider' | 'invalid_payload' | 'too_large';

export interface ReceiveResult {
  status: ReceiveStatus;
  /** The inbox id, for accepted and duplicate deliveries. */
  eventId?: string;
  type?: string;
}

export type InboxHandler = (event: InboxEvent & { data: any }) => Promise<void> | void;

export interface WebhookInboxOptions {
  /** Adapters by provider key, e.g. `{ flutterwave: createAdapter('flutterwave', ...) }`, or a lookup function. */
  adapters: Record<string, RailAdapter> | ((provider: string) => RailAdapter | undefined);
  store: InboxStore;
  /** Header names for providers outside the built-in list. */
  signatureHeaders?: Record<string, string>;
  /** Attempts before an event is moved to dead. Default 8. */
  maxAttempts?: number;
  /** Wait before retry n (1-based), in ms. Default: 5s doubling, capped at 1 hour, with jitter. */
  backoff?: (attempt: number) => number;
  /** How long a worker holds an event while handling it. Default 60s. */
  leaseMs?: number;
  /** Largest body accepted. Default 1 MB. */
  maxBodyBytes?: number;
  /** Process right after accepting, as well as from `process()`/`start()`. Default false. */
  processOnReceive?: boolean;
  /** Called when a handler throws, for your logging and alerting. Never given the raw body. */
  onError?: (error: unknown, event: InboxEvent) => void;
  now?: () => Date;
}

const header = (headers: WebhookHeaders, name: string): string | undefined => {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
};

/**
 * A durable webhook inbox.
 *
 * `receive()` does the minimum while the provider waits: check the signature against the raw
 * body, normalise the event, and store it once. Answer 200 as soon as it returns. Handlers run
 * later from `process()` or `start()`, with retries and backoff, so a slow or failing handler
 * never makes the provider retry, and a provider's retry never runs a handler twice for the same
 * delivery. Delivery to handlers is at-least-once: make handlers idempotent (PayoutLedger.settle is).
 */
export class WebhookInbox {
  private readonly handlers = new Map<string, InboxHandler[]>();
  private readonly options: WebhookInboxOptions;

  constructor(options: WebhookInboxOptions) {
    this.options = options;
  }

  /** Handle one event type, or '*' for all. Handlers run in the order added. */
  on(type: string, handler: InboxHandler): this {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
    return this;
  }

  async receive(input: { provider: string; rawBody: string | Buffer; headers: WebhookHeaders }): Promise<ReceiveResult> {
    const adapter = this.adapter(input.provider);
    if (!adapter) return { status: 'unknown_provider' };

    const raw = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8');
    if (Buffer.byteLength(raw) > (this.options.maxBodyBytes ?? 1024 * 1024)) return { status: 'too_large' };

    const name = this.options.signatureHeaders?.[input.provider] ?? SIGNATURE_HEADERS[input.provider];
    const signature = name ? header(input.headers, name) ?? '' : '';
    // A misconfigured adapter (no secret) throws here on purpose: that must be loud, not a 401.
    if (!adapter.verifyWebhook(signature, raw, input.headers)) return { status: 'rejected' };

    let payload: unknown;
    let event: CoreEvent;
    try {
      payload = JSON.parse(raw);
      event = adapter.mapWebhook(payload);
    } catch {
      return { status: 'invalid_payload' };
    }

    // The same delivery always gets the same id: the provider's event id and the event type
    // (a transfer moving from pending to completed is two events), or a hash of the body.
    const id = event.id
      ? `${input.provider}:${event.id}:${event.type}`
      : `${input.provider}:sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
    const inserted = await this.options.store.insert(
      { id, provider: input.provider, type: event.type, ...(event.id ? { providerEventId: event.id } : {}), data: event.data, payload },
      this.now(),
    );
    if (!inserted) return { status: 'duplicate', eventId: id, type: event.type };

    if (this.options.processOnReceive) {
      void this.process().catch(() => undefined);
    }
    return { status: 'accepted', eventId: id, type: event.type };
  }

  /** Lease up to `limit` due events and run their handlers. Safe to run from many workers at once. */
  async process(options: { limit?: number } = {}): Promise<{ done: number; retried: number; dead: number }> {
    const events = await this.options.store.claim(options.limit ?? 50, this.options.leaseMs ?? 60_000, this.now());
    const counts = { done: 0, retried: 0, dead: 0 };
    for (const event of events) {
      try {
        for (const handler of [...(this.handlers.get(event.type) ?? []), ...(this.handlers.get('*') ?? [])]) {
          await handler(event);
        }
        await this.options.store.complete(event.id, this.now());
        counts.done++;
      } catch (error) {
        this.options.onError?.(error, event);
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        if (event.attempts >= (this.options.maxAttempts ?? 8)) {
          await this.options.store.fail(event.id, message, null);
          counts.dead++;
        } else {
          await this.options.store.fail(event.id, message, new Date(this.now().getTime() + this.backoff(event.attempts)));
          counts.retried++;
        }
      }
    }
    return counts;
  }

  /** Run `process()` on a timer. Returns a function that stops it. */
  start(options: { intervalMs?: number; limit?: number } = {}): () => Promise<void> {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: Promise<unknown> = Promise.resolve();
    const tick = () => {
      if (stopped) return;
      running = this.process({ limit: options.limit })
        .catch(() => undefined)
        .finally(() => {
          if (!stopped) {
            timer = setTimeout(tick, options.intervalMs ?? 1000);
            timer.unref?.();
          }
        });
    };
    tick();
    return async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    };
  }

  /** Put a done or dead event back in the queue, e.g. after fixing the handler that failed. */
  replay(eventId: string): Promise<boolean> {
    return this.options.store.requeue(eventId, this.now());
  }

  get(eventId: string): Promise<InboxEvent | undefined> {
    return this.options.store.get(eventId);
  }

  deadLetters(limit = 100): Promise<InboxEvent[]> {
    return this.options.store.list({ status: 'dead', limit });
  }

  private adapter(provider: string): RailAdapter | undefined {
    if (!/^[a-z0-9_-]{1,40}$/.test(provider ?? '')) return undefined;
    const a = this.options.adapters;
    return typeof a === 'function' ? a(provider) : Object.prototype.hasOwnProperty.call(a, provider) ? a[provider] : undefined;
  }

  private backoff(attempt: number): number {
    if (this.options.backoff) return this.options.backoff(attempt);
    const base = Math.min(5_000 * 2 ** (attempt - 1), 60 * 60 * 1000);
    return base + Math.floor(Math.random() * base * 0.2);
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}
