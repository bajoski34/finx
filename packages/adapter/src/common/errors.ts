/**
 * Errors every adapter throws, so callers can handle any provider the same way.
 */
export class FinxError extends Error {
  constructor(message: string, public readonly provider?: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The adapter was configured wrongly (missing key, unknown environment, ...). */
export class ConfigError extends FinxError {}

/** The provider does not offer this operation, or Finx does not support it for this provider yet. */
export class NotSupportedError extends FinxError {
  constructor(provider: string, public readonly operation: string, hint?: string) {
    super(`${provider} does not support "${operation}"${hint ? `: ${hint}` : ''}`, provider);
  }
}

/**
 * The request that moves money was never sent, because an earlier step failed: fetching an auth
 * token, or creating a record the payment needs. The cause may be a timeout, but nothing can have
 * been paid, so the payout is safe to retry, or to send through another provider.
 */
export class NotSentError extends FinxError {
  constructor(
    provider: string,
    public readonly step: string,
    public readonly cause: unknown,
  ) {
    super(`${provider}: the payment request was not sent, because ${step} failed: ${(cause as Error)?.message ?? String(cause)}`, provider);
  }
}

/** The provider answered with an error status. `body` holds the parsed response. */
export class ProviderError extends FinxError {
  constructor(
    provider: string,
    public readonly status: number,
    public readonly body: unknown,
    message?: string,
  ) {
    super(message ?? `${provider} request failed with HTTP ${status}`, provider);
  }

  /** True for errors that are safe to retry with the same idempotency key. */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}
