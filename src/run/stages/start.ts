import type { Context, Workload, Current, Endpoint } from './contracts.ts';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RunError } from '../errors.ts';
import { fixtureFields, privateOutput } from '../exports.ts';
import { automaticPort, workloadHealth } from '../probes.ts';
import { startProcess } from './commands.ts';
import { runJob } from './jobs.ts';

export function makeEndpoint(workload: Workload, binding: Omit<Endpoint, 'workload'>): Endpoint {
  const { protocol, port, host, target } = binding;
  const scheme = workload.endpoint?.scheme ??
    workload.ports.find((item) => item.target === target && item.protocol === protocol)?.appProtocol;
  return {
    workload: workload.id, protocol, host, port, target,
    ...(['http', 'https'].includes(scheme ?? '') && { origin: scheme + '://' + host + ':' + port }),
  };
}

export async function start(ctx: Context, workload: Workload, previousPort?: number): Promise<void> {
  try {
    await startWorkload(ctx, workload, previousPort);
  } catch (error) {
    if (error instanceof RunError) error.step ??= workload.id;
    throw error;
  }
}

export async function startWorkload(ctx: Context, workload: Workload, previousPort?: number): Promise<void> {
  const { signal, containers, values, endpoints, completed, live } = ctx;
  signal.throwIfAborted();
  const { id } = workload;
  const current: Current = { generation: randomUUID() };
  if (workload.run === 'container') {
    const launched = await containers.start(workload, workloadHealth(workload, values));
    current.id = launched.id;
    if (launched.forwards) current.forwards = launched.forwards;
    const mapped = launched.publications.map((binding) => makeEndpoint(workload, binding));
    endpoints.set(id, mapped);
    current.endpoint = workload.probe?.kind === 'tcp'
      ? mapped.find(({ protocol }) => protocol === 'tcp') : mapped.find(({ origin }) => origin);
    if (completed.has(id)) {
      await runJob(ctx, workload, current);
      return;
    }
  } else if (workload.role === 'job') {
    await runJob(ctx, workload);
    return;
  } else {
    current.previousPort = previousPort;
    current.triedPorts = new Set();
    await startNative(ctx, workload, current);
  }
  live.set(id, current);
}

export async function startNative(ctx: Context, workload: Workload, current: Current): Promise<void> {
  const { endpoints, tmp, values, signal } = ctx;
  const { id, endpoint } = workload;
  if (endpoint) {
    current.triedPorts ??= new Set();
    const port = await automaticPort(new Set([current.previousPort, ...current.triedPorts].filter((n) => n !== undefined)));
    current.triedPorts.add(port);
    current.endpoint = makeEndpoint(workload, { port, host: '127.0.0.1', protocol: 'tcp' });
    endpoints.set(id, [current.endpoint]);
  }
  const settings: Record<string, string> = current.endpoint ? {
    SBX_HOST: '127.0.0.1', SBX_PORT: String(current.endpoint.port),
  } : {};
  if (fixtureFields(workload).length) {
    current.exports = await privateOutput(tmp, 'fixture');
    settings['SBX_FIXTURE_EXPORTS'] = current.exports.file;
  }
  current.child = await startProcess(ctx, workload, 'native', values.argv(workload.argvData, workload), settings, signal);
  current.settings = settings;
  await delay(45, undefined, { signal });
}
