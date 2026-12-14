import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { opendir, readlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { endianness } from 'node:os';
import { promisify } from 'node:util';
import { createRegistry, type Registry } from '../providers/registry.ts';

export const ownershipCode = 'ENDPOINT_OWNERSHIP';
const exec = promisify(execFile);
const maxTableBytes = 4 * 1024 * 1024;
const maxEntries = 32_768;
const maxListeners = 256;
const unavailable = () => new Error('Incomplete listener ownership evidence.');
const codeOf = (error: unknown): string =>
  error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
const vanished = (error: unknown): boolean => ['ENOENT', 'ESRCH'].includes(codeOf(error));
interface ProcessInfo { state: string; parent: number; group: number; session: number; start: string }
interface Handle { guard: number; monitor: number; pid: number }
interface Child {
  closed: boolean;
  result?: object;
  guard?: number;
  pid?: number;
  identity: { pid: number };
}
export type Reader = (handle: Handle, port: number, signal: AbortSignal, candidates: Set<number>) => Promise<boolean>;
interface Source { type: string; listenerOwned: Reader }
export type Verifier = (child: Child, port: number, signal: AbortSignal, maxAge?: number) => Promise<boolean>;
const positiveId = /^[1-9][0-9]*$/;

async function collect(path: string, limit: number, signal: AbortSignal): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    if (!Buffer.isBuffer(chunk)) throw unavailable();
    size += chunk.length;
    if (size > limit) throw unavailable();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function procAddress(address: string): string {
  const bytes = Buffer.from(address, 'hex');
  if (endianness() === 'LE') bytes.swap32();
  return bytes.toString('hex');
}

export function linuxListenerInodes(table: string, port: number, ipv6: boolean): string[] {
  const rows = table.trim().split('\n');
  if (!/^sl\s+local_address\s+(?:rem_address|remote_address)\s+st\b/.test(rows.shift() ?? '')) throw unavailable();
  const addressLength = ipv6 ? 32 : 8;
  const inodes = [];
  for (const row of rows) {
    const fields = row.trim().split(/\s+/);
    const [address, hexPort] = fields[1]?.split(':') ?? [];
    if (!hexPort || !fields[3] || address?.length !== addressLength || !/^[0-9a-f]+$/i.test(address) ||
        !/^[0-9a-f]{4}$/i.test(hexPort) || !/^[0-9a-f]{2}$/i.test(fields[3])) throw unavailable();
    if (fields[3] !== '0A' || Number.parseInt(hexPort, 16) !== port) continue;
    const local = procAddress(address);
    // The table does not show IPV6_V6ONLY. Count IPv6 wildcards conservatively.
    if (ipv6 ? !['00000000000000000000000000000000', '00000000000000000000ffff7f000001',
      '00000000000000000000ffff00000000'].includes(local) : !['00000000', '7f000001'].includes(local)) continue;
    if (!fields[9] || !positiveId.test(fields[9]) || inodes.length >= maxListeners) throw unavailable();
    inodes.push(fields[9]);
  }
  return inodes;
}

async function linuxProcess(directory: string, pid: number, signal: AbortSignal): Promise<ProcessInfo | undefined> {
  const stat = await collect(directory + '/' + pid + '/stat', 4096, signal).catch((error: unknown) => {
    if (!vanished(error) && !['EACCES', 'EPERM'].includes(codeOf(error))) throw error;
  });
  if (!stat) return;
  // comm can contain spaces and parentheses. The fields after the last ')' are fixed.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  const [state, parent, group, session] = fields;
  const start = fields[19];
  if (!state || !start || !/^\d+$/.test(start) || !stat.startsWith(pid + ' (')) throw unavailable();
  return { state, parent: Number(parent), group: Number(group), session: Number(session), start };
}

async function linuxDescriptors(path: string, pending: Set<string>, signal: AbortSignal): Promise<string[]> {
  const found = [];
  try {
    let count = 0;
    for await (const entry of await opendir(path)) {
      if (++count > maxEntries) throw unavailable();
      signal.throwIfAborted();
      const target = await readlink(path + '/' + entry.name).catch((error: unknown) => {
        if (!vanished(error)) throw error;
      });
      const inode = /^socket:\[([0-9]+)\]$/.exec(target ?? '')?.[1];
      if (inode && pending.has(inode)) found.push(inode);
    }
  } catch (error) {
    if (!vanished(error)) throw error;
  }
  return found;
}

export async function linuxOwnership(handle: Handle, port: number, signal: AbortSignal, candidates: Set<number>,
  directory = '/proc'): Promise<boolean> {
  const tables = await Promise.all(['tcp', 'tcp6'].map((name) =>
    collect(directory + '/net/' + name, maxTableBytes, signal)));
  const sockets = new Set(tables.flatMap((table, i) => linuxListenerInodes(table, port, i === 1)));
  if (!sockets.size) return false;
  const { guard, monitor, pid } = handle;
  const leader = await linuxProcess(directory, guard, signal);
  if (!leader || leader.parent !== monitor || leader.group !== guard || leader.session !== guard ||
      leader.state === 'Z') throw unavailable();

  const checked = new Set<number>();
  const owners = new Set<number>();
  const member = (info: ProcessInfo | undefined): info is ProcessInfo => info?.group === guard && info.session === guard && info.state !== 'Z';
  async function check(candidate: number): Promise<void> {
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

function couldAccept(address: string): boolean {
  if (['*', '0.0.0.0', '127.0.0.1'].includes(address)) return true;
  const host = address.replace(/^\[|\]$/g, '').split('%')[0];
  if (!host) throw unavailable();
  if (isIP(host) !== 6) {
    if (isIP(host) !== 4) throw unavailable();
    return false;
  }
  return ['[::]', '[::ffff:7f00:1]', '[::ffff:0:0]'].includes(new URL('http://[' + host + ']').hostname);
}

// Read every socket row, including multiple entries for the same address and port.
export function darwinListenerPids(table: string, port: number): number[] {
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
    if (!socket?.[1]) throw unavailable();
    if (Number(socket[2]) !== port || !couldAccept(socket[1])) continue;
    if (pid === undefined || owners.length >= maxListeners) throw unavailable();
    owners.push(pid);
  }
  return owners;
}

async function systemTool(path: string, args: string[], signal: AbortSignal): Promise<string> {
  const { stdout, stderr } = await exec(path, args, {
    encoding: 'utf8', env: { LC_ALL: 'C' }, signal, timeout: 1500,
    maxBuffer: maxTableBytes, killSignal: 'SIGKILL',
  });
  if (stderr) throw unavailable();
  return stdout;
}

async function darwinOwnership({ guard, monitor }: Handle, port: number, signal: AbortSignal): Promise<boolean> {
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
  const holders = new Set<number>();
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
      if (!socket?.[1] || pid === undefined || group === undefined) throw unavailable();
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
export const evidenceSources: Registry<Source> = createRegistry<Source>('evidence', ['listenerOwned']);
evidenceSources.register({ type: 'linux', listenerOwned: linuxOwnership });
evidenceSources.register({ type: 'darwin', listenerOwned: darwinOwnership });

// Other platforms keep the earlier fallback. Doctor reports them as unsupported before a run.
export function evidenceSource(platform: string = process.platform): Reader {
  return evidenceSources.get(platform === 'linux' ? 'linux' : 'darwin').listenerOwned;
}

// A lookup starts system tools or walks procfs, which is too slow to repeat for every request.
// `maxAge` lets a caller accept a success observed that recently. Without it the observation is new.
export function listenerVerifier(read: Reader = evidenceSource(), now: () => number = () => performance.now()): Verifier {
  const inFlight = new WeakMap<Child, Map<number, Promise<boolean>>>();
  const candidates = new WeakMap<Child, Set<number>>();
  const confirmed = new WeakMap<Child, {port: number; at: number}>();
  return async function verify(child, port, signal, maxAge = 0): Promise<boolean> {
    const { guard, pid, identity: { pid: monitor } } = child;
    if (signal.aborted || child.closed || child.result || !guard || !pid) return false;
    const last = confirmed.get(child);
    if (last?.port === port && now() - last.at < maxAge) return true;
    const pending = inFlight.get(child) ?? new Map<number, Promise<boolean>>();
    const shared = pending.get(port);
    if (shared) return await shared && !signal.aborted && !child.closed && !child.result;
    inFlight.set(child, pending);
    const hints = new Set(candidates.get(child));
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
    // A proof applies to one process and one port. Age counts from the start of the observation.
    const at = now();
    const lookup = Promise.resolve().then(() => read({ guard, monitor, pid }, port, attempt, hints))
      .then((owned) => {
        const verified = !attempt.aborted && !child.closed && !child.result && owned === true;
        if (verified) {
          confirmed.set(child, {port, at});
          candidates.set(child, hints);
        } else if (confirmed.get(child)?.port === port) confirmed.delete(child);
        return verified;
      }, (error: unknown) => {
        if (confirmed.get(child)?.port === port) confirmed.delete(child);
        throw error;
      }).finally(() => pending.delete(port));
    pending.set(port, lookup);
    return lookup;
  };
}
