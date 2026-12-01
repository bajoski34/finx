import { AdapterManifest } from '../type';

export const sokinManifest: AdapterManifest = {
  name: '@finxjs/sokin-adapter',
  key: 'sokin',
  version: '0.1.0',
  displayName: 'Sokin',
  description: 'Embedded global payments: corporate currency accounts, payouts to beneficiaries in 70+ currencies, and FX.',
  maturity: 'preview',
  docsUrl: 'https://docs.sokin.com',
  capabilities: {
    rails: ['bank_transfer', 'fx'],
    // Sokin sends to 70+ currencies; these are its core account currencies.
    currencies: ['GBP', 'EUR', 'USD', 'CAD'],
    countries: ['GB'],
    features: ['payouts', 'fx', 'webhooks', 'idempotency'],
  },
  configSchema: {
    type: 'object',
    required: ['clientId', 'clientSecret'],
    properties: {
      clientId: { type: 'string' },
      clientSecret: { type: 'string' },
      audience: { type: 'string', description: 'OAuth audience Sokin gives you with your credentials' },
      environment: { type: 'string', enum: ['uat', 'production'], default: 'uat' },
      baseUrl: { type: 'string', description: 'Required for production until Sokin publishes the URL' },
      authUrl: { type: 'string', description: 'Token URL. Required for production.' },
      apiVersion: { type: 'string', default: '2025-12-01' },
      webhookAuthKey: { type: 'string', description: 'The auth_key you set on your webhook subscription' },
    },
  },
};
