import { CoreEvent } from '@finxjs/core-domain';
import { BaseAdapter } from '../common/base-adapter';
import { NotSupportedError } from '../common/errors';
import { jeevesManifest } from './manifest';

export interface JeevesConfig {
  apiKey?: string;
  baseUrl?: string;
}

const HINT = 'Jeeves does not publish a developer API yet. If you have partner API docs, see CONTRIBUTING.md to help wire this adapter up.';

/**
 * Jeeves adapter (planned).
 *
 * Registered so Jeeves shows up in `finx adapter list` and capability routing, and so the adapter
 * contract is ready the moment API access exists. Every money-moving call throws NotSupportedError.
 */
export class JeevesAdapter extends BaseAdapter {
  readonly manifest = jeevesManifest;

  readonly #config: JeevesConfig;

  constructor(config: JeevesConfig = {}) {
    super();
    this.#config = config;
  }

  /** True once partner credentials are configured (reserved for when Jeeves opens API access). */
  get hasCredentials(): boolean {
    return Boolean(this.#config.apiKey);
  }

  async health(): Promise<{ status: 'up' | 'down'; latencyMs: number }> {
    return { status: 'down', latencyMs: 0 };
  }

  createPaymentIntent(): Promise<never> {
    return this.unsupported('createPaymentIntent', HINT);
  }

  confirmPaymentIntent(): Promise<never> {
    return this.unsupported('confirmPaymentIntent', HINT);
  }

  refund(): Promise<never> {
    return this.unsupported('refund', HINT);
  }

  createPayout(): Promise<never> {
    return this.unsupported('createPayout', HINT);
  }

  getPayout(): Promise<never> {
    return this.unsupported('getPayout', HINT);
  }

  createVA(): Promise<never> {
    return this.unsupported('createVA', HINT);
  }

  closeVA(): Promise<never> {
    return this.unsupported('closeVA', HINT);
  }

  verifyWebhook(): boolean {
    throw new NotSupportedError('jeeves', 'verifyWebhook', HINT);
  }

  mapWebhook(event: any): CoreEvent {
    return { type: `events.jeeves.${event?.type ?? 'unknown'}`, data: event, provider: 'jeeves', raw: event };
  }
}
