import { Rail } from '@finxjs/core-domain';

/**
 * How far along an adapter is.
 * - stable:  covered by tests and used in production
 * - beta:    built against the provider's public docs, needs real-world sandbox testing
 * - preview: partial; some operations depend on details the provider has not published
 * - planned: listed so people can find it and help; no live API calls yet
 */
export type AdapterMaturity = 'stable' | 'beta' | 'preview' | 'planned';

export interface AdapterManifest {
    name: string;
    key: string;
    version: string;
    displayName?: string;
    description?: string;
    maturity?: AdapterMaturity;
    docsUrl?: string;
    capabilities: {
        rails: Rail[];
        currencies: string[];
        countries: string[];
        features: string[];
    };
    configSchema: {
        type: 'object';
        required: string[];
        properties: Record<string, any>;
    };
}
