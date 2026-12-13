import type { ProcessAdapter, ProcessHandle } from './processes.ts';
import type { Launch } from './child-protocol.ts';
import type { Expected } from './providers.js';
import { RunError } from './errors.ts';
import { automaticPort } from './probes.js';

type Journal = Parameters<ProcessAdapter['start']>[0];
interface Run extends Journal {
  inspectResource<T>(kind: 'container', id: string,
    read: (expected: Expected, live: { running: boolean }) => T | Promise<T>): Promise<T | undefined>;
}
interface Port { target: number; protocol: string }
interface Binding extends Port { host: '127.0.0.1'; port: number }
interface Active extends Binding { child: ProcessHandle; startedAt: number }
interface Engine {
  forward(id: string, expected: Expected, ports: Pick<Binding, 'target' | 'port'>): Promise<Launch>;
}
interface Context { run: Run; engine: Engine; processes: ProcessAdapter; signal: AbortSignal }
interface Forwarders {
  open(id: string, ports: Port[]): Promise<Active[]>;
  restore(id: string, opened: Active[]): Promise<void>;
}

const loopback = '127.0.0.1';
const restartEvery = 1_000;

/**
 * Endpoints for an engine that cannot publish a port itself and declares `forward` instead. sbx opens
 * each one: it picks a free loopback port, asks the engine for the forwarding command, and starts that
 * command through the process runtime. So the forwarder is journaled before it starts, runs in a
 * process group of the run, stops with the run, and its listener is covered by the same ownership
 * proof as a native workload's. The engine fixes the bind address. Nothing here can widen it.
 */
export function forwarders({ run, engine, processes, signal }: Context): Forwarders {
  const taken = new Set<number>();

  async function launch(id: string, forward: Binding): Promise<Active> {
    const command = await run.inspectResource<Launch | null>('container', id, (expected, live) =>
      (live.running ? engine.forward(id, expected, { target: forward.target, port: forward.port }) : null));
    if (!command) throw new RunError('RESOURCE_MISSING', 'The workload behind a forwarded endpoint is not running.');
    const { executable, args, env = {} } = command;
    const child = await processes.start(run, { executable, args, cwd: run.workPath, env }, () => {}, signal);
    return Object.assign(forward, { child, startedAt: Date.now() });
  }

  async function retire({ child }: Active) {
    await processes.stop(child);
    await run.retireProcess(child.identity);
    await processes.forget(child, run.workPath);
  }

  return {
    /** Opens one forwarder for each port of a running workload. Each keeps its loopback port for its lifetime. */
    async open(id, ports) {
      const opened: Active[] = [];
      try {
        for (const { target, protocol } of ports) {
          const port: unknown = await automaticPort(taken);
          if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
            throw new RunError('PORT_ALLOCATION', 'Could not allocate a fresh loopback port.');
          }
          taken.add(port);
          const forward: Binding = { target, protocol, host: loopback, port };
          opened.push(await launch(id, forward));
        }
      } catch (error) {
        for (const forward of opened) await retire(forward).catch(() => {});
        throw error;
      }
      return opened;
    },
    /** Starts a forwarder again when it has exited, on the same port, at most once a second. */
    async restore(id, opened) {
      for (const forward of opened) {
        const { child } = forward;
        if (!child.result && !child.closed) continue;
        if (Date.now() - forward.startedAt < restartEvery) continue;
        await retire(forward);
        await launch(id, forward);
      }
    },
  };
}
