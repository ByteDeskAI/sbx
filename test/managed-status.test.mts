import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { createEvents } from '../src/run/events.ts';
import { runWorkloads } from '../src/run/runtime.ts';
import type { ProcessAdapter } from '../src/run/processes.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';

async function fixture(t: TestContext, jobs: object) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-managed-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = {
    launcher: fileURLToPath(new URL('../bin/sbx.ts', import.meta.url)),
    grantStore: join(base, 'grants'),
    executableDirs: [dirname(process.execPath)],
  };
  for (const path of [tree, store, authority.grantStore]) await mkdir(path, { mode: 0o700 });
  await writeFile(join(tree, 'input'), 'before');
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      services: { app: { run: 'native', workload: {}, argv: [process.execPath, 'app'], watch: ['watched'] } },
      jobs,
    }),
  );
  await enrollTrust({ tree }, authority, (await reviewTrust({ tree }, authority)).reviewId);
  const processes: ProcessAdapter = {
    async inspect() {
      return null;
    },
    async stop() {},
    async forget() {},
    async start(_run, command) {
      return {
        child: new ChildProcess(),
        identity: { pid: 123, start: 'test' },
        closed: false,
        exit: Promise.resolve({ code: command.env['SBX_BUILD_STAGE'] ? 7 : 0, signal: null }),
        drained: Promise.resolve(),
      };
    },
  };
  const cancel = new AbortController();
  const events = createEvents();
  return {
    tree,
    authority,
    cancel,
    runtime: {
      processes,
      events,
      store,
      pollMs: 10,
      signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(10000)]),
    },
  };
}
void test('a warning-only initial build without consumers publishes a degraded run with cause', async (t) => {
  const { tree, authority, cancel, runtime } = await fixture(t, {
    prepare: {
      argv: [process.execPath, 'build'],
      stage: 'build',
      inputs: ['input'],
      outputs: ['output'],
      consumers: [], onFailure: 'warn',
    },
  });
  let seen = false;
  const result = await runWorkloads({ tree }, authority, {
    ...runtime,
    onReady(ready) {
      seen = true;
      assert.equal(ready.status, 'degraded');
      assert.equal(ready.evidence.reason, 'BUILD_FAILED');
      assert.equal(ready.jobs['prepare']?.status, 'warned');
      assert.equal(ready.buildGeneration, 0);
      cancel.abort();
    },
  });
  assert.equal(seen, true);
  assert.deepEqual(result.issues, []);
});
void test('a watched path that turns into a symlink degrades a running generation before shutdown', async (t) => {
  const { tree, authority, cancel, runtime } = await fixture(t, {});
  const reasons: string[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === 'status' && event['to'] === 'degraded') {
      reasons.push(String(event['reason']));
      cancel.abort();
    }
  });
  const result = await runWorkloads({ tree }, authority, {
    ...runtime,
    async onReady(ready) {
      assert.equal(ready.status, 'ready');
      await symlink(join(tree, 'input'), join(tree, 'watched'));
    },
  });
  assert.deepEqual(reasons, ['WATCH_PATH']);
  assert.deepEqual(result.issues, []);
});
void test('a non-runtime startup exception is reported and reconciled without exposing the original error', async (t) => {
  const { tree, authority, runtime } = await fixture(t, {});
  const fault = new Error('process fixture failed');
  runtime.processes.start = async () => {
    throw fault;
  };
  const reasons: string[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === 'status') reasons.push(String(event['reason']));
  });
  await assert.rejects(runWorkloads({ tree }, authority, runtime), {code:'RUN_START_FAILED',issues:[],message:'The run stopped during startup.'});
  assert.ok(reasons.includes('RUN_START_FAILED'));
});
