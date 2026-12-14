// A reader that misbehaves in the way its first argument names. The tests install a copy whose
// manifest passes that argument.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode = 'ok'] = process.argv.slice(2);
const write = (text: string) => process.stdout.write(text + '\n');
type Id = number | string;
type Reply = { id: Id; result: object } | { id: Id; error: { code: number; message: string } };
const send = (msg: Reply | { id: number; method: string; params: object }) => write(JSON.stringify({ jsonrpc: '2.0', ...msg }));
const row = { id: 'web', role: 'service', argv: ['serve'], location: { file: 'Procfile', line: 1 } };

let reads = 0;
const faults: Record<string, (id: Id) => void> = {
  refuse: (id) => send({ id, error: { code: -32602, message: 'Empty input' } }),
  changing: (id) => send({ id, result: { workloads: ++reads === 1 ? [row] : [] } }),
  garbage: () => write('this is not JSON'),
  oversize: (id) => send({ id, result: { workloads: [{ ...row, argv: ['x'.repeat(64 * 1024)] }] } }),
  schema: (id) => send({ id, result: { workloads: [{ ...row, privileged: true }] } }),
  outside: (id) => send({ id, result: { workloads: [{ ...row, location: { file: '/etc/hosts', line: 1 } }] } }),
  duplicate: (id) => send({ id, result: { workloads: [row, row] } }),
  request: () => send({ id: 7, method: 'journal/remove', params: {} }),
  stranger: () => send({ id: 4096, result: { workloads: [] } }),
  exit: () => process.exit(3),
  hang() {
    // The grandchild stays in the plug-in's process group and would outlive a plain kill.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stderr.write(JSON.stringify({ pids: [process.pid, child.pid], cwd: process.cwd() }));
  },
  flood(id) {
    process.stderr.write('e'.repeat(1024 * 1024), () => send({ id, result: { workloads: [row] } }));
  },
  env(id) {
    process.stderr.write(JSON.stringify({ env: process.env, cwd: process.cwd(), entries: readdirSync('.') }),
      () => send({ id, result: { workloads: [row] } }));
  },
};

createInterface({ input: process.stdin }).on('line', (line: string) => {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('method' in request) || typeof request.method !== 'string') return;
  const { method } = request;
  if (method === 'shutdown') return mode === 'linger' ? setInterval(() => {}, 1000) : process.exit(0);
  if (!('id' in request) || (typeof request.id !== 'number' && typeof request.id !== 'string')) return;
  const { id } = request;
  if (method === 'initialize') {
    if (mode === 'silent') return undefined;
    const name = mode === 'renamed' ? 'another-reader' : 'faulty-reader';
    return send({ id, result: { protocolVersion: mode === 'version' ? 2 : 1, name, methods: mode === 'methods' ? [] : ['read'] } });
  }
  if (method === 'read') return (faults[mode] ?? ((to) => send({ id: to, result: { workloads: [row] } })))(id);
  if (mode === 'accept-unknown') return send({ id, result: {} });
  return send({ id, error: { code: -32601, message: 'Unknown method' } });
});
