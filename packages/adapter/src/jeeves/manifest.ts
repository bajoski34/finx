import { AdapterManifest } from '../type';

export const jeevesManifest: AdapterManifest = {
  name: '@finxjs/jeeves-adapter',
  key: 'jeeves',
  version: '0.0.1',
  displayName: 'Jeeves',
  description:
    'Corporate cards, Jeeves Pay cross-border vendor payments (150+ countries) and stablecoin-powered Instant Pay. ' +
    'Jeeves has no public developer API yet, so this adapter is a placeholder until partner API access is available.',
  maturity: 'planned',
  docsUrl: 'https://www.tryjeeves.com',
  capabilities: {
    rails: ['bank_transfer', 'card_issuing', 'stablecoin'],
    currencies: ['USD', 'MXN', 'BRL', 'COP', 'CAD', 'EUR', 'GBP'],
    countries: ['US', 'MX', 'BR', 'CO', 'CA', 'GB'],
    features: ['payouts', 'card_issuing'],
  },
  configSchema: {
    type: 'object',
    required: [],
    properties: {
      apiKey: { type: 'string', description: 'Reserved for when Jeeves opens API access' },
      baseUrl: { type: 'string', description: 'Reserved for partner API base URL' },
    },
  },
};
