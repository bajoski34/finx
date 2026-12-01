import { AdapterManifest } from '../type';

export const bridgeManifest: AdapterManifest = {
  name: '@finxjs/bridge-adapter',
  key: 'bridge',
  version: '0.1.0',
  displayName: 'Bridge',
  description: 'Stablecoin orchestration: fiat <-> stablecoin transfers, USD/EUR virtual accounts, payouts to bank accounts and wallets.',
  maturity: 'beta',
  docsUrl: 'https://apidocs.bridge.xyz',
  capabilities: {
    rails: ['bank_transfer', 'stablecoin', 'wallet'],
    currencies: ['USD', 'EUR', 'MXN', 'USDC', 'USDT', 'PYUSD', 'EURC', 'USDB'],
    countries: ['US', 'EU', 'MX'],
    features: ['payouts', 'virtual_accounts', 'webhooks', 'idempotency', 'onchain_transfers'],
  },
  configSchema: {
    type: 'object',
    required: ['apiKey'],
    properties: {
      apiKey: { type: 'string', description: 'Bridge API key (Api-Key header)' },
      environment: { type: 'string', enum: ['sandbox', 'production'], default: 'sandbox' },
      baseUrl: { type: 'string', description: 'Override the API base URL' },
      customerId: { type: 'string', description: 'Default Bridge customer used as on_behalf_of' },
      webhookPublicKey: { type: 'string', description: 'PEM public key returned when you created the webhook endpoint' },
      webhookToleranceMs: { type: 'number', default: 600000, description: 'Reject webhooks older than this' },
    },
  },
};
