import type { Server } from 'node:net';
interface Handle { guard: number; monitor: number; pid: number }
interface Listener { handle: Handle; port: number; stop(): Promise<void> }
interface Options {
  source: {
    type: string;
    listenerOwned(handle: Handle, port: number, signal: AbortSignal, candidates: Set<number>): Promise<boolean>;
  };
  platform?: string;
  start?(directory: string): Promise<Listener>;
  skip?: string | boolean;
}
function portOf(server: Server): number {
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}
import type { Harness, Suite } from './harness.ts';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processAdapter } from '../run/processes.ts';
import { declare } from './harness.ts';

const listening = `const server = require('node:net').createServer();
server.listen(0, '127.0.0.1', () => console.log('port=' + server.address().port));`;

// Starts a listener in a process group that sbx guards, the way a native workload runs.
async function guardedListener(directory: string): Promise<Listener> {
  const adapter = processAdapter();
  const run = { workPath: directory, recordProcess: async () => {}, retireProcess: async () => {} };
  const port = Promise.withResolvers<number>();
  let output = '';
  const handle = await adapter.start(run, { executable: process.execPath, args: ['-e', listening], cwd: directory, env: {} },
    (chunk) => {
      output += chunk;
      const found = /port=(\d+)/.exec(output);
      if (found) port.resolve(Number(found[1]));
    }, AbortSignal.timeout(30_000));
  void handle.exit.then(() => port.reject(new Error('The listener stopped early: ' + output)));
  const stop = async () => {
    await adapter.stop(handle);
    await adapter.forget(handle, directory);
  };
  try {
    assert.ok(handle.guard && handle.pid);
    return { handle: { guard: handle.guard, monitor: handle.identity.pid, pid: handle.pid }, port: await port.promise, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * Declares the evidence port's conformance tests for one source. They need the platform the
 * source reads, so they are skipped everywhere else.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {{type: string, listenerOwned: Function}} options.source
 * @param {string} [options.platform] The `process.platform` it answers for. Default: its type.
 * @param {(directory: string) => Promise<{handle: object, port: number, stop: Function}>} [options.start]
 *   Starts a guarded listener. `handle` is `{ guard, monitor, pid }`.
 */
export const evidenceChecks = (name: string, options: Options): Suite => declare((api) => evidenceSuite(api, name, options));

function evidenceSuite({ describe, it, before, after }: Harness, name: string, { source, platform = source.type, start = guardedListener, skip = false }: Options) {
  const elsewhere = platform !== process.platform && `this source reads ${platform}, and the host is ${process.platform}`;
  describe(`evidence conformance: ${name}`, { skip: skip || elsewhere, timeout: 60_000 }, () => {
    let directory: string;
    let owned: Listener;
    let foreign: Server;
    // A source may fail to answer on a busy host. That is "unknown", so the suite asks again.
    async function ask(handle: Handle, port: number, candidates = new Set<number>()) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await source.listenerOwned(handle, port, AbortSignal.timeout(10_000), candidates);
        } catch (error) {
          if (attempt === 8) throw error;
        }
      }
    }
    // Unknown is not owned: a source that cannot tell may answer false or fail, and never true.
    const closed = async (handle: Handle, port: number) => {
      const answer = await source.listenerOwned(handle, port, AbortSignal.timeout(10_000), new Set()).catch(() => undefined);
      assert.notEqual(answer, true);
    };

    before(async () => {
      directory = await realpath(await mkdtemp(join(tmpdir(), 'sbx-evidence-conformance-')));
      owned = await start(directory);
      // This test process is outside the guarded group, so its listener is foreign.
      foreign = createServer();
      await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    });
    after(async () => {
      await owned?.stop();
      await new Promise<void>((resolve) => foreign ? foreign.close(() => resolve()) : resolve());
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    it('answers true for a listener the run\'s own group holds', async () => {
      assert.equal(typeof source.listenerOwned, 'function');
      const candidates = new Set<number>();
      assert.equal(await ask(owned.handle, owned.port, candidates), true);
      assert.equal(await ask(owned.handle, owned.port, candidates), true, 'earlier candidates do not change the answer');
    });

    it('answers false for a foreign listener', async () => {
      assert.equal(await ask(owned.handle, portOf(foreign)), false);
    });

    it('answers false when nothing listens', async () => {
      const probe = createServer();
      await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const port = portOf(probe);
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      assert.equal(await ask(owned.handle, port), false);
    });

    it('fails closed when the group cannot be confirmed', async () => {
      const { guard, monitor, pid } = owned.handle;
      // A handle that names another group, or the wrong parent for the guard, proves nothing.
      await closed({ guard: process.pid, monitor: process.ppid, pid: process.pid }, owned.port);
      await closed({ guard, monitor: process.pid, pid }, owned.port);
      await closed({ guard: pid, monitor, pid }, owned.port);
      const cancelled = source.listenerOwned(owned.handle, owned.port, AbortSignal.abort(), new Set());
      assert.notEqual(await cancelled.catch(() => undefined), true);
    });

    it('never answers true once the listener is gone, and signals nothing', async () => {
      const short = await start(directory);
      try {
        assert.equal(await ask(short.handle, short.port), true);
      } finally {
        await short.stop();
      }
      await closed(short.handle, short.port);
      // Reading evidence leaves the other group running.
      assert.equal(await ask(owned.handle, owned.port), true);
    });
  });
}
