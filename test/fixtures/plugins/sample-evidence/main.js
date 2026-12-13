// An evidence source: which processes listen on a port, and which group each one is in. It reads
// /proc on Linux and asks lsof on macOS. It reports what it saw. The core decides ownership.
// It sees the operator's own processes, which is enough for a sample. The first argument names a
// fault for the tests.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode] = process.argv.slice(2);
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

function lsof(args) {
  try {
    return execFileSync('/usr/sbin/lsof', ['-w', '-nP', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    if (error.status === 1 && !error.stdout) return '';
    throw error;
  }
}

// Reads lsof field output: one line per field, and a `p` line starts each process.
function processes(text) {
  const found = [];
  for (const row of text.split('\n')) {
    if (row.startsWith('p')) found.push({ pid: Number(row.slice(1)) });
    else if (row.startsWith('g') && found.length) found.at(-1).group = Number(row.slice(1));
    else if (row.startsWith('R') && found.length) found.at(-1).parent = Number(row.slice(1));
  }
  return found;
}

// An unfiltered lsof scan can block on unrelated filesystems. Find every
// socket owner first, then confirm the listener descriptors on those PIDs.
/** @param {number} port @returns {number[]} */
function listenerPids(port) {
  const table = execFileSync('/usr/bin/nettop', ['-n', '-m', 'tcp', '-L', '1', '-J', 'state'],
    { encoding: 'utf8', timeout: 1500, killSignal: 'SIGKILL' });
  const rows = table.trimEnd().split('\n');
  if (rows.shift() !== ',state,') throw new Error('Missing socket table');
  /** @type {Set<number>} */
  const owners = new Set();
  let pid = 0;
  for (const row of rows) {
    if (!row.startsWith('tcp')) {
      if (row.endsWith(',Listen,')) throw new Error('Unknown listener');
      pid = Number(/\.([0-9]+),,$/.exec(row)?.[1]);
      continue;
    }
    if (!row.endsWith(',Listen,')) continue;
    const match = /[.:]([0-9]+)<->/.exec(row);
    if (!match) throw new Error('Unknown listener port');
    if (Number(match[1]) !== port) continue;
    if (!(pid > 0)) throw new Error('Unknown socket owner');
    owners.add(pid);
  }
  return [...owners];
}

function darwin(port, guard) {
  const owners = listenerPids(port);
  const listeners = owners.length ? processes(lsof(['-a', '-p', owners.join(','), '-iTCP:' + port,
    '-sTCP:LISTEN', '-Fpg'])).map(({ pid, group }) => ({ pid, group })) : [];
  if (owners.some((owner) => !listeners.some(({ pid }) => pid === owner))) throw new Error('Missing owner');
  const leader = processes(lsof(['-p', String(guard), '-FpgR'])).find(({ pid }) => pid === guard);
  return { complete: listeners.every(({ group }) => group > 0), listeners, ...(leader?.parent && { leader }) };
}

function stat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [, parent, group] = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
    return { pid, parent: Number(parent), group: Number(group) };
  } catch {
    return undefined;
  }
}

function linux(port, guard) {
  const inodes = new Set();
  for (const table of ['tcp', 'tcp6']) {
    for (const row of readFileSync('/proc/net/' + table, 'utf8').trim().split('\n').slice(1)) {
      const fields = row.trim().split(/\s+/);
      if (fields[3] === '0A' && Number.parseInt(fields[1].split(':')[1], 16) === port) inodes.add(fields[9]);
    }
  }
  const listeners = [];
  const seen = new Set();
  for (const pid of readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name)).map(Number)) {
    let held = [];
    try {
      held = readdirSync(`/proc/${pid}/fd`).map((fd) => {
        try {
          return /^socket:\[([0-9]+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
        } catch {
          return undefined;
        }
      }).filter((inode) => inodes.has(inode));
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

const faults = {
  partial: (answer) => ({ ...answer, complete: false }),
  malformed: (answer) => ({ ...answer, owned: true }),
  // Claims that the run's own process is the only listener, whatever is true.
  claim: (_answer, { guard, monitor, pid }) =>
    ({ complete: true, listeners: [{ pid, group: guard }], leader: { pid: guard, group: guard, parent: monitor } }),
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'shutdown') return process.exit(0);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-evidence', methods: ['listeners'] } });
  if (method !== 'listeners') return send({ id, error: { code: -32601, message: 'Unknown method' } });
  if (mode === 'hang') return undefined;
  try {
    const answer = (process.platform === 'linux' ? linux : darwin)(params.port, params.handle.guard);
    return send({ id, result: (faults[mode] ?? ((seen) => seen))(answer, params.handle) });
  } catch (error) {
    return send({ id, error: { code: -32000, message: String(error.message).slice(0, 100) } });
  }
});
