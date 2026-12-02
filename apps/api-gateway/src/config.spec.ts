import { buildFromEnv, resolveSecrets } from './config';
import { ApiKeyAuthenticator, createApiKey } from './auth';

const providers = JSON.stringify([{ provider: 'flutterwave', currencies: ['NGN'], cost: { fixed: 1000, bps: 10 }, config: { secretKey: 'env:FLW_SECRET', webhookSecretHash: 'env:FLW_HASH' } }]);

describe('config', () => {
  it('resolves env: references and refuses missing ones', () => {
    expect(resolveSecrets({ a: 'env:X', b: ['env:Y', 'plain'], c: 1 }, { X: 'x', Y: 'y' })).toEqual({ a: 'x', b: ['y', 'plain'], c: 1 });
    expect(() => resolveSecrets({ key: 'env:MISSING' }, {})).toThrow('config.key refers to MISSING, which is not set');
  });

  it('refuses in-memory storage in production unless told otherwise', async () => {
    const { record } = await createApiKey('acme', ['*']);
    const env = { NODE_ENV: 'production', FINX_API_KEYS: JSON.stringify([record]), FINX_PROVIDERS: providers, FLW_SECRET: 'FLWSECK-x', FLW_HASH: 'h' };
    await expect(buildFromEnv(env)).rejects.toThrow(/DATABASE_URL is required/);
    expect((await buildFromEnv({ ...env, FINX_ALLOW_MEMORY_STORAGE: 'true' })).storage).toBe('memory');
  });

  it('needs keys, providers, valid JSON and a long quote secret', async () => {
    const { record } = await createApiKey('acme', ['*']);
    const keys = JSON.stringify([record]);
    await expect(buildFromEnv({ FINX_PROVIDERS: providers })).rejects.toThrow('FINX_API_KEYS is required');
    await expect(buildFromEnv({ FINX_API_KEYS: '[', FINX_PROVIDERS: providers })).rejects.toThrow('not valid JSON');
    await expect(buildFromEnv({ FINX_API_KEYS: keys, FINX_PROVIDERS: providers })).rejects.toThrow('FLW_SECRET');
    await expect(
      buildFromEnv({ FINX_API_KEYS: keys, FINX_PROVIDERS: providers, FLW_SECRET: 's', FLW_HASH: 'h', FINX_PRICING: '{"plans":[],"defaultPlanId":"x"}', FINX_QUOTE_SECRET: 'short' }),
    ).rejects.toThrow('FINX_QUOTE_SECRET');
  });
});

describe('API keys', () => {
  it('stores only a hash, and checks secret, format and tampering', async () => {
    const { token, record } = await createApiKey('acme', ['payouts:read']);
    const secret = token.slice(`fx_${record.id}_`.length); // the secret itself may contain "_"
    expect(secret.length).toBe(43);
    expect(JSON.stringify(record)).not.toContain(secret);
    const auth = new ApiKeyAuthenticator([record]);
    expect(await auth.authenticate(`Bearer ${token}`)).toEqual({ keyId: record.id, orgId: 'acme', scopes: ['payouts:read'] });
    expect(await auth.authenticate(`Bearer ${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).toBeUndefined();
    expect(await auth.authenticate(token)).toBeUndefined();
    expect(await auth.authenticate(undefined)).toBeUndefined();
    await expect(createApiKey('Bad Org', ['*'])).rejects.toThrow();
    await expect(createApiKey('acme', ['money:print' as any])).rejects.toThrow('unknown scope');
  });
});
