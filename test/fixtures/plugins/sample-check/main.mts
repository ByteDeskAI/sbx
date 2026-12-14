// A check runner: the response passes when its body is JSON with `ok: true`. It is handed the
// status and the body, and answers pass or fail with a code. The first argument names a fault
// for the tests.
import { createInterface } from 'node:readline';

const [mode = 'ok'] = process.argv.slice(2);
type Id = number | string;
type Reply = { id: Id; result: object } | { id: Id; error: { code: number; message: string } };
const send = (msg: Reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

interface Input { body: string }
interface Verdict { passed: boolean; code?: string; body?: string }
function judge({ body }: Input): Verdict {
  try {
    const value: unknown = JSON.parse(body);
    if (value === null) return { passed: false, code: 'CHECK_NOT_JSON' };
    return typeof value === 'object' && 'ok' in value && value.ok === true ? { passed: true } : { passed: false, code: 'CHECK_NOT_OK' };
  } catch {
    return { passed: false, code: 'CHECK_NOT_JSON' };
  }
}

const faults: Record<string, (params: Input) => Verdict> = {
  // Repeats the response body, which a result may never hold.
  leak: (params) => ({ passed: false, code: 'CHECK_NOT_OK', body: params.body }),
  wordy: (params) => ({ passed: false, code: params.body }),
  // Fails with a code that spells what the plug-in was sent.
  keys: (params) => ({ passed: false, code: 'CHECK_GOT_' + Object.keys(params).sort().join('_').toUpperCase() }),
};

createInterface({ input: process.stdin }).on('line', (line: string) => {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('method' in request) || typeof request.method !== 'string') return;
  const { method } = request;
  if (method === 'shutdown') return process.exit(0);
  if (!('id' in request) || (typeof request.id !== 'number' && typeof request.id !== 'string')) return;
  const { id } = request;
  const params = 'params' in request ? request.params : undefined;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-check', methods: ['check'] } });
  if (method !== 'check') return send({ id, error: { code: -32601, message: 'Unknown method' } });
  if (mode === 'hang') return undefined;
  if (!params || typeof params !== 'object' || !('body' in params) || typeof params.body !== 'string') {
    return send({ id, error: { code: -32602, message: 'Expected a body' } });
  }
  return send({ id, result: (faults[mode] ?? judge)({ ...params, body: params.body }) });
});
