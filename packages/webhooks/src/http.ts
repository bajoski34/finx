import { WebhookHeaders } from '@finxjs/core-domain';
import { ReceiveResult, WebhookInbox } from './inbox';

const STATUS: Record<ReceiveResult['status'], number> = {
  accepted: 200,
  duplicate: 200, // tell the provider to stop retrying: we already have it
  rejected: 401,
  unknown_provider: 404,
  invalid_payload: 400,
  too_large: 413,
};

/** Framework-neutral: turn a webhook request into a status code and a small JSON body. */
export async function handleWebhook(
  inbox: WebhookInbox,
  provider: string,
  request: { rawBody: string | Buffer; headers: WebhookHeaders },
): Promise<{ statusCode: number; body: { status: ReceiveResult['status'] } }> {
  const result = await inbox.receive({ provider, rawBody: request.rawBody, headers: request.headers });
  // Only the outcome goes back: never echo the payload or say why a signature failed.
  return { statusCode: STATUS[result.status], body: { status: result.status } };
}

/** For fetch-style runtimes: Next.js route handlers, Hono, Bun, Deno, Cloudflare Workers. */
export async function handleFetchWebhook(inbox: WebhookInbox, provider: string, request: Request): Promise<Response> {
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => (headers[k] = v));
  const { statusCode, body } = await handleWebhook(inbox, provider, { rawBody: await request.text(), headers });
  return new Response(JSON.stringify(body), { status: statusCode, headers: { 'content-type': 'application/json' } });
}

/**
 * Express handler. Mount it behind `express.raw({ type: '*\/*' })` so the body arrives untouched:
 *   app.post('/webhooks/:provider', express.raw({ type: '*\/*' }), expressWebhookHandler(inbox));
 */
export function expressWebhookHandler(inbox: WebhookInbox, options: { providerParam?: string } = {}) {
  return async (req: any, res: any, next?: (e?: unknown) => void) => {
    try {
      if (!Buffer.isBuffer(req.body) && typeof req.body !== 'string') {
        // A parsed body can't be verified: re-serialised JSON differs from what was signed.
        res.status(500).json({ status: 'misconfigured', hint: 'mount express.raw() before this handler' });
        return;
      }
      const { statusCode, body } = await handleWebhook(inbox, req.params?.[options.providerParam ?? 'provider'], { rawBody: req.body, headers: req.headers });
      res.status(statusCode).json(body);
    } catch (e) {
      if (next) next(e);
      else res.status(500).json({ status: 'error' });
    }
  };
}

/**
 * Fastify plugin. Registers POST `${prefix}/:provider` and reads JSON bodies as raw buffers,
 * in its own encapsulated scope so the rest of your app keeps normal JSON parsing.
 *   await app.register(fastifyWebhooks(inbox), { prefix: '/webhooks' });
 */
export function fastifyWebhooks(inbox: WebhookInbox) {
  return async function plugin(app: any) {
    app.removeAllContentTypeParsers?.();
    app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req: unknown, body: Buffer, done: (e: Error | null, b?: Buffer) => void) => done(null, body));
    app.post('/:provider', async (req: any, reply: any) => {
      const { statusCode, body } = await handleWebhook(inbox, req.params.provider, { rawBody: req.body ?? '', headers: req.headers });
      reply.code(statusCode).send(body);
    });
  };
}
