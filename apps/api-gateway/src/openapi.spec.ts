import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildOpenApi } from './openapi';
import { routes } from './schemas';

const file = path.join(__dirname, '../../../packages/contracts/openapi.json');

it('the committed OpenAPI document matches the code (UPDATE_OPENAPI=1 to regenerate)', () => {
  const spec = JSON.stringify(buildOpenApi(), null, 2) + '\n';
  if (process.env['UPDATE_OPENAPI'] === '1') fs.writeFileSync(file, spec);
  expect(fs.readFileSync(file, 'utf8')).toBe(spec);
});

it('documents every route with its scope and an error schema', () => {
  const spec = buildOpenApi() as any;
  for (const def of Object.values(routes)) {
    const op = spec.paths[def.url.replace(/:([a-z_]+)/g, '{$1}')][def.method.toLowerCase()];
    expect(op['x-finx-scope']).toBe(def.scope);
    expect(op.responses['401'].content['application/json'].schema.$ref).toBe('#/components/schemas/Error');
  }
  expect(JSON.stringify(spec)).not.toMatch(/"\w+#"/); // no Fastify-style refs left
});
