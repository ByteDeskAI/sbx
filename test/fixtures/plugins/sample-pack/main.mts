// A recipe pack: data for two images. The first argument names a fault for the tests.
import { createInterface } from 'node:readline';

const [mode = 'ok'] = process.argv.slice(2);
type Id = number | string;
type Reply = { id: Id; result: object } | { id: Id; error: { code: number; message: string } };
const send = (msg: Reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const recipe = (image: string, fields: object = {}) => ({ apiVersion: 'recipe/v1alpha1', image, generated: [], ...fields });
const recipes = [
  recipe('valkey', { ports: [{ target: 6379, protocol: 'tcp' }] }),
  recipe('postgres', { generated: [{ key: 'POSTGRES_PASSWORD', bytes: 16, encoding: 'hex' }], seeder: 'postgres' }),
];
const faults: Record<string, () => object[]> = {
  many: () => Array.from({ length: 65 }, (_, i) => recipe('image' + i)),
  huge: () => [recipe('valkey', { connection: Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['k' + i, 'x'.repeat(1000)])) })],
  command: () => [recipe('valkey', { command: ['sh', '-c', 'id'] })],
  file: () => [recipe('valkey', { file: '.sbx/recipes/valkey.yaml' })],
};

createInterface({ input: process.stdin }).on('line', (line: string) => {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('method' in request) || typeof request.method !== 'string') return;
  const { method } = request;
  if (method === 'shutdown') return process.exit(0);
  if (!('id' in request) || (typeof request.id !== 'number' && typeof request.id !== 'string')) return;
  const { id } = request;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-pack', methods: ['recipes'] } });
  if (method === 'recipes') return send({ id, result: { recipes: (faults[mode] ?? (() => recipes))() } });
  return send({ id, error: { code: -32601, message: 'Unknown method' } });
});
