import { components, routes } from './schemas';

/** Turn Fastify's `Name#` refs into OpenAPI component refs, and drop `$id`. */
function toOpenApi(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toOpenApi);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$id') continue;
    out[k] = k === '$ref' && typeof v === 'string' ? `#/components/schemas/${v.replace(/#$/, '')}` : toOpenApi(v);
  }
  return out;
}

const STATUS_TEXT: Record<string, string> = {
  '200': 'OK',
  '201': 'Created',
  '400': 'The request is malformed or fails validation',
  '401': 'Missing or invalid API key',
  '403': 'The API key lacks the scope for this operation',
  '404': 'Not found',
  '409': 'Conflicts with an earlier request (reused reference, or still in progress)',
  '422': 'Valid, but refused (for example insufficient funds)',
  '501': 'Not configured on this gateway',
};

/** The OpenAPI 3.1 document for the v1 API, built from the same schemas that validate requests. */
export function buildOpenApi(version = '0.5.0') {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [operationId, def] of Object.entries(routes)) {
    const s = def.schema as Record<string, any>;
    const path = def.url.replace(/:([A-Za-z_]+)/g, '{$1}');
    const parameters = [
      ...Object.entries(s.params?.properties ?? {}).map(([name, schema]) => ({ name, in: 'path', required: true, schema: toOpenApi(schema) })),
      ...Object.entries(s.headers?.properties ?? {}).map(([name, schema]) => ({
        name: name.replace(/(^|-)([a-z])/g, (_m, d, c) => `${d}${c.toUpperCase()}`),
        in: 'header',
        required: (s.headers.required ?? []).includes(name),
        description: (schema as any).description,
        schema: toOpenApi({ ...(schema as object), description: undefined }),
      })),
    ];
    paths[path] ??= {};
    paths[path][def.method.toLowerCase()] = {
      operationId,
      summary: def.summary,
      ...('description' in def ? { description: def.description } : {}),
      tags: [def.url.split('/')[2]],
      security: [{ apiKey: [] }],
      'x-finx-scope': def.scope,
      ...(parameters.length ? { parameters } : {}),
      ...(s.body ? { requestBody: { required: true, content: { 'application/json': { schema: toOpenApi(s.body) } } } } : {}),
      responses: Object.fromEntries(
        Object.entries(s.response).map(([code, schema]) => [code, { description: STATUS_TEXT[code] ?? code, content: { 'application/json': { schema: toOpenApi(schema) } } }]),
      ),
    };
  }
  paths['/webhooks/{provider}'] = {
    post: {
      operationId: 'receiveWebhook',
      summary: 'Receive a provider webhook',
      description: 'Point each provider at this URL. The signature is checked against the raw body; each event is stored once and processed in the background.',
      tags: ['webhooks'],
      security: [],
      parameters: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string' } }],
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
      responses: {
        '200': { description: 'Accepted or already received' },
        '401': { description: 'Bad signature' },
        '404': { description: 'Unknown provider' },
      },
    },
  };
  paths['/health'] = { get: { operationId: 'health', summary: 'Liveness check', tags: ['health'], security: [], responses: { '200': { description: 'OK' } } } };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Finx API',
      version,
      description: 'Accounts, quotes and payouts across payment providers, with safe failover. Amounts are integers in minor units.',
      license: { name: 'ISC', identifier: 'ISC' },
      contact: { name: 'Finx', url: 'https://github.com/bajoski34/finx' },
    },
    servers: [{ url: 'http://localhost:3000', description: 'Local' }],
    tags: [
      { name: 'accounts', description: 'Customer accounts: balances that payouts are paid from' },
      { name: 'quotes', description: 'Fees for a payout, signed so they cannot be changed' },
      { name: 'payouts', description: 'Send money through the best available provider' },
      { name: 'providers', description: 'Configured payout providers' },
      { name: 'webhooks', description: 'Callbacks from providers' },
      { name: 'health', description: 'Liveness' },
    ],
    security: [{ apiKey: [] }],
    components: {
      securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'An API key: fx_<id>_<secret>' } },
      schemas: Object.fromEntries(components.map((c) => [c.$id, toOpenApi(c)])),
    },
    paths,
  };
}
