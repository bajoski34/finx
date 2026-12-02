import { ConfigError, NotSentError, NotSupportedError, ProviderError } from '@finxjs/adapters';
import { classifyPayoutError } from './classify';

describe('classifyPayoutError', () => {
  it.each([
    ['network error or timeout', new ProviderError('p', 0, null), 'unknown'],
    ['request timeout', new ProviderError('p', 408, null), 'unknown'],
    ['duplicate reference', new ProviderError('p', 409, null), 'unknown'],
    ['server error', new ProviderError('p', 500, null), 'unknown'],
    ['bad gateway', new ProviderError('p', 502, null), 'unknown'],
    ['unexpected bug', new TypeError('x is undefined'), 'unknown'],
    ['a thrown string', 'boom', 'unknown'],
    ['rate limited', new ProviderError('p', 429, null), 'rejected'],
    ['validation error', new ProviderError('p', 400, { message: 'invalid account' }), 'rejected'],
    ['insufficient provider balance', new ProviderError('p', 402, null), 'rejected'],
    ['auth error', new ProviderError('p', 401, null), 'rejected'],
    ['not supported', new NotSupportedError('p', 'createPayout'), 'rejected'],
    ['misconfigured', new ConfigError('missing key', 'p'), 'rejected'],
    ['a step before the money call failed', new NotSentError('p', 'authentication', new ProviderError('p', 0, null)), 'rejected'],
  ])('%s is %s', (_name, error, kind) => {
    expect(classifyPayoutError(error).kind).toBe(kind);
  });

  it('only counts provider-side trouble against health', () => {
    expect(classifyPayoutError(new ProviderError('p', 400, null)).countsAgainstHealth).toBe(false);
    expect(classifyPayoutError(new ProviderError('p', 503, null)).countsAgainstHealth).toBe(true);
    expect(classifyPayoutError(new ProviderError('p', 429, null)).countsAgainstHealth).toBe(true);
  });
});
