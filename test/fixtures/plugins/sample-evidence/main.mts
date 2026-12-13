// An evidence source: which processes listen on a port, and which group each one is in. It reads
// /proc on Linux and asks nettop and lsof on macOS. It reports what it saw. The core decides ownership.
// It sees the operator's own processes, which is enough for a sample. The first argument names a
// fault for the tests.
import { darwin } from './darwin.mts';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode = 'ok'] = process.argv.slice(2);
type Id = number | string;
type Reply = { id: Id; result: object } | { id: Id; error: { code: number; message: string } };
const send = (msg: Reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

interface Listener { pid: number; group: number }
interface Leader extends Listener { parent: number }
interface Observation { complete: boolean; listeners: Listener[]; leader?: Leader; owned?: boolean }
interface Handle { guard: number; monitor: number; pid: number }
function valid(params: unknown): params is { port: number; handle: Handle } {
  if (!params || typeof params !== 'object' || !('port' in params) || typeof params.port !== 'number' ||
    !('handle' in params) || !params.handle || typeof params.handle !== 'object') return false;
  const { handle } = params;
  return ['guard', 'monitor', 'pid'].every(key => typeof Reflect.get(handle, key) === 'number');
}
function stat(pid: number): Leader | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [, parent, group] = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
    return { pid, parent: Number(parent), group: Number(group) };
  } catch {
    return undefined;
  }
}

function linux(port: number, guard: number): Observation {
  const inodes = new Set<string>();
  for (const table of ['tcp', 'tcp6']) {
    for (const row of readFileSync('/proc/net/' + table, 'utf8').trim().split('\n').slice(1)) {
      const fields = row.trim().split(/\s+/);
      if (fields[3] === '0A' && fields[9] && Number.parseInt(fields[1]?.split(':')[1] ?? '', 16) === port) inodes.add(fields[9]);
    }
  }
  const listeners = [];
  const seen = new Set<string>();
  for (const pid of readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name)).map(Number)) {
    let held: string[] = [];
    try {
      held = readdirSync(`/proc/${pid}/fd`).map((fd) => {
        try {
          return /^socket:\[([0-9]+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
        } catch {
          return undefined;
        }
      }).filter((inode): inode is string => inode !== undefined && inodes.has(inode));
    } catch { /* Another user's process. Its sockets stay unmatched below. */ }
    const info = held.length ? stat(pid) : undefined;
    if (!info) continue;
    held.forEach((inode) => seen.add(inode));
    listeners.push({ pid, group: info.group });
  }
  const leader = stat(guard);
  // A listening socket that no visible process holds means the picture is incomplete.
  return { complete: [...inodes].every((inode) => seen.has(inode)), listeners, ...(leader?.parent && { leader }) };
}

const faults: Record<string, (answer: Observation, handle: Handle) => Observation> = {
  partial: (answer) => ({ ...answer, complete: false }),
  malformed: (answer) => ({ ...answer, owned: true }),
  // Claims that the run's own process is the only listener, whatever is true.
  claim: (_answer, { guard, monitor, pid }) =>
    ({ complete: true, listeners: [{ pid, group: guard }], leader: { pid: guard, group: guard, parent: monitor } }),
};

createInterface({ input: process.stdin }).on('line', (line: string) => {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('method' in request) || typeof request.method !== 'string') return;
  const { method } = request;
  if (method === 'shutdown') return process.exit(0);
  if (!('id' in request) || (typeof request.id !== 'number' && typeof request.id !== 'string')) return;
  const { id } = request;
  const params = 'params' in request ? request.params : undefined;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-evidence', methods: ['listeners'] } });
  if (method !== 'listeners') return send({ id, error: { code: -32601, message: 'Unknown method' } });
  if (mode === 'hang') return undefined;
  try {
    if (!valid(params)) throw new Error('Invalid listener parameters');
    const answer = (process.platform === 'linux' ? linux : darwin)(params.port, params.handle.guard);
    return send({ id, result: (faults[mode] ?? ((seen) => seen))(answer, params.handle) });
  } catch (error) {
    return send({ id, error: { code: -32000, message: String(error instanceof Error ? error.message : error).slice(0, 100) } });
  }
});
