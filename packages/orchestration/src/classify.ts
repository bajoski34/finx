/**
 * Decides whether a provider error means "it definitely did not take the payout" (safe to try
 * another provider) or "we can't tell" (it may have paid; trying another provider could pay twice).
 *
 * When unsure, the answer is "unknown". A stuck payout costs an investigation; a double payout
 * costs the money.
 */
export type FailureKind = 'rejected' | 'unknown';

export interface Classification {
  kind: FailureKind;
  /** Whether this says something about the provider's health (as opposed to the request). */
  countsAgainstHealth: boolean;
  status?: number;
  message: string;
}

export function classifyPayoutError(error: unknown): Classification {
  const e = error as { name?: string; status?: unknown; message?: string } | undefined;
  const message = (e?.message ?? String(error)).slice(0, 300);

  // Raised by the adapter before anything is sent.
  if (e?.name === 'NotSupportedError' || e?.name === 'ConfigError') {
    return { kind: 'rejected', countsAgainstHealth: false, message };
  }

  // An earlier step failed (auth, a record the payment needs), so the money request never left.
  // Safe to move on, and it says something about the provider's health.
  if (e?.name === 'NotSentError') {
    return { kind: 'rejected', countsAgainstHealth: true, message };
  }

  if (e?.name === 'ProviderError' && typeof e.status === 'number') {
    const status = e.status;
    // 0 is a network error or timeout: the request may have arrived.
    if (status === 0 || status === 408) return { kind: 'unknown', countsAgainstHealth: true, status, message };
    // A conflict usually means the reference already exists there: it may be paying.
    if (status === 409) return { kind: 'unknown', countsAgainstHealth: false, status, message };
    if (status === 429) return { kind: 'rejected', countsAgainstHealth: true, status, message };
    if (status >= 400 && status < 500) return { kind: 'rejected', countsAgainstHealth: false, status, message };
    // 5xx: the provider may have created the payout before failing.
    return { kind: 'unknown', countsAgainstHealth: true, status, message };
  }

  // Anything else (a bug, an unexpected throw) is treated as unknown.
  return { kind: 'unknown', countsAgainstHealth: true, message };
}
