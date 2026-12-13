import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

test('local Docker publishes on loopback and leaves a foreign sentinel running', {
  skip: process.env.SBX_TEST_DOCKER !== '1',
  timeout: 60_000,
}, async (t) => {
  const { dockerBackend } = await import('../src/run/docker.ts');
  const { checkRun } = await import('../src/run/checks.ts');
  const { runWorkloads } = await import('../src/run/runtime.js');
  const { openRunStore } = await import('../src/run/store.js');
  const { downRun } = await import('../src/run/supervisor.js');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-docker-')));
  const authority = {
    launcher: fileURLToPath(new URL('../bin/sbx.js', import.meta.url)),
    grantStore: join(base, 'grants'),
  };
  const tree = join(base, 'tree');
  const socket = process.env.SBX_TEST_DOCKER_SOCKET;
  const runs = [];
  try {
    await mkdir(authority.grantStore, { mode: 0o700 });
    await mkdir(tree);
    await writeFile(join(tree, 'compose.yaml'), `services:
  lamp:
    image: busybox:1.37
    command: [httpd, -f, -vv, -p, "8093", -h, /www]
    ports: [{target: 8093, app_protocol: http}]
    volumes: [paper:/www]
    healthcheck:
      test: [CMD, "true"]
      interval: 100ms
volumes:
  paper:
`);
    await writeFile(join(tree, 'sandbox.yaml'), `apiVersion: sandbox/v1alpha1
instance:
  listeners:
    web: {}
routes:
  lamp:
    listener: web
    match: {kind: prefix, path: /}
    target: lamp
checks:
  gateway:
    url: "\${listeners.web.origin}/"
    status: 404
  publication:
    url: "\${services.lamp.origin}/"
    status: 404
`);
    const { reviewId } = await reviewTrust({ tree }, authority);
    await enrollTrust({ tree }, authority, reviewId);
    for (const label of ['sentinel', 'subject']) {
      const store = join(base, label);
      await mkdir(store, { mode: 0o700 });
      const fixture = { store, tree };
      runs.push(fixture);
      const engine = dockerBackend(socket);
      try {
        const ready = Promise.withResolvers();
        const stop = new AbortController();
        fixture.stop = stop;
        fixture.running = runWorkloads({ tree }, authority, {
          ...fixture, engine, signal: stop.signal, onReady: ready.resolve,
        }).finally(() => engine.close());
        const started = await Promise.race([
          ready.promise,
          fixture.running.then(() => { throw new Error('The Docker fixture stopped before readiness.'); }),
        ]);
        fixture.id = started.id;
        assert.equal(started.status, 'ready');
        fixture.resources = (await (await openRunStore(store)).read(fixture.id)).resources;
        fixture.ports = started.endpoints;
        t.diagnostic(label + ' created ' + JSON.stringify(fixture.resources.map(({ kind, id, name }) => ({ kind, id, name }))));
      } catch (error) {
        fixture.id ??= error.runId;
        throw error;
      } finally {
        if (!fixture.running) engine.close();
      }
    }
    const [sentinel, subject] = runs;
    const [{ host, port }] = subject.ports;
    assert.equal(host, '127.0.0.1');
    assert.ok(Number.isInteger(port) && port > 0);
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 404); // BusyBox responds, and the run-owned document root is empty.
    await response.body.cancel();
    assert.deepEqual((await checkRun(subject)).checks.map(({ status, actualStatus }) => [status, actualStatus]),
      [['passed', 404], ['passed', 404]]);
    for (const { family, address, internal } of Object.values(networkInterfaces()).flat()) {
      if (family === 'IPv4' && !internal) {
        await assert.rejects(new Promise((resolve, reject) => {
          const socket = createConnection({ host: address, port, signal: AbortSignal.timeout(1200) });
          socket.once('error', reject);
          socket.once('connect', () => { socket.destroy(); resolve(); });
        }));
      }
    }
    await remove(subject);
    const { readRunLog } = await import('../src/run/logs.js');
    assert.match((await readRunLog({ ...subject, id: subject.removedId })).text, /404|connected|url:/i);
    const [{ port: sentinelPort }] = sentinel.ports;
    const alive = await fetch(`http://127.0.0.1:${sentinelPort}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(alive.status, 404);
    await alive.body.cancel();
    assert.ok((await checkRun(sentinel)).checks.every(({ status }) => status === 'passed'));
  } finally {
    try {
      const cleaned = await Promise.allSettled(runs.toReversed().map(remove));
      const failures = cleaned.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
      if (failures.length) throw new AggregateError(failures, 'Docker cleanup is pending in ' + base);
    } catch (error) {
      t.diagnostic(error.message);
      throw error;
    }
    await rm(base, { force: true, recursive: true });
  }

  async function remove(fixture) {
    if (fixture.stop && !fixture.id) {
      fixture.stop.abort();
      await fixture.running?.catch(() => {});
    }
    if (!fixture.id) return;
    const engine = dockerBackend(socket);
    try {
      const result = await downRun({ ...fixture, engine });
      assert.deepEqual(result.issues, []);
      await fixture.running?.catch((error) => {
        if (error.runId !== fixture.id) throw error;
      });
      for (const { kind, id } of result.record.resources) assert.equal(await engine.inspect(kind, id), null);
      t.diagnostic('removed ' + JSON.stringify(result.record.resources.map(({ kind, id }) => ({ kind, id }))));
      fixture.removedId = fixture.id;
      fixture.id = undefined;
    } finally {
      engine.close();
    }
  }
});
