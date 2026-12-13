import type { ResourceKind } from '../src/run/docker-contracts.ts';
interface Endpoint { host: string; port: number }
interface Ready { id: string; status: string; endpoints: Endpoint[] }
interface Fixture {
  store: string; tree: string; stop?: AbortController; running?: Promise<unknown>;
  id?: string; removedId?: string; ports?: Endpoint[];
}
interface Resource { id: string; kind: ResourceKind; name: string }
function resources(record: unknown): Resource[] {
  assert.ok(record && typeof record === 'object' && 'resources' in record && Array.isArray(record.resources));
  const entries: unknown[] = record.resources;
  return entries.map((entry): Resource => {
    assert.ok(entry && typeof entry === 'object' && 'kind' in entry && 'id' in entry && 'name' in entry);
    const { kind, id, name } = entry;
    assert.ok(typeof id === 'string' && typeof name === 'string' &&
      (kind === 'container' || kind === 'network' || kind === 'volume'));
    return { kind, id, name };
  });
}
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

void test('local Docker publishes on loopback and leaves a foreign sentinel running', {
  skip: process.env['SBX_TEST_DOCKER'] !== '1',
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
  const socket = process.env['SBX_TEST_DOCKER_SOCKET'];
  const runs: Fixture[] = [];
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
    const review: unknown = await reviewTrust({ tree }, authority);
    assert.ok(review && typeof review === 'object' && 'reviewId' in review && typeof review.reviewId === 'string');
    const { reviewId } = review;
    await enrollTrust({ tree }, authority, reviewId);
    for (const label of ['sentinel', 'subject']) {
      const store = join(base, label);
      await mkdir(store, { mode: 0o700 });
      const fixture: Fixture = { store, tree };
      runs.push(fixture);
      const engine = dockerBackend(socket);
      try {
        const ready = Promise.withResolvers<Ready>();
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
        const record: unknown = await (await openRunStore(store)).read(fixture.id);
        const created = resources(record);
        fixture.ports = started.endpoints;
        t.diagnostic(label + ' created ' + JSON.stringify(created.map(({ kind, id, name }) => ({ kind, id, name }))));
      } catch (error) {
        if (error && typeof error === 'object' && 'runId' in error && typeof error.runId === 'string') fixture.id ??= error.runId;
        throw error;
      } finally {
        if (!fixture.running) engine.close();
      }
    }
    const [sentinel, subject] = runs;
    assert.ok(subject?.ports?.[0] && sentinel?.ports?.[0]);
    const { host, port } = subject.ports[0];
    assert.equal(host, '127.0.0.1');
    assert.ok(Number.isInteger(port) && port > 0);
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 404); // BusyBox responds, and the run-owned document root is empty.
    await response.body?.cancel();
    assert.deepEqual((await checkRun(subject)).checks.map(({ status, actualStatus }) => [status, actualStatus]),
      [['passed', 404], ['passed', 404]]);
    for (const { family, address, internal } of Object.values(networkInterfaces()).flatMap(entries => entries ?? [])) {
      if (family === 'IPv4' && !internal) {
        await assert.rejects(new Promise<void>((resolve, reject) => {
          const socket = createConnection({ host: address, port, signal: AbortSignal.timeout(1200) });
          socket.once('error', reject);
          socket.once('connect', () => { socket.destroy(); resolve(); });
        }));
      }
    }
    await remove(subject);
    const { readRunLog } = await import('../src/run/logs.js');
    const log: unknown = await readRunLog({ ...subject, id: subject.removedId });
    assert.ok(log && typeof log === 'object' && 'text' in log && typeof log.text === 'string');
    assert.match(log.text, /404|connected|url:/i);
    const { port: sentinelPort } = sentinel.ports[0];
    const alive = await fetch(`http://127.0.0.1:${sentinelPort}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(alive.status, 404);
    await alive.body?.cancel();
    assert.ok((await checkRun(sentinel)).checks.every(({ status }) => status === 'passed'));
  } finally {
    try {
      const cleaned = await Promise.allSettled(runs.toReversed().map(remove));
      const failures = cleaned.filter(item => item.status === 'rejected').map(({ reason }): unknown => reason);
      if (failures.length) throw new AggregateError(failures, 'Docker cleanup is pending in ' + base);
    } catch (error) {
      t.diagnostic(error instanceof Error ? error.message : String(error));
      throw error;
    }
    await rm(base, { force: true, recursive: true });
  }

  async function remove(fixture: Fixture): Promise<void> {
    if (fixture.stop && !fixture.id) {
      fixture.stop.abort();
      await fixture.running?.catch(() => {});
    }
    if (!fixture.id) return;
    const engine = dockerBackend(socket);
    try {
      const result: unknown = await downRun({ ...fixture, engine, id: fixture.id });
      assert.ok(result && typeof result === 'object' && 'issues' in result && 'record' in result);
      const removed = resources(result.record);
      assert.deepEqual(result.issues, []);
      await fixture.running?.catch((error: unknown) => {
        if (!(error && typeof error === 'object' && 'runId' in error) || error.runId !== fixture.id) throw error;
      });
      for (const { kind, id } of removed) assert.equal(await engine.inspect(kind, id), null);
      t.diagnostic('removed ' + JSON.stringify(removed.map(({ kind, id }) => ({ kind, id }))));
      fixture.removedId = fixture.id;
      delete fixture.id;
    } finally {
      engine.close();
    }
  }
});
