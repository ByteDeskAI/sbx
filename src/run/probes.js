import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { createConnection, createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { RunError } from './errors.ts';
import { ownershipCode } from './ownership.js';
import { references, unsupported } from './values.js';

export async function automaticPort(exclude) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const reservation = createServer();
    const port = await new Promise((resolve, reject) => {
      reservation.once('error', reject);
      reservation.listen(0, '127.0.0.1', () => resolve(reservation.address().port));
    });
    await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
    if (!exclude.has(port)) return port;
  }
  throw new RunError('PORT_ALLOCATION', 'Could not allocate a fresh loopback port.');
}

export function problem(code, step, exitCode) {
  const messages = {
    RESOURCE_MISSING: 'A required owned resource is missing.',
    RESOURCE_UNKNOWN: 'The required resource could not be verified.',
    WORKLOAD_EXITED: 'The workload exited before it could provide current readiness.',
    PROBE_IDENTITY: 'The endpoint did not identify this workload lifetime.',
    [ownershipCode]: 'The run could not verify ownership of every listener on the assigned endpoint.',
    PROBE_FAILED: 'The readiness probe failed before its deadline.',
    DEPENDENCY_FAILED: 'A scheduled dependency did not succeed.',
    JOB_FAILED: 'The job exited unsuccessfully.',
    JOB_TIMEOUT: 'The job exceeded its deadline.',
  };
  return new RunError(code, messages[code], { step, exitCode });
}

/**
 * The health command a container workload runs inside itself, as a neutral request. Times are in
 * nanoseconds, the finest unit a source can give. Undefined when the workload has no such command.
 */
export function workloadHealth(workload, values) {
  const { probe, location } = workload;
  if (!probe || probe.disabled || probe.test?.[0] === 'NONE') return undefined;
  if (probe.kind === 'argv') {
    return { argv: values.argv(probe.argv, workload), interval: 1e9, timeout: 1e9, retries: 3 };
  }
  if (probe.kind) return undefined;
  if (probe.test?.[0] !== 'CMD') unsupported('Use an explicit Compose healthcheck argv list or an overlay probe.', location);
  const health = { argv: probe.test.slice(1), interval: 1e9, timeout: 1e9 };
  for (const key of ['interval', 'timeout', 'startPeriod', 'startInterval']) {
    if (probe[key] === undefined) continue;
    let total = 0;
    let rest = probe[key];
    const units = { ns: 1, us: 1e3, 'µs': 1e3, ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 };
    while (rest) {
      const matches = /^(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/.exec(rest);
      if (!matches) unsupported('Use a literal Compose healthcheck duration.', location);
      const [part, number, unit] = matches;
      total += Number(number) * units[unit];
      rest = rest.slice(part.length);
    }
    if (!Number.isSafeInteger(total)) unsupported('The Compose healthcheck duration is too large.', location);
    health[key] = total;
  }
  if (probe.retries !== undefined) health.retries = probe.retries;
  return health;
}

export function validateProbe(workload) {
  const { probe, location, id } = workload;
  if (!probe) return;
  if (!probe.kind && !probe.disabled && (!Array.isArray(probe.test) || !['CMD', 'NONE'].includes(probe.test[0]))) {
    unsupported('Use an explicit Compose healthcheck argv list or an overlay probe.', location);
  }
  if (probe.kind === 'http') {
    const origin = references(probe.url)[0];
    if (origin.target !== id || !['hostEndpoint', 'containerEndpoint'].includes(origin.phase)) {
      unsupported('A readiness probe must identify its own workload endpoint.', location);
    }
  }
  if (probe.kind === 'tcp' && workload.run === 'container' &&
      workload.ports.filter(({ protocol }) => protocol === 'tcp').length !== 1) {
    unsupported('A container TCP probe requires one published TCP endpoint.', location);
  }
  if (!probe.kind) workloadHealth(workload);
}

function tcp(port, signal) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port, signal });
    const finish = (reason) => {
      resolve(reason);
      socket.destroy();
    };
    socket.once('error', () => finish('PROBE_FAILED'));
    socket.once('end', () => finish('PROBE_FAILED'));
    socket.once('connect', () => finish(null));
  });
}

function request(url, signal) {
  return new Promise((resolve) => {
    const get = url.protocol === 'https:' ? httpsGet : httpGet;
    const req = get(url, { agent: false, signal }, (res) => {
      res.destroy();
      resolve(res.statusCode >= 200 && res.statusCode < 300 ? null : 'PROBE_FAILED');
    });
    req.on('error', () => resolve('PROBE_FAILED'));
  });
}

export async function probeEndpoint(workload, live, values, signal) {
  const { endpoint } = live;
  if (!endpoint) return null;
  const { probe } = workload;
  if (probe?.kind === 'http') {
    const address = probe.url.kind === 'reference'
      ? endpoint.origin
      : endpoint.origin + probe.url.parts.slice(1)
        .map((part) => typeof part === 'string' ? part : values.value(part, workload, workload.location)).join('');
    let url;
    try { url = new URL(address); } catch { return 'PROBE_IDENTITY'; }
    if (!endpoint.origin || url.origin !== endpoint.origin || url.username || url.password ||
        url.hostname !== '127.0.0.1') return 'PROBE_IDENTITY';
    return request(url, signal);
  }
  return tcp(endpoint.port, signal);
}

export async function untilReady(check, step, signal, timeout, terminal = ['WORKLOAD_EXITED', 'RESOURCE_MISSING']) {
  const deadline = Date.now() + timeout;
  let result;
  do {
    signal.throwIfAborted();
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
    result = await check(attempt);
    if (!result) return;
    if (terminal.includes(result.code)) throw result;
    if (Date.now() < deadline) await delay(50, undefined, { signal });
  } while (Date.now() < deadline);
  throw result ?? problem('PROBE_FAILED', step);
}
