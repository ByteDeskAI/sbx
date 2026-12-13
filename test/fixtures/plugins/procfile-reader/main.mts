// plugins/procfile-reader/main.mts
import { createInterface } from 'node:readline';

type Id = number | string;
interface Request { id: Id; method: string; params?: unknown }
interface Workload { id: string; role: 'service'; argv: string[]; location: { file: 'Procfile'; line: number } }
interface Init { protocolVersion: 1; name: 'procfile-reader'; methods: ['read'] }
type Reply = { id: Id; result: Init | { workloads: Workload[] } } | { id: Id; error: { code: number; message: string } };
function send(msg: Reply): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}
function request(value: unknown): value is Request {
  return !!value && typeof value === 'object' && 'jsonrpc' in value && value.jsonrpc === '2.0' &&
    'id' in value && (typeof value.id === 'number' || typeof value.id === 'string') &&
    'method' in value && typeof value.method === 'string';
}

createInterface({ input: process.stdin }).on('line', (line: string): void => {
  const message: unknown = JSON.parse(line);
  if (!request(message)) return;
  const { id, method, params } = message;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: 1, name: 'procfile-reader', methods: ['read'] } });
  }
  if (method === 'read') {
    if (!params || typeof params !== 'object' || !('files' in params) || !params.files ||
      typeof params.files !== 'object' || !('Procfile' in params.files) || typeof params.files.Procfile !== 'string') {
      return send({ id, error: { code: -32602, message: 'Expected Procfile text' } });
    }
    const workloads = params.files.Procfile.split('\n').filter(Boolean).map((row, i): Workload => {
      const [name = '', ...rest] = row.split(':');
      return { id: name.trim(), role: 'service', argv: rest.join(':').trim().split(/\s+/),
        location: { file: 'Procfile', line: i + 1 } };
    });
    return send({ id, result: { workloads } });
  }
  send({ id, error: { code: -32601, message: 'Unknown method' } });
});
