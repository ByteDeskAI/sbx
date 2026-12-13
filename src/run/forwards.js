import { RunError } from './errors.ts';
import { automaticPort } from './probes.js';

const loopback = '127.0.0.1';
const restartEvery = 1_000;

/**
 * Endpoints for an engine that cannot publish a port itself and declares `forward` instead. sbx opens
 * each one: it picks a free loopback port, asks the engine for the forwarding command, and starts that
 * command through the process runtime. So the forwarder is journaled before it starts, runs in a
 * process group of the run, stops with the run, and its listener is covered by the same ownership
 * proof as a native workload's. The engine fixes the bind address. Nothing here can widen it.
 */
export function forwarders({ run, engine, processes, signal }) {
  const taken = new Set();

  async function launch(id, forward) {
    const command = await run.inspectResource('container', id, (expected, live) =>
      (live.running ? engine.forward(id, expected, { target: forward.target, port: forward.port }) : null));
    if (!command) throw new RunError('RESOURCE_MISSING', 'The workload behind a forwarded endpoint is not running.');
    const { executable, args, env = {} } = command;
    forward.child = await processes.start(run, { executable, args, cwd: run.workPath, env }, () => {}, signal);
    forward.startedAt = Date.now();
  }

  async function retire({ child }) {
    await processes.stop(child);
    await run.retireProcess(child.identity);
    await processes.forget(child, run.workPath);
  }

  return {
    /** Opens one forwarder for each port of a running workload. Each keeps its loopback port for its lifetime. */
    async open(id, ports) {
      const opened = [];
      try {
        for (const { target, protocol } of ports) {
          const port = await automaticPort(taken);
          taken.add(port);
          const forward = { target, protocol, host: loopback, port };
          await launch(id, forward);
          opened.push(forward);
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
