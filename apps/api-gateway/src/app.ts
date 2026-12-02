import fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { IdempotencyConflictError, IdempotencyMismatchError, IdempotencyService } from '@finxjs/idempotency';
import { PayoutRouter } from '@finxjs/orchestration';
import { WebhookInbox, fastifyWebhooks } from '@finxjs/webhooks';
import { ApiKeyAuthenticator, Principal, Scope, hasScope } from './auth';
import { buildOpenApi } from './openapi';
import { components, routes } from './schemas';
import { ApiError, GatewayService } from './service';

export interface GatewayOptions {
  service: GatewayService;
  auth: ApiKeyAuthenticator;
  router: PayoutRouter;
  idempotency: IdempotencyService;
  /** Mounts POST /webhooks/:provider when given. */
  inbox?: WebhookInbox;
  /** Requests per minute per API key (or per IP without one). Default 600. */
  rateLimitPerMinute?: number;
  logger?: boolean | object;
  /** Trust X-Forwarded-For from your load balancer. */
  trustProxy?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

type RouteName = keyof typeof routes;
type Handler = (req: { body: any; params: any }, principal: Principal) => Promise<{ status: number; body: unknown }>;

export async function createGateway(o: GatewayOptions): Promise<FastifyInstance> {
  const app = fastify({
    logger: o.logger ?? false,
    trustProxy: o.trustProxy ?? false,
    bodyLimit: 100 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, allErrors: false, keywords: ['example'] } },
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(rateLimit, {
    max: o.rateLimitPerMinute ?? 600,
    timeWindow: 60_000,
    // Per API key id (not the secret), else per IP. Unauthenticated floods share one bucket per IP.
    keyGenerator: (req) => /^Bearer fx_([a-z0-9]{8,32})_/.exec(req.headers.authorization ?? '')?.[1] ?? req.ip,
    errorResponseBuilder: (_req, ctx) => ({ statusCode: 429, error: { code: 'rate_limited', message: `Too many requests; retry in ${Math.ceil(ctx.ttl / 1000)}s` } }),
  });
  for (const c of components) app.addSchema(c);

  app.setErrorHandler((err: any, req, reply) => {
    if (err.validation) return reply.code(400).send({ error: { code: 'invalid_request', message: err.message } });
    if (err instanceof ApiError) return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    if (err instanceof IdempotencyConflictError) return reply.code(409).send({ error: { code: 'idempotency_in_progress', message: err.message } });
    if (err instanceof IdempotencyMismatchError) return reply.code(422).send({ error: { code: 'idempotency_key_reused', message: err.message } });
    if (err.statusCode === 429) return reply.code(429).send(err.error ? { error: err.error } : { error: { code: 'rate_limited', message: 'Too many requests' } });
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: { code: err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 'body_too_large' : 'invalid_request', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Something went wrong. It has been logged.' } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'No such route' } }));

  const spec = buildOpenApi();
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/openapi.json', async () => spec);

  const handlers: Record<RouteName, Handler> = {
    createAccount: async (req, p) => ({ status: 201, body: await o.service.openAccount(p.orgId, req.body.id, req.body.currency.toUpperCase()) }),
    getAccount: async (req, p) => ({ status: 200, body: await o.service.balance(p.orgId, req.params.id) }),
    fundAccount: async (req, p) => ({ status: 201, body: await o.service.fund(p.orgId, req.params.id, req.body.amount, req.body.reference) }),
    createQuote: async (req, p) => ({ status: 201, body: o.service.quote(p.orgId, { ...req.body, currency: req.body.currency.toUpperCase() }) }),
    createPayout: async (req, p) => ({ status: 201, body: await o.service.createPayout(p.orgId, req.body) }),
    getPayout: async (req, p) => ({ status: 200, body: await o.service.getPayout(p.orgId, req.params.reference) }),
    listProviders: async () => ({ status: 200, body: { data: o.router.describeRoutes().filter((r) => r.enabled).map(({ provider, currencies }) => ({ provider, currencies })) } }),
  };

  for (const [name, def] of Object.entries(routes) as [RouteName, (typeof routes)[RouteName]][]) {
    const idempotent = 'headers' in def.schema;
    app.route({
      method: def.method,
      url: def.url,
      schema: def.schema as any,
      preValidation: async (req, reply) => {
        // Authenticate before validating, so unauthenticated callers learn nothing about the API.
        const principal = await o.auth.authenticate(req.headers.authorization);
        if (!principal) return reply.code(401).send({ error: { code: 'unauthorized', message: 'Missing or invalid API key' } });
        if (!hasScope(principal, def.scope as Scope)) return reply.code(403).send({ error: { code: 'forbidden', message: `This key lacks the ${def.scope} scope` } });
        req.principal = principal;
      },
      handler: async (req: FastifyRequest<any>, reply: FastifyReply) => {
        const principal = req.principal!;
        if (!idempotent) {
          const r = await handlers[name](req, principal);
          return reply.code(r.status).send(r.body);
        }
        const key = o.idempotency.generateKey(def.method, req.url, canonical(req.body), principal.orgId, req.headers['idempotency-key'] as string);
        const cached = await o.idempotency.checkIdempotency(key);
        if (cached) return reply.code(cached.statusCode).header('idempotent-replayed', 'true').send(cached.body);
        try {
          const r = await handlers[name](req, principal);
          await o.idempotency.storeResponse(key, { statusCode: r.status, headers: {}, body: r.body, createdAt: new Date().toISOString() });
          return reply.code(r.status).send(r.body);
        } catch (e) {
          // A definite client error is the answer for this key; anything else may be retried.
          if (e instanceof ApiError && e.statusCode < 500 && e.statusCode !== 409) {
            await o.idempotency.storeResponse(key, { statusCode: e.statusCode, headers: {}, body: { error: { code: e.code, message: e.message } }, createdAt: new Date().toISOString() });
          } else {
            await o.idempotency.releaseLock(key);
          }
          throw e;
        }
      },
    });
  }

  if (o.inbox) await app.register(fastifyWebhooks(o.inbox), { prefix: '/webhooks' });
  return app;
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const obj = v as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`;
}
