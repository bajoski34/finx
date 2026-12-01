import { AdapterManifest } from '../type';

export const flutterwaveManifest: AdapterManifest = {
  name: '@finxjs/flutterwave-adapter',
  key: 'flutterwave',
  version: '0.1.0',
  displayName: 'Flutterwave',
  description: 'Hosted checkout (cards, bank transfer, USSD, mobile money), payouts to banks and mobile wallets, refunds and virtual accounts across Africa. Uses the v3 API.',
  maturity: 'beta',
  docsUrl: 'https://developer.flutterwave.com',
  capabilities: {
    rails: ['card', 'bank_transfer', 'mobile_money', 'open_banking'],
    currencies: ['NGN', 'GHS', 'KES', 'UGX', 'TZS', 'RWF', 'ZAR', 'XAF', 'XOF', 'EGP', 'USD', 'GBP', 'EUR'],
    countries: ['NG', 'GH', 'KE', 'UG', 'TZ', 'RW', 'ZA', 'CM', 'CI', 'SN', 'EG'],
    features: ['hosted_checkout', 'payouts', 'refunds', 'virtual_accounts', 'webhooks'],
  },
  configSchema: {
    type: 'object',
    required: ['secretKey'],
    properties: {
      secretKey: { type: 'string', description: 'FLWSECK-... (live) or FLWSECK_TEST-... (test) secret key' },
      webhookSecretHash: { type: 'string', description: 'The secret hash set on your Flutterwave webhook settings' },
      redirectUrl: { type: 'string', description: 'Default checkout redirect URL' },
      baseUrl: { type: 'string', default: 'https://api.flutterwave.com/v3' },
    },
  },
};
