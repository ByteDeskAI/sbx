import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { opendir, readlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { endianness } from 'node:os';
import { promisify } from 'node:util';
import { createRegistry } from '../providers/registry.ts';

export const ownershipCode = 'ENDPOINT_OWNERSHIP';
const exec = promisify(execFile);
const maxTableBytes = 4 * 1024 * 1024;
const maxEntries = 32_768;
const maxListeners = 256;
const unavailable = () => new Error('Incomplete listener ownership evidence.');
const vanished = (error) => ['ENOENT', 'ESRCH'].includes(error.code);
const positiveId = /^[1-9][0-9]*$/;

async function collect(path, limit, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    size += chunk.length;
    if (size > limit) throw unavailable();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function procAddress(address) {
  const bytes = Buffer.from(address, 'hex');
  if (endianness() === 'LE') bytes.swap32();
  return bytes.toString('hex');
}

export function linuxListenerInodes(table, port, ipv6) {
  const rows = table.trim().split('\n');
  if (!/^sl\s+local_address\s+(?:rem_address|remote_address)\s+st\b/.test(rows.shift())) throw unavailable();
  const addressLength = ipv6 ? 32 : 8;
  const inodes = [];
  for (const row of rows) {
    const fields = row.trim().split(/\s+/);
    const [address, hexPort] = fields[1]?.split(':') ?? [];
    if (address?.length !== addressLength || !/^[0-9a-f]+$/i.test(address) ||
        !/^[0-9a-f]{4}$/i.test(hexPort) || !/^[0-9a-f]{2}$/i.test(fields[3])) throw unavailable();
    if (fields[3] !== '0A' || Number.parseInt(hexPort, 16) !== port) continue;
    const local = procAddress(address);
    // The table does not show IPV6_V6ONLY. Count IPv6 wildcards conservatively.
    if (ipv6 ? !['00000000000000000000000000000000', '00000000000000000000ffff7f000001',
      '00000000000000000000ffff00000000'].includes(local) : !['00000000', '7f000001'].includes(local)) continue;
    if (!positiveId.test(fields[9]) || inodes.length >= maxListeners) throw unavailable();
    inodes.push(fields[9]);
  }
  return inodes;
}

async function linuxProcess(directory, pid, signal) {
  const stat = await collect(directory + '/' + pid + '/stat', 4096, signal).catch((error) => {
    if (!vanished(error) && !['EACCES', 'EPERM'].includes(error.code)) throw error;
  });
  if (!stat) return;
  // comm can contain spaces and parentheses. The fields after the last ')' are fixed.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  const [state, parent, group, session] = fields;
  const start = fields[19];
  if (!/^\d+$/.test(start) || !stat.startsWith(pid + ' (')) throw unavailable();
  return { state, parent: Number(parent), group: Number(group), session: Number(session), start };
}

async function linuxDescriptors(path, pending, signal) {
  const found = [];
  try {
    let count = 0;
    for await (const entry of await opendir(path)) {
      if (++count > maxEntries) throw unavailable();
      signal.throwIfAborted();
      const target = await readlink(path + '/' + entry.name).catch((error) => {
        if (!vanished(error)) throw error;
      });
      const inode = /^socket:\[([0-9]+)\]$/.exec(target)?.[1];
      if (pending.has(inode)) found.push(inode);
    }
  } catch (error) {
    if (!vanished(error)) throw error;
  }
  return found;
}

export async function linuxOwnership(handle, port, signal, candidates, directory = '/proc') {
  const tables = await Promise.all(['tcp', 'tcp6'].map((name) =>
    collect(directory + '/net/' + name, maxTableBytes, signal)));
  const sockets = new Set(tables.flatMap((table, i) => linuxListenerInodes(table, port, i === 1)));
  if (!sockets.size) return false;
  const { guard, monitor, pid } = handle;
  const leader = await linuxProcess(directory, guard, signal);
  if (!leader || leader.parent !== monitor || leader.group !== guard || leader.session !== guard ||
      leader.state === 'Z') throw unavailable();

  const checked = new Set();
  const owners = new Set();
  const member = (info) => info?.group === guard && info.session === guard && info.state !== 'Z';
  async function check(candidate) {
    if (checked.has(candidate)) return;
    checked.add(candidate);
    const info = await linuxProcess(directory, candidate, signal);
    if (!member(info)) return;
    const found = await linuxDescriptors(directory + '/' + candidate + '/fd', sockets, signal);
    if (!found.length) return;
    const after = await linuxProcess(directory, candidate, signal);
    if (!member(after) || info.start !== after.start) return;
    found.forEach((inode) => sockets.delete(inode));
    owners.add(candidate);
  }
  for (const candidate of [pid, ...candidates]) {
    await check(candidate);
    if (!sockets.size) break;
  }
  if (sockets.size) {
    let count = 0;
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      if (!positiveId.test(entry.name)) continue;
      if (++count > maxEntries) throw unavailable();
      await check(Number(entry.name));
      if (!sockets.size) break;
    }
  }
  const after = await linuxProcess(directory, guard, signal);
  if (!member(after) || after.parent !== monitor || leader.start !== after.start) throw unavailable();
  candidates.clear();
  owners.forEach((owner) => candidates.add(owner));
  return sockets.size === 0;
}

function couldAccept(address) {
  if (['*', '0.0.0.0', '127.0.0.1'].includes(address)) return true;
  const host = address.replace(/^\[|\]$/g, '').split('%')[0];
  if (isIP(host) !== 6) {
    if (isIP(host) !== 4) throw unavailable();
    return false;
  }
  return ['[::]', '[::ffff:7f00:1]', '[::ffff:0:0]'].includes(new URL('http://[' + host + ']').hostname);
}

// Read every socket row, including multiple entries for the same address and port.
export function darwinListenerPids(table, port) {
  const rows = table.trimEnd().split('\n');
  if (rows.shift() !== ',state,') throw unavailable();
  const owners = [];
  let pid;
  for (const row of rows) {
    if (!/^tcp(?:4|6|46)? /.test(row)) {
      if (row.endsWith(',Listen,')) throw unavailable();
      const processRow = /\.([0-9]+),,$/.exec(row);
      pid = processRow ? Number(processRow[1]) : undefined;
      continue;
    }
    if (!row.endsWith(',Listen,')) continue;
    const socket = /^tcp(?:4|6|46)? (.+)[.:]([0-9]+)<->/.exec(row);
    if (!socket) throw unavailable();
    if (Number(socket[2]) !== port || !couldAccept(socket[1])) continue;
    if (pid === undefined || owners.length >= maxListeners) throw unavailable();
    owners.push(pid);
  }
  return owners;
}

async function systemTool(path, args, signal) {
  const { stdout, stderr } = await exec(path, args, {
    encoding: 'utf8', env: { LC_ALL: 'C' }, signal, timeout: 1500,
    maxBuffer: maxTableBytes, killSignal: 'SIGKILL',
  });
  if (stderr) throw unavailable();
  return stdout;
}

async function darwinOwnership({ guard, monitor }, port, signal) {
  const table = await systemTool('/usr/bin/nettop', ['-n', '-m', 'tcp', '-L', '1', '-J', 'state'], signal);
  const listeners = darwinListenerPids(table, port);
  if (!listeners.length || listeners.includes(0)) return false;
  // nettop supplies the system-wide socket list. lsof independently confirms
  // that the attributed processes hold listening descriptors in the live guarded group.
  const owners = [...new Set(listeners)];
  const [files, leader] = await Promise.all([
    systemTool('/usr/sbin/lsof', ['-w', '-nP', '-a', '-p', owners.join(','), '-iTCP:' + port, '-sTCP:LISTEN', '-Fpgn'], signal),
    systemTool('/usr/sbin/lsof', ['-w', '-nP', '-p', String(guard), '-FpRg'], signal),
  ]);
  const fields = new Set(leader.trim().split('\n'));
  if (!fields.has('p' + guard) || !fields.has('g' + guard) || !fields.has('R' + monitor)) throw unavailable();
  const holders = new Set();
  let pid;
  let group;
  for (const row of files.trim().split('\n')) {
    if (/^p[0-9]+$/.test(row)) {
      pid = Number(row.slice(1));
      group = undefined;
    } else if (/^g[0-9]+$/.test(row)) {
      group = Number(row.slice(1));
    } else if (row.startsWith('n')) {
      const socket = /^n(.+):([0-9]+)$/.exec(row);
      if (!socket || pid === undefined || group === undefined) throw unavailable();
      if (group === guard && Number(socket[2]) === port && couldAccept(socket[1])) holders.add(pid);
    }
  }
  return owners.every((owner) => holders.has(owner));
}

/**
 * The evidence port: proof that a listening port belongs to the run's own process group.
 * Each source answers for one platform. `listenerOwned(handle, port, signal, candidates)` returns
 * true only when every listener on the port is held by the run's group. A source never signals a
 * process, and what it observes never chooses what to stop.
 */
/** @type {import('../providers/registry.ts').Registry<{type:string,listenerOwned:typeof linuxOwnership}>} */
export const evidenceSources = createRegistry('evidence', ['listenerOwned']);
evidenceSources.register({ type: 'linux', listenerOwned: linuxOwnership });
evidenceSources.register({ type: 'darwin', listenerOwned: darwinOwnership });

// Other platforms keep the earlier fallback. Doctor reports them as unsupported before a run.
export function evidenceSource(platform = process.platform) {
  return evidenceSources.get(platform === 'linux' ? 'linux' : 'darwin').listenerOwned;
}

// A lookup starts system tools or walks procfs, which is too slow to repeat for every request.
// `maxAge` lets a caller accept a success observed that recently. Without it the observation is new.
export function listenerVerifier(read = evidenceSource(), now = () => performance.now()) {
  const inFlight = new WeakMap();
  const candidates = new WeakMap();
  const confirmed = new WeakMap();
  return function verify(child, port, signal, maxAge = 0) {
    if (signal.aborted || child.closed || child.result || !child.guard) return Promise.resolve(false);
    const last = confirmed.get(child);
    if (last?.port === port && now() - last.at < maxAge) return Promise.resolve(true);
    if (!inFlight.has(child)) {
      const { guard, pid, identity: { pid: monitor } } = child;
      if (!candidates.has(child)) candidates.set(child, new Set());
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
      // Concurrent callers share one lookup. Its age counts from when it started.
      const at = now();
      inFlight.set(child, Promise.resolve()
        .then(() => read({ guard, monitor, pid }, port, attempt, candidates.get(child)))
        .then((owned) => {
          const verified = !attempt.aborted && !child.closed && !child.result && owned === true;
          if (verified) confirmed.set(child, { port, at });
          else confirmed.delete(child);
          return verified;
        }, (error) => {
          confirmed.delete(child);
          throw error;
        })
        .finally(() => inFlight.delete(child)));
    }
    return inFlight.get(child);
  };
}
