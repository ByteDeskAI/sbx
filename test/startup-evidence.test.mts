import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { createEvents } from '../src/run/events.ts';
import { openRunStore } from '../src/run/store.ts';
import { callControl } from '../src/run/control.ts';
import { runWorkloads } from '../src/run/runtime.ts';
import type { ProcessAdapter, ProcessHandle } from '../src/run/processes.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { present } from './json.mts';

async function fixture(t: TestContext, after: boolean) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-startup-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = {
    launcher: fileURLToPath(new URL('../bin/sbx.ts', import.meta.url)),
    grantStore: join(base, 'grants'),
    executableDirs: [dirname(process.execPath)],
  };
  for (const path of [tree, store, authority.grantStore]) await mkdir(path, { mode: 0o700 });
  const argv = [process.execPath, 'app'];
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      services: { app: { run: 'native', workload: {}, argv } },
      jobs: after ? { finish: { argv: [process.execPath, 'finish'], stage: 'afterReady' } } : {},
    }),
  );
  const activity = { settings: 0, checked: false, finished: false };
  const machine = {
    home: base,
    env: {},
    get configHome() {
      activity.settings++;
      return join(base, 'settings');
    },
  };
  const options = { tree, machine };
  await enrollTrust(options, authority, (await reviewTrust(options, authority)).reviewId);
  const events = createEvents();
  const app: ProcessHandle = {
    child: new ChildProcess(),
    identity: { pid: 123, start: 'fixture' },
    closed: false,
    exit: Promise.resolve({ code: 0, signal: null }),
    drained: Promise.resolve(),
  };
  const processes: ProcessAdapter = {
    async inspect() {
      return null;
    },
    async stop() {},
    async forget() {},
    async start(_run, command) {
      if (command.args[0] === 'finish') {
        activity.finished = true;
        app.result = { code: 7, signal: null };
        return { ...app, exit: Promise.resolve({ code: 0, signal: null }) };
      }
      const journal = await openRunStore(store);
      const record = await journal.read(present((await journal.ids())[0]));
      const reply = await callControl(journal, record, 'check', 3000);
      assert.equal(reply.statusCode, 503);
      assert.equal(reply.result['code'], 'CHECK_UNAVAILABLE');
      activity.checked = true;
      return app;
    },
  };
  return {
    options,
    authority,
    activity,
    app,
    runtime: { store, events, processes, signal: AbortSignal.timeout(10000) },
  };
}
void test('readiness is rechecked both before and after afterReady jobs', async (t) => {
  for (const after of [false, true]) {
    const { options, authority, activity, app, runtime } = await fixture(t, after);
    runtime.events.subscribe((event) => {
      if (!after && event.type === 'probe' && event['outcome'] === 'ready') app.result = { code: 7, signal: null };
    });
    await assert.rejects(runWorkloads(options, authority, runtime), {
      code: 'WORKLOAD_EXITED',
      step: 'app',
      exitCode: 7,
    });
    assert.ok(activity.checked);
    assert.equal(activity.finished, after);
  }
});
void test('malformed check summaries never reach the optional notification provider', async (t) => {
  const { options, authority, activity, runtime } = await fixture(t, false);
  const cancel = new AbortController();
  let verified = false;
  await runWorkloads(options, authority, {
    ...runtime,
    signal: AbortSignal.any([runtime.signal, cancel.signal]),
    onReady(ready) {
      const event = { type: 'check', at: 'now', run: ready.id, generation: ready.generation } as const;
      const failed = { id: 'probe', status: 'failed' };
      const before = activity.settings;
      for (const item of [
        null,
        'invalid',
        {},
        { id: 2, status: 'failed' },
        { id: 'check' },
        { id: 'check', status: 5 },
      ]) {
        runtime.events.publish({ ...event, checks: [failed, item] });
      }
      assert.equal(activity.settings, before);
      runtime.events.publish({ ...event, checks: [failed] });
      assert.ok(activity.settings > before);
      verified = true;
      cancel.abort();
    },
  });
  assert.ok(verified);
});
