import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createEvents, type RunEvent } from '../src/run/events.ts';
import { checkRun } from '../src/run/checks.ts';
import { runWorkloads } from '../src/run/runtime.ts';
import type { ProcessAdapter } from '../src/run/processes.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { setTimeout as delay } from 'node:timers/promises';
void test('managed command checks isolate provider failures, enforce deadlines and emit only bounded outcomes', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = {
    launcher: fileURLToPath(new URL('../bin/sbx.ts', import.meta.url)),
    grantStore: join(base, 'grants'),
    executableDirs: [dirname(process.execPath)],
  };
  for (const path of [tree, store, authority.grantStore]) await mkdir(path, { mode: 0o700 });
  const command = (id: string) => ({ argv: [process.execPath, id], environment: { MODE: 'check' } });
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      services: {
        app: {
          run: 'native',
          workload: {},
          argv: [process.execPath, 'app'],
          probe: { kind: 'argv', argv: [process.execPath, 'probe'] },
        },
      },
      checks: {
        ok: command('ok'),
        refused: command('refused'),
        unknown: command('unknown'),
        timeout: { ...command('timeout'), timeoutMs: 100 },
        invalid: command('invalid'),
      },
    }),
  );
  await enrollTrust({ tree }, authority, (await reviewTrust({ tree }, authority)).reviewId);
  const processes: ProcessAdapter = {
    async inspect() {
      return null;
    },
    async stop() {},
    async forget() {},
    async start(_run, command, _capture, signal) {
      const phase = command.args[0];
      if (phase === 'refused') throw Object.assign(new Error('fixture detail'), { code: 'POLICY_DENIED' });
      if (phase === 'unknown') throw new Error('fixture detail');
      if (phase === 'invalid') throw Object.assign(new Error('fixture detail'), { code: 7 });
      if (phase === 'timeout')
        await delay(5000, undefined, {signal});
      return {
        child: new ChildProcess(),
        identity: { pid: 123, start: 'test' },
        closed: false,
        exit: Promise.resolve({ code: 0, signal: null }),
        drained: Promise.resolve(),
      };
    },
  };
  const events = createEvents();
  const observed: RunEvent[] = [];
  events.subscribe((event) => {
    if (event.type === 'check') observed.push(event);
  });
  const cancel = new AbortController();
  const result = await runWorkloads({ tree }, authority, {
    store,
    processes,
    events,
    signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(15000)]),
    async onReady(ready) {
      const summary = await checkRun({ store, tree, id: ready.id });
      assert.deepEqual(Object.fromEntries(summary.checks.map((c) => [c.id, c.code ?? c.status])), {
        ok: 'passed',
        refused: 'POLICY_DENIED',
        unknown: 'CHECK_UNAVAILABLE',
        invalid: 'CHECK_UNAVAILABLE',
        timeout: 'CHECK_TIMEOUT',
      });
      assert.equal(observed.length, 1);
      assert.doesNotMatch(JSON.stringify(observed), /fixture detail|MODE|argv/);

      cancel.abort();
    },
  });
  assert.equal(observed.length, 1);
  assert.deepEqual(result.issues, []);
});
