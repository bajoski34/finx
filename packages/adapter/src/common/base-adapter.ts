import {
  CoreEvent,
  PaymentIntent,
  PayoutRef,
  PayoutRequest,
  ProviderIntentRef,
  RailAdapter,
  RailCapabilities,
  RefundRef,
  VARef,
  VARequest,
  WebhookHeaders,
} from '@finxjs/core-domain';
import { AdapterManifest } from '../type';
import { NotSupportedError } from './errors';

/**
 * Sensible defaults for every adapter: capabilities come from the manifest and
 * anything a provider cannot do throws a clear NotSupportedError instead of failing silently.
 */
export abstract class BaseAdapter implements RailAdapter {
  abstract readonly manifest: AdapterManifest;

  get key(): string {
    return this.manifest.key;
  }

  abstract health(): Promise<{ status: 'up' | 'down'; latencyMs: number }>;

  async capabilities(): Promise<RailCapabilities> {
    return this.manifest.capabilities;
  }

  createPaymentIntent(_pi: PaymentIntent): Promise<ProviderIntentRef> {
    return this.unsupported('createPaymentIntent');
  }

  confirmPaymentIntent(_id: string, _data?: any): Promise<ProviderIntentRef> {
    return this.unsupported('confirmPaymentIntent');
  }

  refund(_paymentId: string, _amountMinor?: number): Promise<RefundRef> {
    return this.unsupported('refund');
  }

  createPayout(_tx: PayoutRequest): Promise<PayoutRef> {
    return this.unsupported('createPayout');
  }

  getPayout(_id: string): Promise<PayoutRef> {
    return this.unsupported('getPayout');
  }

  createVA(_req: VARequest): Promise<VARef> {
    return this.unsupported('createVA');
  }

  closeVA(_id: string): Promise<void> {
    return this.unsupported('closeVA');
  }

  abstract verifyWebhook(sigHeader: string, payload: string, headers?: WebhookHeaders): boolean;
  abstract mapWebhook(event: any): CoreEvent;

  protected unsupported<T>(operation: string, hint?: string): Promise<T> {
    return Promise.reject(new NotSupportedError(this.manifest.key, operation, hint));
  }

  protected async timeHealth(probe: () => Promise<unknown>): Promise<{ status: 'up' | 'down'; latencyMs: number }> {
    const start = Date.now();
    try {
      await probe();
      return { status: 'up', latencyMs: Date.now() - start };
    } catch {
      return { status: 'down', latencyMs: Date.now() - start };
    }
  }
}
