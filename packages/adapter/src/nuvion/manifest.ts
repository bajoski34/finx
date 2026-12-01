import { AdapterManifest } from '../type';

export const nuvionManifest: AdapterManifest = {
  name: '@finxjs/nuvion-adapter',
  key: 'nuvion',
  version: '0.1.0',
  displayName: 'Nuvion',
  description: 'Global accounts, local account details, payouts over bank, mobile money and stablecoin rails, and FX.',
  maturity: 'beta',
  docsUrl: 'https://docs.nuvion.co',
  capabilities: {
    rails: ['bank_transfer', 'mobile_money', 'stablecoin', 'fx', 'card_issuing'],
    // Nuvion lists 100+ payout currencies; these are the ones its guides show end to end.
    currencies: ['GBP', 'USD', 'EUR', 'CAD', 'KES', 'USDC', 'USDT'],
    countries: ['GB', 'US', 'CA', 'KE'],
    features: ['payouts', 'virtual_accounts', 'webhooks', 'fx_quotes'],
  },
  configSchema: {
    type: 'object',
    required: ['apiKey'],
    properties: {
      apiKey: { type: 'string', description: 'Nuvion secret key (Bearer token)' },
      baseUrl: { type: 'string', default: 'https://api.nuvion.dev' },
      entityId: { type: 'string', description: 'Default entity payouts and accounts belong to' },
      accountId: { type: 'string', description: 'Default source account for payouts and account details' },
      webhookSecret: { type: 'string', description: 'Endpoint secret, including the nv_wsk_ prefix' },
      webhookToleranceMs: { type: 'number', default: 300000, description: 'Reject webhooks older than this' },
    },
  },
};
