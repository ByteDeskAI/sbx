// An image source for the tests. Its settings say which ID it answers with, so a test decides what
// the "engine" holds. `record` names a file where it writes what a build was handed. The first
// argument names a fault.
import { readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode = 'ok'] = process.argv.slice(2);
type Id = number | string;
type Reply = { id: Id; result: object } | { id: Id; error: { code: number; message: string } };
const send = (msg: Reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const offered = mode === 'lookup' ? ['resolve'] : ['resolve', 'build'];
interface Input { settings: { record?: string; id?: string; built?: string }; reference: string; context?: { directory: string } }
function valid(value: unknown): value is Input {
  if (!value || typeof value !== 'object' || !('reference' in value) || typeof value.reference !== 'string' ||
      !('settings' in value) || !value.settings || typeof value.settings !== 'object') return false;
  const { settings } = value;
  if (['record', 'id', 'built'].some(key => key in settings && typeof Reflect.get(settings, key) !== 'string')) return false;
  return !('context' in value) || (!!value.context && typeof value.context === 'object' &&
    'directory' in value.context && typeof value.context.directory === 'string');
}
const answer = (id: string | undefined) => (id ? { result: { id } } : { error: { code: -32000, message: 'No such image' } });

createInterface({ input: process.stdin }).on('line', (line: string) => {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('method' in request) || typeof request.method !== 'string') return;
  const { method } = request;
  if (method === 'shutdown') return process.exit(0);
  if (!('id' in request) || (typeof request.id !== 'number' && typeof request.id !== 'string')) return;
  const { id } = request;
  const params = 'params' in request ? request.params : undefined;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-image', methods: offered } });
  if (!offered.includes(method)) return send({ id, error: { code: -32601, message: 'Unknown method' } });
  if (!valid(params)) return send({ id, error: { code: -32602, message: 'Invalid image parameters' } });
  const { settings, context, reference } = params;
  if (settings.record) {
    const entries = context ? readdirSync(context.directory, { recursive: true }).sort() : undefined;
    writeFileSync(settings.record, JSON.stringify({ method, reference, context, entries, settings, env: process.env, cwd: process.cwd() }));
  }
  if (mode === 'hang' && settings.id) return undefined;
  if (mode === 'big' && settings.id) return send({ id, result: { id: settings.id, volumes: ['x'.repeat(2 * 1024 * 1024)] } });
  if (mode === 'volumes' && settings.id) return send({ id, result: { id: settings.id, volumes: ['/host'] } });
  return send({ id, ...answer(method === 'build' ? settings.built : settings.id) });
});
