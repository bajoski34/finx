import { createGateway } from './app';
import { createApiKey, Scope } from './auth';
import { buildFromEnv } from './config';

async function keygen(args: string[]) {
  const [orgId, scopes = '*'] = args;
  if (!orgId) {
    console.error('usage: main.js keygen <orgId> [scope,scope,...]');
    process.exit(2);
  }
  const { token, record } = await createApiKey(orgId, scopes.split(',') as Scope[]);
  console.log(`API key (shown once, give it to ${orgId}):\n  ${token}\n\nAdd this record to FINX_API_KEYS:\n  ${JSON.stringify(record)}`);
}

async function serve() {
  const built = await buildFromEnv(process.env);
  const app = await createGateway(built.options);
  if (built.storage === 'memory') app.log.warn('using in-memory storage: everything is lost on restart. Set DATABASE_URL.');
  const stopWorkers = process.env['FINX_WORKERS'] === 'false' ? async () => undefined : built.startWorkers();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await stopWorkers();
    await built.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: Number(process.env['PORT'] ?? 3000), host: process.env['HOST'] ?? '0.0.0.0' });
}

const [command, ...rest] = process.argv.slice(2);
(command === 'keygen' ? keygen(rest) : serve()).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
