import { execFileSync } from 'node:child_process';

/**
 * @typedef {{pid: number, group: number}} Listener
 * @typedef {Listener & {parent: number}} Leader
 * @typedef {{complete: true, listeners: Listener[], leader: Leader}} Observation
 * @typedef {{encoding: 'utf8', timeout: number, killSignal: 'SIGKILL'}} ToolOptions
 * @typedef {(path: string, args: string[], options: ToolOptions) => string} ReadTool
 */

// An unfiltered lsof scan can block on unrelated filesystems. Find every
// socket owner first, then confirm the listener descriptors on those PIDs.
/** @param {string} table @param {number} port @returns {number[]} */
function listenerPids(table, port) {
  const rows = table.trimEnd().split('\n');
  if (rows.shift() !== ',state,') throw new Error('Missing socket table');
  /** @type {Set<number>} */
  const owners = new Set();
  let pid = 0;
  for (const row of rows) {
    if (!/^tcp(?:4|6|46)? /.test(row)) {
      if (row.endsWith(',Listen,')) throw new Error('Unknown listener');
      pid = Number(/\.([0-9]+),,$/.exec(row)?.[1]);
      continue;
    }
    if (!row.endsWith(',Listen,')) continue;
    const match = /[.:]([0-9]+)<->/.exec(row);
    if (!match) throw new Error('Unknown listener port');
    if (Number(match[1]) !== port) continue;
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Unknown socket owner');
    owners.add(pid);
  }
  return [...owners];
}

// Each lsof process record starts with p. Reject partial records even if
// another listener in the same group was confirmed.
/** @param {string} text @returns {(Listener & {parent?: number})[]} */
function processes(text) {
  return text.trim().split(/^p/m).slice(1).map((record) => {
    const [id, ...fields] = record.trim().split('\n');
    const pid = Number(id);
    const group = Number(fields.find((field) => /^g[0-9]+$/.test(field))?.slice(1));
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(group) || group <= 0) {
      throw new Error('Incomplete process record');
    }
    const parent = fields.find((field) => /^R[0-9]+$/.test(field));
    return { pid, group, ...(parent && { parent: Number(parent.slice(1)) }) };
  });
}

/** @param {number} port @param {number} guard @param {ReadTool} read @returns {Observation} */
export function darwin(port, guard, read = execFileSync) {
  /** @type {ToolOptions} */
  const options = { encoding: 'utf8', timeout: 1500, killSignal: 'SIGKILL' };
  const table = read('/usr/bin/nettop', ['-n', '-m', 'tcp', '-L', '1', '-J', 'state'], options);
  const owners = listenerPids(table, port);
  const listeners = owners.length ? processes(read('/usr/sbin/lsof',
    ['-w', '-nP', '-a', '-p', owners.join(','), '-iTCP:' + port, '-sTCP:LISTEN', '-Fpg'], options))
    .map(({ pid, group }) => ({ pid, group })) : [];
  const confirmed = new Set(listeners.map(({ pid }) => pid));
  if (owners.some((owner) => !confirmed.has(owner))) throw new Error('Missing owner');
  const [leader] = processes(read('/usr/sbin/lsof', ['-w', '-nP', '-p', String(guard), '-FpgR'], options));
  if (leader?.pid !== guard || !leader.parent) throw new Error('Missing guard');
  return { complete: true, listeners, leader: { pid: guard, group: leader.group, parent: leader.parent } };
}
