import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';

import { engine as checkedEngine, recorded, loneRun, startedData, namespaceData, serviceList, podList,
  reviewData, stoppedData, type Context, type Live, type Authority } from './kubernetes-contracts.ts';

const exec = promisify(execFile);

function readable(value: unknown): value is { read(id: string): Promise<unknown> } {
  return !!value && typeof value === 'object' && 'read' in value && typeof value.read === 'function';
}

// Needs a local cluster, such as one made by kind, with busybox:1.37 loaded on its nodes:
//   SBX_TEST_KUBERNETES=1 SBX_TEST_KUBECTL=/abs/kubectl SBX_TEST_KUBE_CONTEXT=kind-<name> [SBX_TEST_KUBECONFIG=/abs/kubeconfig]
void test('a local cluster runs a workload in its own namespace, reached on 127.0.0.1 through a forwarder that sbx owns', {
  skip: process.env['SBX_TEST_KUBERNETES'] !== '1' && 'set SBX_TEST_KUBERNETES=1 to use a local Kubernetes cluster',
  timeout: 300_000,
}, async (t) => {
  const { builtinVersion, runtimeProviders } = await import('../src/run/providers.js');
  const { parseId } = await import('../src/run/kubernetes/manifests.ts');
  const { checkRun } = await import('../src/run/checks.ts');
  const { runWorkloads } = await import('../src/run/runtime.js');
  const { openRunStore } = await import('../src/run/store.ts');
  const { downRun, superviseRun } = await import('../src/run/supervisor.js');
  const binary = process.env['SBX_TEST_KUBECTL'];
  const context = process.env['SBX_TEST_KUBE_CONTEXT'];
  assert.ok(binary && context);
  const options = {
    kubectl: binary, context,
    ...(process.env['SBX_TEST_KUBECONFIG'] && { kubeconfig: process.env['SBX_TEST_KUBECONFIG'] }),
  };
  const open = () => checkedEngine(runtimeProviders.get('kubernetes').open(options));
  // The test's own view of the cluster, beside the provider under test.
  const kubectl = (...args: string[]) => exec(options.kubectl, ['--kubeconfig', options.kubeconfig ?? join(homedir(), '.kube', 'config'),
    '--context', options.context, '--request-timeout=20s', ...args], { env: {} });
  const namespaceOf = async (name: string) => kubectl('get', '--raw', '/api/v1/namespaces/' + name)
    .then(({ stdout }) => namespaceData(JSON.parse(stdout)), (error: unknown) =>
      (error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' && /NotFound/.test(error.stderr) ? null : Promise.reject(error)));
  const sendJson = (verb: string, path: string, body: object) => new Promise<unknown>((resolve, reject) => {
    const child = execFile(options.kubectl, ['--kubeconfig', options.kubeconfig ?? join(homedir(), '.kube', 'config'), '--context',
      options.context, '--request-timeout=20s', verb, '--raw', path, '-f', '-'], { env: {} },
    (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout))));
    assert.ok(child.stdin);
    child.stdin.end(JSON.stringify(body));
  });
  const makeNamespace = (name: string, labels: Record<string, string> = {}) => sendJson('create', '/api/v1/namespaces',
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name, labels } }).then(namespaceData);
  const dropNamespace = async (name: string) => {
    const live = await namespaceOf(name);
    if (!live) return;
    await sendJson('delete', '/api/v1/namespaces/' + name, { preconditions: { uid: live.metadata.uid } });
    while (await namespaceOf(name)) await delay(500);
  };

  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-kubernetes-')));
  const [tree, store, grantStore] = ['tree', 'runs', 'grants'].map((part) => join(base, part));
  assert.ok(tree && store && grantStore);
  const authority: Authority = { launcher: fileURLToPath(new URL('../bin/sbx.js', import.meta.url)), grantStore };
  const foreign: string[] = [];
  let live: Live | undefined;
  try {
    await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
    await writeFile(join(tree, 'compose.yaml'), `services:
  lamp:
    image: busybox:1.37
    command: [httpd, -f, -vv, -p, "8093", -h, /www]
    ports: [{target: 8093, app_protocol: http}]
    volumes: [paper:/www]
    healthcheck:
      test: [CMD, "true"]
      interval: 1s
  moth:
    image: busybox:1.37
    command: [sh, -c, 'trap "exit 0" TERM; while :; do sleep 1; done']
    depends_on: [lamp]
    healthcheck:
      test: [CMD, nc, -z, -w, "2", lamp, "8093"]
      interval: 1s
volumes:
  paper:
`);
    await writeFile(join(tree, 'sandbox.yaml'), `apiVersion: sandbox/v1alpha1
instance:
  listeners:
    web: {}
services:
  lamp:
    engineOptions:
      kubernetes:
        resources: {cpu: 100m, memory: 64Mi}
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
    const engine = open();
    t.after(() => engine.close());
    const about = await engine.describe();
    t.diagnostic(`cluster ${JSON.stringify(about.distribution)} at ${about.server}`);
    // What \`up\` records, so that \`down\` below works from the journal alone.
    authority.providers = {
      runtime: { instance: 'kind-test', type: 'kubernetes', version: builtinVersion, options, executables: { kubectl: await engine.pin() } },
      processes: { instance: 'native', type: 'native', version: builtinVersion, options: {} },
    };
    const { reviewId } = reviewData(await reviewTrust({ tree }, authority));
    await enrollTrust({ tree }, authority, reviewId);

    const ready = Promise.withResolvers<unknown>();
    const stop = new AbortController();
    live = { stop, running: runWorkloads({ tree }, authority, { store, tree, engine, signal: stop.signal, onReady: ready.resolve }) };
    const started = startedData(await Promise.race([ready.promise,
      live.running.then(() => { throw new Error('The run stopped before readiness.'); })]));
    live.id = started.id;
    assert.equal(started.status, 'ready');
    const journal: unknown = await openRunStore(store);
    assert.ok(readable(journal));
    const record = recorded(await journal.read(started.id));
    assert.deepEqual(record.resources.map(({ kind }) => kind), ['network', 'volume', 'container', 'container']);
    assert.match(record.engine, /^kubernetes:[^/]+\/[a-f0-9-]{36}@https:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/);
    const [network] = record.resources;
    assert.ok(network);
    const { namespace, uid } = parseId('network', network.id);
    assert.equal((await namespaceOf(namespace))?.metadata.uid, uid);
    // The forwarder was journaled as a process of the run.
    assert.equal(record.processes.filter(({ state }) => state === 'recorded').length, 1);

    // A namespace with a similar name and no marks, made by someone else.
    foreign.push(namespace.slice(0, -1) + (namespace.endsWith('0') ? '1' : '0'), 'sbx-' + randomUUID());
    for (const name of foreign) await makeNamespace(name);

    assert.equal(started.endpoints.length, 1);
    assert.ok(started.endpoints[0]);
    const { host, port, target } = started.endpoints[0];
    assert.deepEqual([host, target], ['127.0.0.1', 8093]);
    const fetchLamp = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
      assert.ok(response.body);
      await response.body.cancel();
      return response.status;
    };
    assert.equal(await fetchLamp(), 404); // BusyBox answers, and the run's volume is empty.
    assert.deepEqual((await checkRun({ store, tree })).checks.map(({ status, actualStatus }) => [status, actualStatus]),
      [['passed', 404], ['passed', 404]]);
    for (const { family, address, internal } of Object.values(networkInterfaces()).flatMap(items => items ?? [])) {
      if (family === 'IPv4' && !internal) {
        await assert.rejects(new Promise<void>((resolve, reject) => {
          const socket = createConnection({ host: address, port, signal: AbortSignal.timeout(1200) });
          socket.once('error', reject);
          socket.once('connect', () => { socket.destroy(); resolve(); });
        }), `${address}:${port} must not answer`);
      }
    }
    // Nothing in the cluster publishes the port: no NodePort, LoadBalancer or host port.
    const services = serviceList(JSON.parse((await kubectl('get', '--raw', `/api/v1/namespaces/${namespace}/services`)).stdout)).items;
    assert.deepEqual(services.map(({ metadata, spec }) => [metadata.name, spec.type, spec.clusterIP]).sort(),
      [['lamp', 'ClusterIP', 'None'], ['moth', 'ClusterIP', 'None']]);
    const pods = podList(JSON.parse((await kubectl('get', '--raw', `/api/v1/namespaces/${namespace}/pods`)).stdout)).items;
    assert.equal(pods.length, 2);
    for (const { spec } of pods) {
      assert.ok(!spec.hostNetwork && !spec.hostPID && !spec.hostIPC && spec.restartPolicy === 'Never');
      assert.ok(spec.containers.every((container) => container.securityContext.privileged === false &&
        (container.ports ?? []).every((item) => item.hostPort === undefined)));
      assert.ok((spec.volumes ?? []).every((volume) => volume.hostPath === undefined));
    }

    // The forwarder dies. The supervisor starts it again on the same port.
    const listener = await exec('/usr/sbin/lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t']).then(({ stdout }) => Number(stdout.trim()),
      () => undefined);
    if (listener) {
      process.kill(listener, 'SIGKILL');
      let back;
      for (let attempt = 0; attempt < 120 && back !== 404; attempt++) back = await fetchLamp().catch(() => delay(500));
      assert.equal(back, 404, 'the endpoint answers again');
      const again = await exec('/usr/sbin/lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t']);
      assert.notEqual(Number(again.stdout.trim()), listener);
    } else {
      t.diagnostic('lsof is not available: the forwarder restart was not exercised');
    }

    // \`down\` is given no engine: it reopens the provider the journal names.
    const result = stoppedData(await downRun({ store, tree, id: live.id }));
    assert.deepEqual(result.issues, []);
    assert.equal(result.record.status, 'stopped');
    await live.running.catch((error: unknown) => {
      if (!error || typeof error !== 'object' || !('runId' in error) || error.runId !== started.id) throw error;
    });
    live = undefined;
    assert.equal(await namespaceOf(namespace), null, 'the namespace of the run is gone');
    await assert.rejects(fetchLamp(), 'the forwarder is gone');
    for (const name of foreign) assert.ok(await namespaceOf(name), `foreign namespace ${name} is untouched`);

    // A namespace is recreated under the recorded name. It has another UID, so it is not the run's.
    const lone = loneRun(await superviseRun({ tree }, authority, {
      store, engine, processes: undefined, events: undefined, preflight: undefined,
    }, ({ run }: Context) => run.create('network', 'private')));
    const again = parseId('network', lone.result);
    await dropNamespace(again.namespace);
    assert.ok(lone.record.resources[0]);
    const [intent] = await engine.plan([{
      kind: 'network', name: lone.record.resources[0].name, marks: {},
    }]);
    assert.ok(intent?.kind === 'network');
    const recreated = await makeNamespace(again.namespace, intent.namespace.metadata.labels);
    foreign.push(again.namespace);
    assert.notEqual(recreated.metadata.uid, again.uid);
    assert.equal(await engine.inspect('network', lone.result), null);
    const closed = stoppedData(await downRun({ store, tree, id: lone.record.id }));
    assert.deepEqual(closed.issues, []);
    assert.equal((await namespaceOf(again.namespace))?.metadata.uid, recreated.metadata.uid, 'the recreated namespace is untouched');
  } finally {
    if (live) {
      live.stop.abort();
      await live.running?.catch(() => {});
      if (live.id) await downRun({ store, tree, id: live.id }).catch((error: unknown) => t.diagnostic('cleanup: ' + String(error)));
    }
    for (const name of foreign) await dropNamespace(name).catch((error: unknown) => t.diagnostic(`cleanup of ${name}: ${String(error)}`));
    await rm(base, { force: true, recursive: true });
  }
});
