import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RunError } from '../src/run/errors.ts';
import { forwarders } from '../src/run/forwards.ts';
import { canonicalImage, distribution, imageOnNodes, loadCommand, missingImage } from '../src/run/kubernetes/images.ts';
import { kubernetesBackend, kubernetesCapabilities } from '../src/run/kubernetes/index.ts';
import { localServer, openKubectl } from '../src/run/kubernetes/kubectl.ts';
import { checkIntent, kubernetesEngineOptions, parseId } from '../src/run/kubernetes/manifests.ts';
import {
  builtinVersion, engineOptionErrors, missingCapabilities, requiredCapabilities, runtimeProviders,
} from '../src/run/providers.ts';
import { kinds, marks as marksOf, objectName } from '../src/run/store.ts';
import { collectRuns, downRun, superviseRun } from '../src/run/supervisor.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { checkCapabilities, resolveProviders } from '../src/wiring/index.ts';
import { privateSettings } from '../src/wiring/settings.ts';

import { ChildProcess } from 'node:child_process';
import type { TestContext } from 'node:test';
import type { Bindings } from '../src/wiring/bindings.ts';
import type { Kubernetes } from '../src/run/kubernetes/contracts.ts';
import type { Workload } from '../src/run/kubernetes/intents.ts';
import type { ResourceRequest, WorkloadRequest } from '../src/run/providers.ts';
import type { Launch } from '../src/run/child-protocol.ts';
import { engine as checkedEngine, type Context, type Authority, pair, reviewData, reviewProviders, checked,
  failed, stoppedData, collectedData, previewData, stateData, lookup, policyData, podData, serviceData, namespaceData } from './kubernetes-contracts.ts';

interface NegativeCases {
  plan(requests: object[]): Promise<object[]>;
  create(intent: unknown): Promise<unknown>;
  forward(id: string, expected: object, endpoint: object): Promise<unknown>;
}
function handlesInvalidInput(value: unknown): value is NegativeCases {
  return !!value && typeof value === 'object' && 'plan' in value && typeof value.plan === 'function' &&
    'create' in value && typeof value.create === 'function' && 'forward' in value && typeof value.forward === 'function';
}
function negativeCases(value: unknown): NegativeCases {
  assert.ok(handlesInvalidInput(value));
  return value;
}

// Exercise runtime validation with the missing values JavaScript callers may send.
function acceptsMissing(value: unknown): value is (input: string | undefined) => unknown {
  return typeof value === 'function';
}
const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const template = new URL('./fixtures/kubernetes/fake-kubectl.mts', import.meta.url);
const provider = runtimeProviders.get('kubernetes');
const codes = (issues: { code: string }[]) => issues.map(({ code }) => code);
const coded = (code: string) => (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === code;
const server = 'https://127.0.0.1:6443';
const view = (address = server, cluster = {}, user: object = { 'client-certificate-data': 'DATA+OMITTED' }) => ({
  clusters: [{ name: 'kind-test', cluster: { server: address, ...cluster } }], users: [{ name: 'kind-test', user }],
});
const node = (images = ['docker.io/library/busybox:1.37']) => ({
  metadata: { name: 'test-control-plane', labels: {} }, spec: { providerID: 'kind://docker/test/test-control-plane' },
  status: { images: images.map((name) => ({ names: [name] })) },
});

// A fake kubectl in its own directory, with the state file that records its calls and holds its objects.
async function cluster(t: TestContext, limits = { callMs: 20_000, goneMs: 5_000 }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-kube-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [stateFile, kubectl, tree, store, grantStore] = ['state.json', 'kubectl', 'tree', 'runs', 'grants'].map((part) => join(base, part === 'kubectl' ? 'kubectl.mts' : part));
  assert.ok(stateFile && kubectl && tree && store && grantStore);
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  lamp:\n    image: busybox:1.37\n');
  await writeFile(stateFile, JSON.stringify({ calls: [], objects: {}, clusterUid: randomUUID(), nodes: [node()], config: view() }));
  const script = (await readFile(template, 'utf8')).replaceAll('STATE_FILE', stateFile);
  await writeFile(kubectl, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const options = { kubectl, context: 'kind-test', kubeconfig: join(base, 'kubeconfig') };
  const read = async () => stateData(JSON.parse(await readFile(stateFile, 'utf8')));
  const authority: Authority = { launcher, grantStore };
  const f = {
    base, kubectl, tree, store, options, read, authority,
    update: async (change: (state: ReturnType<typeof stateData>) => void) => {
      const state = await read();
      change(state);
      await writeFile(stateFile, JSON.stringify(state));
    },
    calls: async (verb?: string) => (await read()).calls.filter((call) => verb === undefined || call.verb === verb),
    open: (pin?: Parameters<typeof kubernetesBackend>[1], bounds: Parameters<typeof kubernetesBackend>[2] = limits) => ({ capabilities: () => [...kubernetesCapabilities], ...kubernetesBackend(options, pin, bounds) }),
    enroll: async () => enrollTrust({ tree }, f.authority, reviewData(await reviewTrust({ tree }, authority)).reviewId),
    begin: async (engine: Kubernetes, effect: (context: Context) => Promise<object>) => pair(await superviseRun({ tree }, authority,
      { store, engine }, effect)),
  };
  return f;
}

const run = { id: '11111111-1111-4111-8111-111111111111', storeId: randomUUID(), generation: randomUUID() };
function named<K extends 'network' | 'volume'>(kind: K, request: object = {}) {
  const resource = { token: randomUUID() };
  return { ...request, kind, name: objectName(run, resource), marks: marksOf(run, resource) };
}
const make = async (engine: Kubernetes, request: ResourceRequest) => {
  const [intent] = await engine.plan([request]);
  assert.ok(intent);
  return engine.create(intent);
};
const expected = (request: ResourceRequest, id: string) => ({ id, labels: request.marks });
const workload = (network: string, extra: object = {}): WorkloadRequest => ({
  ...named('network'), kind: 'workload',
  image: 'docker.io/library/busybox:1.37', argv: ['serve'], env: { LAMP: 'lit' }, network: { id: network, aliases: ['lamp'] },
  mounts: [], endpoints: [{ target: 8093, protocol: 'tcp', host: '127.0.0.1', port: 'auto' }], ...extra,
});

// Every key in a manifest, at any depth.
function keysOf(value: unknown, found = new Set<string>()) {
  if (Array.isArray(value)) value.forEach((item) => keysOf(item, found));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      found.add(key);
      keysOf(item, found);
    }
  }
  return found;
}
// The one set of capabilities a pod may add. The exact comparison below keeps any other out.
const security = {
  allowPrivilegeEscalation: false, privileged: false,
  capabilities: { drop: ['ALL'], add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'] },
};
const forbidden = ['hostNetwork', 'hostPID', 'hostIPC', 'hostPath', 'hostPort', 'hostIP', 'hostUsers', 'hostAliases', 'nodeName',
  'nodeSelector', 'serviceAccountName', 'serviceAccount', 'runtimeClassName', 'procMount', 'sysctls',
  'shareProcessNamespace', 'initContainers', 'ephemeralContainers', 'runAsUser', 'windowsOptions', 'tolerations'];

void test('the kubernetes type declares what it can do, and a plan that needs more fails before anything starts', async () => {
  assert.deepEqual(provider.capabilities, ['containers', 'networks', 'volumes', 'scoped-volumes', 'images', 'forward', 'exec',
    'state', 'logs', 'find']);
  assert.ok(!provider.capabilities.includes('publish'));
  assert.deepEqual([provider.locations, provider.executables], [['context', 'kubectl', 'kubeconfig'], ['kubectl']]);
  const source = { layer: 'global', file: 'config.yaml' } as const;
  const bound = (capabilities: readonly string[]): Bindings => ({
    runtime: { port: 'runtime', source, binding: 'kind-dev', located: true, overridden: [], capabilities: [...capabilities],
      instance: { name: 'kind-dev', type: 'kubernetes', options: {}, source } },
    processes: { port: 'processes', source, binding: 'native', located: true, overridden: [], capabilities: [],
      instance: { name: 'native', type: 'native', options: {}, source } },
  });
  const echo = { id: 'echo', ports: [{ target: 7, protocol: 'tcp' }] };
  const plan = (ports: { target: number; protocol: string }[]) => ({ workloads: [], capabilities: { containers: [{ id: 'lamp', ports }, echo] } });
  // A TCP endpoint is met by a forwarder. A UDP endpoint needs an engine that publishes.
  const tcp = plan([{ target: 8080, protocol: 'tcp' }]);
  assert.deepEqual(requiredCapabilities(tcp).find(({ capability }) => capability === 'publish'),
    { capability: 'publish', workload: 'lamp', alternatives: ['forward'] });
  assert.deepEqual(missingCapabilities(tcp, { capabilities: () => provider.capabilities }), []);
  checkCapabilities(tcp, bound(provider.capabilities));
  const udp = plan([{ target: 53, protocol: 'udp' }]);
  assert.deepEqual(missingCapabilities(udp, { capabilities: () => provider.capabilities }), [{ capability: 'publish', workload: 'lamp' }]);
  assert.throws(() => checkCapabilities(udp, bound(provider.capabilities)),
    (error) => error instanceof Error && 'code' in error && error.code === 'PROVIDER_CAPABILITY' && /kubernetes provider "kind-dev" cannot provide "publish", which "lamp"/.test(error.message));
  // Docker publishes both, as before.
  checkCapabilities(udp, bound(runtimeProviders.get('docker').capabilities));
  assert.deepEqual(missingCapabilities(udp, { capabilities: () => runtimeProviders.get('docker').capabilities }), []);
});

void test('only a loopback server is local, and a remote cluster is refused before any other call', async (t) => {
  for (const address of ['https://127.0.0.1:6443', 'https://[::1]:6443', 'https://localhost:6443']) assert.equal(localServer(address), true);
  for (const address of ['https://192.0.2.7:6443', 'https://10.0.0.1', 'https://cluster.example.invalid:6443', 'http://127.0.0.1:8080',
    'https://127.0.0.1.example.invalid', 'https://user:pw@127.0.0.1:6443', 'https://0.0.0.0:6443', 'tcp://127.0.0.1', '', undefined]) {
    const validate: unknown = localServer;
    assert.ok(acceptsMissing(validate));
    assert.equal(validate(address), false, String(address));
  }
  const f = await cluster(t);
  for (const config of [view('https://192.0.2.7:6443'), view('https://cluster.example.invalid'),
    view(server, { 'proxy-url': 'http://proxy.example.invalid:3128' })]) {
    await f.update((state) => { state.config = config; });
    const engine = f.open();
    await assert.rejects(engine.identify(), coded('PROVIDER_REMOTE'), JSON.stringify(config));
    await assert.rejects(engine.inspect('network', 'ns/sbx-x/' + randomUUID()), coded('PROVIDER_REMOTE'));
    await assert.rejects(engine.image('busybox:1.37'), coded('PROVIDER_REMOTE'));
  }
  // A credential plug-in would be another program, so a context that names one is refused.
  await f.update((state) => { state.config = view(server, {}, { exec: { command: 'aws' } }); });
  await assert.rejects(f.open().identify(), coded('ENGINE_UNSUPPORTED'));
  // Nothing but the kubeconfig was read.
  assert.deepEqual([...new Set((await f.calls()).map(({ verb }) => verb))], ['config']);
  assert.ok((await f.calls()).every(({ argv }) => argv.slice(-4).join(' ') === 'view --minify -o json'));

  await f.update((state) => { state.config = view('https://localhost:7443'); });
  const { clusterUid } = await f.read();
  assert.equal(await f.open().identify(), `kubernetes:kind-test/${clusterUid}@https://localhost:7443`);
});

void test('every call names the context, the kubeconfig, a timeout and the checked server, in an empty environment', async (t) => {
  const f = await cluster(t);
  const names = ['KUBECONFIG', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'NO_PROXY', 'ALL_PROXY', 'KUBECTL_PLUGINS_PATH'];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => names.forEach((name) => (before[name] === undefined ? delete process.env[name] : (process.env[name] = before[name]))));
  for (const name of names) process.env[name] = 'https://elsewhere.example.invalid/' + name;
  const engine = f.open();
  const network = named('network');
  const id = (await make(engine, network)).id;
  const pod = workload(id);
  const container = (await make(engine, pod)).id;
  await engine.start(container, expected(pod, container));
  assert.deepEqual(await engine.exec(container, expected(pod, container), ['echo', 'sbx']), { stdout: 'sbx\n', stderr: '', code: 0 });
  assert.deepEqual(await engine.exec(container, expected(pod, container), ['false']), { stdout: '', stderr: 'oops\n', code: 7 });
  assert.match(await engine.logs(container, expected(pod, container)), /lamp lit/);
  assert.deepEqual(await engine.state(container, expected(pod, container)), { running: true, exitCode: 0, health: undefined });
  assert.deepEqual(await engine.find('container', pod.marks), [{ id: container, labels: pod.marks }]);
  await engine.remove('container', container, expected(pod, container));
  await engine.remove('network', id, expected(network, id));

  const calls = await f.calls();
  assert.ok(new Set(calls.map(({ verb }) => verb)).size >= 7);
  for (const { argv, env, verb } of calls) {
    assert.deepEqual(argv.slice(0, 4), ['--kubeconfig=' + f.options.kubeconfig, '--context=kind-test', '--request-timeout=10s',
      '--cache-dir=/dev/null/sbx'], verb);
    // Only the first call, which reads the server from the kubeconfig, goes without it.
    assert.equal(argv[4] === '--server=' + server, verb !== 'config', verb);
    for (const name of [...names, 'HOME', 'PATH', 'USER']) assert.equal(env[name], undefined, `${verb} ${name}`);
    assert.ok(!argv.some((arg) => arg.includes('elsewhere')));
  }
  // The API is reached with JSON on stdin and never through a file or a shell.
  for (const { argv, stdin } of calls.filter(({ verb }) => ['create', 'replace', 'delete'].includes(verb))) {
    assert.deepEqual(argv.slice(-2), ['-f', '-']);
    assert.equal(typeof JSON.parse(stdin), 'object');
  }
  // Everything a workload does stays in the namespace of its run.
  const { namespace } = parseId('network', id);
  for (const { argv } of calls.filter(({ verb }) => ['exec', 'logs'].includes(verb))) {
    assert.deepEqual(argv.slice(6, 8), ['-n', namespace]);
  }
});

void test('a network is a namespace with a policy, a volume a claim and a workload a bare pod with services', async (t) => {
  const f = await cluster(t);
  const engine = f.open();
  const network = named('network');
  const { id } = await make(engine, network);
  const { namespace, uid } = parseId('network', id);
  assert.equal(namespace, 'sbx-' + network.marks['io.sandbox.object']);
  const volume = named('volume', { network: { id } });
  const claim = (await make(engine, volume)).id;
  const pod = workload(id, { mounts: [{ volume: claim, target: '/data', readOnly: true }], entrypoint: ['tini'],
    health: { argv: ['true'], interval: 2e9, timeout: 1.5e9, retries: 4 } });
  const container = (await make(engine, pod)).id;
  const { objects } = await f.read();
  const base = '/api/v1/namespaces/' + namespace;
  assert.deepEqual(Object.keys(objects).sort(), [base, `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies/sbx-private`,
    `${base}/persistentvolumeclaims/${parseId('volume', claim).name}`, `${base}/pods/${parseId('container', container).name}`,
    `${base}/services/lamp`].sort());
  assert.equal(lookup(objects, base).metadata.uid, uid);
  assert.equal(lookup(objects, base).metadata.labels['pod-security.kubernetes.io/enforce'], 'baseline');
  for (const [key, value] of Object.entries(network.marks)) assert.equal(lookup(objects, base).metadata.labels[key], value);
  const policy = policyData(objects[`/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies/sbx-private`]).spec;
  assert.deepEqual([policy.podSelector, policy.policyTypes, policy.ingress], [{}, ['Ingress', 'Egress'], [{ from: [{ podSelector: {} }] }]]);
  assert.deepEqual(policy.egress[0], { to: [{ podSelector: {} }] });
  assert.deepEqual(serviceData(objects[`${base}/services/lamp`]).spec.clusterIP, 'None');

  const made = podData(objects[`${base}/pods/${parseId('container', container).name}`]);
  assert.equal(made.kind, 'Pod');
  const { containers: [spec], ...rest } = made.spec;
  assert.deepEqual(rest, {
    restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false, terminationGracePeriodSeconds: 3,
    schedulingGates: [{ name: 'io.sandbox/start' }], securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
    volumes: [{ name: 'v0', persistentVolumeClaim: { claimName: parseId('volume', claim).name } }],
  });
  assert.deepEqual(spec, {
    name: 'workload', image: 'docker.io/library/busybox:1.37', imagePullPolicy: 'Never', command: ['tini'], args: ['serve'],
    env: [{ name: 'LAMP', value: 'lit' }], ports: [{ containerPort: 8093, protocol: 'TCP' }],
    volumeMounts: [{ name: 'v0', mountPath: '/data', readOnly: true }],
    readinessProbe: { exec: { command: ['true'] }, periodSeconds: 2, timeoutSeconds: 2, failureThreshold: 4 },
    securityContext: security,
  });
  // A pod is created but not scheduled. `start` removes the gate from that exact pod and publishes nothing.
  const own = expected(pod, container);
  assert.deepEqual([(await engine.inspect('container', container))?.running, (await engine.inspect('container', container))?.active], [false, false]);
  await assert.rejects(engine.exec(container, own, ['true']), coded('OWNERSHIP_MISMATCH'));
  assert.deepEqual(await engine.start(container, own), []);
  assert.deepEqual(await engine.start(container, own), []);
  assert.equal((await f.calls('replace')).length, 1);
  assert.equal(namespaceData(JSON.parse((await f.calls('replace'))[0]?.stdin ?? 'null')).metadata.uid, parseId('container', container).uid);
  assert.equal((await engine.state(container, own))?.health, 'healthy');
  // An object is opened only by its exact ID, as its own kind.
  for (const [kind, exact] of [['network', id], ['volume', claim], ['container', container]] as const) {
    assert.deepEqual((await engine.inspect(kind, exact))?.labels, { network, volume, container: pod }[kind].marks);
    for (const other of kinds.filter((item) => item !== kind)) {
      assert.ok(other === 'network' || other === 'volume' || other === 'container');
      await assert.rejects(engine.inspect(other, exact), coded('OWNERSHIP_MISMATCH'));
    }
    for (const guess of [exact.toUpperCase(), exact.slice(0, -1), exact.split('/').at(-1), namespace]) {
      await assert.rejects(engine.inspect(kind, guess ?? ''), coded('OWNERSHIP_MISMATCH'), guess);
    }
  }
  // The journal's copy seals the run values of a workload.
  const [intent] = await engine.plan([pod]);
  assert.ok(intent?.kind === 'workload');
  assert.deepEqual(intent.sealed, ['container.command', 'container.args', 'container.env', 'container.readinessProbe']);
  assert.deepEqual(JSON.parse(JSON.stringify(intent)), intent);
});

void test('a pod manifest never holds a host field or a privilege, for hostile requests and for every engine option', async (t) => {
  const f = await cluster(t);
  const engine = f.open();
  const { id } = await make(engine, named('network'));
  const claim = (await make(engine, named('volume', { network: { id } }))).id;
  const options = [undefined, {}, { resources: {} }, { resources: { cpu: '500m', memory: '512Mi' } }, { resources: { cpu: '2' } },
    { resources: { memory: '1Gi' } }, { resources: { requests: { cpu: '100m' }, limits: { memory: '256Mi' } } },
    { resources: { cpu: '0.5', memory: '64M', requests: { memory: '32M' }, limits: { cpu: '1.5' } } }];
  const wanted = [undefined, undefined, undefined,
    { requests: { cpu: '500m', memory: '512Mi' }, limits: { cpu: '500m', memory: '512Mi' } },
    { requests: { cpu: '2' }, limits: { cpu: '2' } }, { requests: { memory: '1Gi' }, limits: { memory: '1Gi' } },
    { requests: { cpu: '100m' }, limits: { memory: '256Mi' } },
    { requests: { cpu: '0.5', memory: '32M' }, limits: { cpu: '1.5', memory: '64M' } }];
  for (const [index, engineOptions] of options.entries()) {
    if (engineOptions) assert.equal(engineOptionErrors(provider, engineOptions), null);
    const [intent] = await engine.plan([workload(id, { engineOptions, mounts: [{ volume: claim, target: '/data' }] })]);
    assert.ok(intent?.kind === 'workload' && intent.pod.spec.volumes[0]);
    assert.deepEqual(intent.container.resources, wanted[index], JSON.stringify(engineOptions));
    const keys = keysOf(intent);
    for (const key of forbidden) assert.ok(!keys.has(key), `${key} with ${JSON.stringify(engineOptions)}`);
    assert.deepEqual(intent.container.securityContext, security);
    // Only what an entrypoint needs to own its data and switch user. All within Pod Security `baseline`.
    const baseline = ['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'SETFCAP',
      'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT'];
    assert.ok(intent.container.securityContext.capabilities.add.every((name) => baseline.includes(name)));
    assert.deepEqual(Object.keys(intent.pod.spec.volumes[0]), ['name', 'persistentVolumeClaim']);
    assert.deepEqual([intent.pod.spec.restartPolicy, intent.pod.spec.automountServiceAccountToken, intent.pod.spec.enableServiceLinks,
      intent.container.imagePullPolicy], ['Never', false, false, 'Never']);
    assert.equal(checkIntent(intent), intent);
  }
  assert.deepEqual(Object.keys(kubernetesEngineOptions.properties), ['resources']);
  const unsafe = [
    { privileged: true }, { hostNetwork: true }, { hostPID: true }, { hostIPC: true }, { hostPath: '/' }, { hostPort: 80 },
    { volumes: [{ hostPath: { path: '/' } }] }, { capabilities: { add: ['SYS_ADMIN'] } }, { securityContext: { privileged: true } },
    { serviceAccountName: 'admin' }, { automountServiceAccountToken: true }, { nodeSelector: {} }, { nodeName: 'n' },
    { runtimeClassName: 'kata' }, { labels: { 'io.sandbox.run': 'x' } }, { annotations: {} }, { namespace: 'kube-system' },
    { imagePullPolicy: 'Always' }, { restartPolicy: 'Always' }, { resources: { privileged: true } },
    { resources: { limits: { 'nvidia.com/gpu': '1' } } }, { resources: { cpu: '1; rm' } }, { resources: { memory: 512 } },
    { resources: { requests: { cpu: '-1' } } }, { resources: { limits: { hugepages: '1Gi' } } },
  ];
  for (const engineOptions of unsafe) {
    assert.notEqual(engineOptionErrors(provider, engineOptions), null, JSON.stringify(engineOptions));
    await assert.rejects(engine.plan([workload(id, { engineOptions })]), coded('ENGINE_OPTIONS'), JSON.stringify(engineOptions));
  }
  // A request that asks for more than a neutral workload is refused in plan.
  const other = 'ns/kube-system/' + randomUUID();
  const hostile = [
    { privileged: true }, { hostNetwork: true }, { pod: { spec: { hostPID: true } } }, { securityContext: { privileged: true } },
    { network: { aliases: [] } }, { network: { id, aliases: 1 } }, { name: undefined },
    { mounts: [{ target: '/data' }] }, { endpoints: [{ target: 80, protocol: 'tcp', host: '127.0.0.1', port: 0 }] },
    { endpoints: [9999, 9998].map(port => ({ target: 80, protocol: 'tcp', host: '127.0.0.1', port })) },
    { network: { id: 'host', aliases: [] } }, { network: { id: 'kube-system', aliases: [] } }, { network: { id, aliases: ['Bad_Name'] } },
    { network: { id, aliases: ['lamp'], hostNetwork: true } }, { mounts: [{ volume: '/etc', target: '/host' }] },
    { mounts: [{ volume: claim, target: '/data', hostPath: '/' }] }, { mounts: [{ volume: claim, target: 'relative' }] },
    // A claim of another namespace is not this run's volume.
    { network: { id: other, aliases: [] }, mounts: [{ volume: claim, target: '/data' }] },
    { endpoints: [{ target: 80, protocol: 'tcp', host: '0.0.0.0', port: 'auto' }] },
    { endpoints: [{ target: 80, protocol: 'tcp', host: '127.0.0.1', port: 'auto', hostPort: 80 }] },
    { endpoints: [{ target: 53, protocol: 'udp', host: '127.0.0.1', port: 'auto' }] },
    { image: 'busybox:1.37 --privileged' }, { image: undefined }, { env: { 'A=B': 'c' } }, { env: { A: 1 } }, { argv: 'sh -c true' },
    { health: { argv: ['true'], hostNetwork: true } }, { marks: { 'pod-security.kubernetes.io/enforce': 'privileged' } },
    { marks: { 'io.sandbox.run': 'not a label value' } }, { name: 'kube-system' },
    { mount: { source: '/', target: '/host' } }, { mount: null }, { mounts: [{ source: '/', target: '/host' }] },
  ];
  // The provider does not take the tree mount, so the launcher never sends it one.
  assert.ok(!provider.capabilities.includes('mount'));
  assert.equal((await negativeCases(engine).plan([{ ...workload(id), mount: undefined }])).length, 1);
  for (const extra of hostile) {
    await assert.rejects(negativeCases(engine).plan([{ ...workload(id), ...extra }]), coded('ENGINE_REQUEST'), JSON.stringify(extra));
  }
  for (const request of [named('network', { hostNetwork: true }), named('volume', { network: { id }, hostPath: '/' }),
    named('volume'), named('volume', { network: {} }), named('volume', { network: { id: 'host' } }), { ...named('network'), kind: 'node' }]) {
    await assert.rejects(negativeCases(engine).plan([request]), coded('ENGINE_REQUEST'), JSON.stringify(request));
  }
  // An intent that the plan could not have made is refused before any call. Nothing is created.
  const [good] = await engine.plan([workload(id, { mounts: [{ volume: claim, target: '/data' }] })]);
  const [goodNetwork] = await engine.plan([named('network')]);
  assert.ok(good?.kind === 'workload' && goodNetwork?.kind === 'network');
  const edit = (change: (intent: Workload) => void) => { const copy = structuredClone(good); change(copy); return copy; };
  const forged = [
    ...[undefined, '{', '[]', '{"bad":42}'].map(value => edit(intent => {
      Object.assign(intent.pod.metadata.annotations, { 'io.sandbox/marks': value });
    })),
    ...[{ network: undefined }, { claims: [null] }, { services: null }, { services: [null] }, { pod: null },
      { name: undefined }, { claims: null }].map(fields => ({ ...good, ...fields })),
    edit(intent => { Object.assign(intent.container, { image: undefined }); }),
    edit(intent => { Object.assign(intent.pod.metadata.annotations, { 'io.sandbox/marks': '{}' }); }),

    edit((intent) => { Object.assign(intent.pod.spec, { hostNetwork: true }); }), edit((intent) => { Object.assign(intent.pod.spec, { hostPID: true }); }),
    edit((intent) => { Object.assign(intent.pod.spec.volumes, { 0: { name: 'v0', hostPath: { path: '/' } } }); }),
    edit((intent) => { assert.ok(intent.pod.spec.volumes[0]); Object.assign(intent.pod.spec.volumes[0].persistentVolumeClaim, { claimName: 'other' }); }),
    edit((intent) => { Object.assign(intent.pod.spec, { serviceAccountName: 'admin' }); }), edit((intent) => { Object.assign(intent.pod.spec, { automountServiceAccountToken: true }); }),
    edit((intent) => { Object.assign(intent.pod.spec, { securityContext: {} }); }), edit((intent) => { Object.assign(intent.pod.spec, { restartPolicy: 'Always' }); }),
    edit((intent) => { Object.assign(intent.pod.spec, { containers: [{ name: 'side', image: 'x', securityContext: { privileged: true } }] }); }),
    edit((intent) => { Object.assign(intent.pod.metadata, { namespace: 'kube-system' }); }), edit((intent) => { Object.assign(intent.pod.metadata.labels, { extra: 'x' }); }),
    edit((intent) => { Object.assign(intent.container.securityContext, { privileged: true }); }),
    edit((intent) => { Object.assign(intent.container.securityContext.capabilities, { add: ['SYS_ADMIN'] }); }),
    edit((intent) => { Object.assign(intent.container.securityContext, { allowPrivilegeEscalation: true }); }),
    edit((intent) => { assert.ok(intent.container.ports[0]); Object.assign(intent.container.ports[0], { hostPort: 8093 }); }), edit((intent) => { assert.ok(intent.container.ports[0]); Object.assign(intent.container.ports[0], { hostIP: '0.0.0.0' }); }),
    edit((intent) => { Object.assign(intent.container, { imagePullPolicy: 'Always' }); }), edit((intent) => { Object.assign(intent.container, { volumeDevices: [] }); }),
    edit((intent) => { assert.ok(intent.container.volumeMounts[0]); Object.assign(intent.container.volumeMounts[0], { name: 'v9' }); }), edit((intent) => { Object.assign(intent.container, { resources: { limits: { gpu: '1' } } }); }),
    edit((intent) => { Object.assign(intent.container, { lifecycle: { postStart: { exec: { command: ['true'] } } } }); }),
    edit((intent) => { assert.ok(intent.services[0]); Object.assign(intent.services[0].spec, { type: 'NodePort' }); }), edit((intent) => { assert.ok(intent.services[0]); Object.assign(intent.services[0].spec, { externalIPs: ['192.0.2.1'] }); }),
    edit((intent) => { intent.network = other; }), edit((intent) => { Object.assign(intent, { extra: {} }); }),
    { ...goodNetwork, namespace: { ...goodNetwork.namespace, metadata: { ...goodNetwork.namespace.metadata, name: 'kube-system' } } },
    { ...goodNetwork, policy: { ...goodNetwork.policy, spec: { podSelector: {}, policyTypes: [] } } },
    { ...good, engine: 'docker' }, { ...good, kind: 'host' }, {}, null,
  ];
  const before = (await f.calls()).length;
  for (const intent of forged) {
    await assert.rejects(negativeCases(engine).create(intent), (error) => error instanceof Error && 'code' in error && error.code === 'ENGINE_REQUEST' && 'refused' in error && error.refused === true, JSON.stringify(intent));
  }
  assert.equal((await f.calls()).length, before);
});

void test('a namespace is deleted only while it has the recorded UID, and the API server checks that itself', async (t) => {
  const f = await cluster(t);
  const engine = f.open();
  const network = named('network');
  const { id } = await make(engine, network);
  const { namespace, uid } = parseId('network', id);
  const path = '/api/v1/namespaces/' + namespace;
  const own = expected(network, id);

  // A malformed object with the right UID must not authorize deletion.
  await f.update((state) => { lookup(state.objects, path).metadata.name = [namespace]; });
  await assert.rejects(f.open().remove('network', id, own), coded('ENGINE_RESPONSE'));
  assert.deepEqual(await f.calls('delete'), []);
  await f.update((state) => { lookup(state.objects, path).metadata.name = namespace; });

  // A namespace recreated under the same name has another UID. The recorded ID no longer opens it.
  const replaced = randomUUID();
  await f.update((state) => { lookup(state.objects, path).metadata.uid = replaced; });
  assert.equal(await engine.inspect('network', id), null);
  await engine.remove('network', id, own);
  assert.deepEqual(await f.calls('delete'), []);
  assert.equal(lookup((await f.read()).objects, path).metadata.uid, replaced);

  // The same swap between the check and the delete: the precondition makes the server refuse.
  await f.update((state) => { lookup(state.objects, path).metadata.uid = uid; state.swapBeforeDelete = true; });
  await assert.rejects(engine.remove('network', id, own), coded('OWNERSHIP_MISMATCH'));
  const [call] = await f.calls('delete');
  assert.ok(call);
  assert.deepEqual(call.argv.slice(-4), ['--raw', path, '-f', '-']);
  assert.deepEqual(JSON.parse(call.stdin), { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid }, propagationPolicy: 'Background' });
  assert.ok((await f.read()).objects[path], 'the replacement is still there');

  // Marks that differ are refused before any delete. A foreign namespace with a similar name and no marks stays.
  await f.update((state) => {
    state.swapBeforeDelete = false;
    lookup(state.objects, path).metadata.uid = uid;
    state.objects[path + '0'] = { metadata: { name: namespace + '0', uid: randomUUID(), labels: {} } };
  });
  for (const key of Object.keys(own.labels)) {
    await assert.rejects(engine.remove('network', id, { ...own, labels: { ...own.labels, [key]: randomUUID() } }), coded('OWNERSHIP_MISMATCH'));
  }
  await assert.rejects(engine.remove('network', id, { ...own, id: `ns/${namespace}/${randomUUID()}` }), coded('OWNERSHIP_MISMATCH'));
  assert.equal((await f.calls('delete')).length, 1);
  await engine.remove('network', id, own);
  assert.deepEqual(Object.keys((await f.read()).objects), [path + '0']);
  await engine.remove('network', id, own);
  assert.equal((await f.calls('delete')).length, 2);
});

void test('a changed cluster identity blocks cleanup, and the journal alone reopens the provider for down and gc', async (t) => {
  const f = await cluster(t);
  const pin = await f.open().pin();
  assert.deepEqual(Object.keys(pin), ['path', 'sha256']);
  // What `up` records: the instance, its options and the pinned kubectl.
  f.authority.providers = {
    runtime: { instance: 'kind-dev', type: 'kubernetes', version: builtinVersion, options: f.options, executables: { kubectl: pin } },
    processes: { instance: 'native', type: 'native', version: builtinVersion, options: {} },
  };
  await f.enroll();
  const launch = async ({ run: journal }: Context) => {
    const network = await journal.create('network', 'private');
    return { network, volume: await journal.create('volume', 'scratch', { network: { id: network } }) };
  };
  const { record, result: made } = await f.begin(f.open(), launch);
  assert.match(record.engine, /^kubernetes:kind-test\/[a-f0-9-]{36}@https:\/\/127\.0\.0\.1:6443$/);
  assert.deepEqual(record.providers.runtime.executables, { kubectl: pin });
  assert.deepEqual(record.resources.map(({ kind, id }) => [kind, id]), [['network', made.network], ['volume', made.volume]]);

  // Another cluster answers at the same address. Nothing is removed.
  const { clusterUid } = await f.read();
  await f.update((state) => { state.clusterUid = randomUUID(); });
  const refused = stoppedData(await downRun({ store: f.store, tree: f.tree, id: record.id }));
  assert.deepEqual(codes(refused.issues), ['ENGINE_CHANGED']);
  assert.deepEqual(await f.calls('delete'), []);
  assert.equal(Object.keys((await f.read()).objects).length, 3);
  // A kubectl that changed since `up` is not started at all.
  await f.update((state) => { state.clusterUid = clusterUid; });
  const original = await readFile(f.kubectl);
  await appendFile(f.kubectl, '\n// changed\n');
  const calls = (await f.calls()).length;
  assert.deepEqual(codes((stoppedData(await downRun({ store: f.store, tree: f.tree, id: record.id }))).issues), ['ENGINE_UNAVAILABLE']);
  assert.equal((await f.calls()).length, calls);
  await writeFile(f.kubectl, original);

  // No engine, flag or settings are given: the run names its provider.
  const stopped = stoppedData(await downRun({ store: f.store, tree: f.tree, id: record.id }));
  assert.deepEqual(stopped.issues, []);
  assert.equal(stopped.record.status, 'stopped');
  assert.deepEqual((await f.read()).objects, {});
  assert.equal((await f.calls('delete')).length, 2);

  // gc: a run whose cleanup timed out is finished later, again from the journal alone.
  await f.update((state) => { state.hang = 'delete'; });
  const quick = f.open(undefined, { callMs: 3_000, goneMs: 3_000 });
  const failure = await f.begin(quick, async (context) => {
    await launch(context);
    throw new RunError('STAGED', 'A staged failure.');
  }).then(() => assert.fail('the run must fail'), (error: unknown) => failed(error));
  // A call that does not answer is a coded error, and cleanup goes on to the next object.
  assert.deepEqual(codes(failure.issues), ['REMOVE_FAILED', 'REMOVE_FAILED']);
  assert.equal((await f.calls('delete')).length, 4);
  await f.update((state) => { delete state.hang; });
  const preview = previewData(await collectRuns({ store: f.store, tree: f.tree }));
  assert.deepEqual(preview.candidates, [{ id: failure.runId, reason: 'pending' }]);
  const collected = collectedData(await collectRuns({ store: f.store, tree: f.tree, apply: true }));
  assert.deepEqual(collected.results.map(({ issues }) => issues), [[]]);
  assert.deepEqual((await f.read()).objects, {});
});

void test('a call that never answers ends in ENGINE_TIMEOUT and its process group is killed', async (t) => {
  const f = await cluster(t);
  const engine = f.open(undefined, { callMs: 1_500 });
  await f.update((state) => { state.hang = 'get'; });
  const started = Date.now();
  await assert.rejects(engine.inspect('network', 'ns/sbx-x/' + randomUUID()), coded('ENGINE_TIMEOUT'));
  assert.ok(Date.now() - started < 10_000);
});

void test('an endpoint is a port-forward bound to 127.0.0.1, for the exact running pod', async (t) => {
  const f = await cluster(t);
  const engine = f.open();
  const { id } = await make(engine, named('network'));
  const pod = workload(id);
  const container = (await make(engine, pod)).id;
  const own = expected(pod, container);
  // A pod that was never started, or another pod, forwards nothing.
  await assert.rejects(engine.forward(container, own, { target: 8093, port: 18093 }), coded('OWNERSHIP_MISMATCH'));
  await engine.start(container, own);
  await assert.rejects(engine.forward(container, { ...own, labels: { ...own.labels, 'io.sandbox.run': randomUUID() } },
    { target: 8093, port: 18093 }), coded('OWNERSHIP_MISMATCH'));
  const { namespace, name } = parseId('container', container);
  const command = await engine.forward(container, own, { target: 8093, port: 18093 });
  assert.equal(command.executable, await realpath(f.kubectl));
  assert.deepEqual(command.env, {});
  assert.deepEqual(command.args, ['--kubeconfig=' + f.options.kubeconfig, '--context=kind-test', '--request-timeout=0s',
    '--cache-dir=/dev/null/sbx', '--server=' + server, 'port-forward', '-n', namespace, '--address', '127.0.0.1', 'pod/' + name, '18093:8093']);
  // The address is not an input. A caller that sends one changes nothing.
  for (const endpoint of [{ target: 8093, port: 18093, host: '0.0.0.0' }, { target: 8093, port: 18093, address: '0.0.0.0' }]) {
    const { args } = await engine.forward(container, own, endpoint);
    assert.deepEqual(args.filter((_arg, index) => args[index - 1] === '--address'), ['127.0.0.1']);
    assert.ok(!args.includes('0.0.0.0'));
  }
  for (const endpoint of [{ target: 0, port: 18093 }, { target: 8093, port: '18093' }, { target: 8093, port: 70_000 },
    { target: '8093:0.0.0.0', port: 1 }]) {
    await assert.rejects(negativeCases(engine).forward(container, own, endpoint), coded('ENGINE_REQUEST'));
  }

  // The core starts that command through the process runtime, which journals it first, and restarts it when it exits.
  const started: [string, Launch | number][] = [];
  const configs: Launch[] = [];
  const journal: Parameters<typeof forwarders>[0]['run'] = {
    recordProcess: async () => {},
    workPath: f.base,
    inspectResource: async (_kind, resource, read) => {
      const live = await engine.inspect('container', resource);
      assert.ok(live && typeof live.running === 'boolean');
      return read(own, { running: live.running });
    },
    retireProcess: async (identity) => { started.push(['retire', identity.pid]); },
  };
  const processes: Parameters<typeof forwarders>[0]['processes'] = {
    inspect: async () => null,
    start: async (_run, config) => {
      configs.push(config);
      const child = {
        child: new ChildProcess(), identity: { pid: started.length + 1, start: 'fixture' }, closed: false,
        exit: Promise.resolve({ code: 0, signal: null }), drained: Promise.resolve(),
      };
      started.push(['start', config]);
      return child;
    },
    stop: async () => {}, forget: async () => {},
  };
  const forwards = forwarders({ run: journal, engine, processes, signal: new AbortController().signal });
  const opened = await forwards.open(container, [{ target: 8093, protocol: 'tcp' }]);
  assert.equal(opened.length, 1);
  assert.ok(opened[0] && configs[0]);
  const { port, host, child } = opened[0];
  assert.equal(host, '127.0.0.1');
  assert.ok(Number.isInteger(port) && port > 1023);
  assert.deepEqual(configs[0].args.slice(-4), ['--address', '127.0.0.1', 'pod/' + name, `${port}:8093`]);
  assert.deepEqual([configs[0].executable, configs[0].env, configs[0].cwd], [command.executable, {}, f.base]);
  await forwards.restore(container, opened);
  assert.equal(started.length, 1, 'a live forwarder is left alone');
  child.closed = true;
  opened[0].startedAt = 0;
  await forwards.restore(container, opened);
  assert.deepEqual(started.map(([step]) => step), ['start', 'retire', 'start']);
  assert.deepEqual(configs[1]?.args.at(-1), `${port}:8093`, 'the same loopback port');
});

void test('images are local only: one that a node lacks is IMAGE_NOT_LOCAL, with the command that loads it', async (t) => {
  assert.equal(canonicalImage('busybox:1.37'), 'docker.io/library/busybox:1.37');
  assert.equal(canonicalImage('busybox'), 'docker.io/library/busybox:latest');
  assert.equal(canonicalImage('grafana/loki:3'), 'docker.io/grafana/loki:3');
  assert.equal(canonicalImage('localhost:5000/app'), 'localhost:5000/app:latest');
  const digest = 'registry.example.invalid/team/app@sha256:' + 'a'.repeat(64);
  assert.equal(canonicalImage(digest), digest);
  const normalize: unknown = canonicalImage;
  assert.ok(acceptsMissing(normalize));
  for (const bad of ['', 'busybox --privileged', 'a//b', undefined]) assert.equal(normalize(bad), undefined);
  assert.equal(imageOnNodes([node(), node()], 'busybox:1.37'), 'docker.io/library/busybox:1.37');
  assert.equal(imageOnNodes([node(), node([])], 'busybox:1.37'), undefined, 'every node must hold it');
  assert.equal(imageOnNodes([], 'busybox:1.37'), undefined);
  assert.deepEqual(distribution([node()]), { name: 'kind', cluster: 'test', tested: true });
  assert.deepEqual(distribution([{ metadata: { name: 'docker-desktop' } }]), { name: 'docker-desktop', tested: false });
  assert.deepEqual(distribution([{ metadata: { name: 'n', labels: { 'minikube.k8s.io/name': 'mk' } } }]),
    { name: 'minikube', cluster: 'mk', tested: false });
  assert.equal(distribution([{ metadata: { name: 'n' } }]).tested, false);
  assert.equal(loadCommand('busybox:1.37', { name: 'kind', cluster: 'test' }), 'kind load docker-image busybox:1.37 --name test');

  const f = await cluster(t);
  const engine = f.open();
  assert.deepEqual(await engine.image('busybox:1.37'), { id: 'docker.io/library/busybox:1.37', volumes: [] });
  assert.deepEqual(await engine.describe(), {
    server, context: 'kind-test', distribution: { name: 'kind', cluster: 'test', tested: true },
    networkPolicy: 'written for every run; enforced only by a network plug-in that supports NetworkPolicy',
  });
  await f.update((state) => { state.nodes = [node(['docker.io/library/busybox:1.36'])]; });
  t.mock.timers.enable({ apis: ['Date'] });
  const lookup = engine.image('busybox:1.37');
  t.mock.timers.tick(60_000);
  await assert.rejects(lookup, (error) => error instanceof Error && 'code' in error && error.code === 'IMAGE_NOT_LOCAL' &&
    error.message.includes('`kind load docker-image busybox:1.37 --name test`'));
  // Nothing was pulled or loaded: the node list was only read.
  assert.deepEqual([...new Set((await f.calls()).map(({ verb }) => verb))], ['config', 'get']);
});

void test('kubectl comes only from machine or private settings, is pinned in the grant, and a changed one needs a new review', async (t) => {
  const f = await cluster(t);
  const configHome = join(f.base, 'xdg');
  const machineFile = join(configHome, 'sbx', 'config.yaml');
  await mkdir(join(configHome, 'sbx', 'trees'), { recursive: true });
  const head = 'apiVersion: sbx.config/v1alpha1\n';
  const instance = (extra = '') => `providers:\n  kind-dev:\n    type: kubernetes\n    context: kind-test\n    kubectl: ${f.kubectl}\n` +
    `    kubeconfig: ${f.options.kubeconfig}\n${extra}`;
  const machine = (text: string) => writeFile(machineFile, head + text);
  const resolve = (profile?: string) => resolveProviders({ tree: f.tree, configHome, profile });

  await machine(instance('    namespacePrefix: sbx-\ndefaults:\n  kubernetes: kind-dev\n' +
    'profiles:\n  k8s:\n    bindings:\n      runtime: {type: kubernetes}\n'));
  assert.equal((await resolve()).runtime.instance.type, 'docker');
  const providers = await resolve('k8s');
  const pin = await f.open().pin();
  assert.deepEqual(providers.records.runtime, {
    instance: 'kind-dev', type: 'kubernetes', version: builtinVersion, executables: { kubectl: pin },
    options: { context: 'kind-test', kubectl: f.kubectl, kubeconfig: f.options.kubeconfig, namespacePrefix: 'sbx-' },
  });
  assert.equal(providers.runtime.located, true);
  const candidate = providers.open('runtime');
  assert.ok(candidate && 'capabilities' in candidate && typeof candidate.capabilities === 'function');
  const opened = checkedEngine(candidate);
  assert.deepEqual([opened.type, candidate.capabilities()], ['kubernetes', provider.capabilities]);
  assert.match(await opened.identify(), /^kubernetes:kind-test\//);

  // The grant holds the path and the SHA-256, and the review shows them.
  f.authority.providers = providers.records;
  const review = reviewProviders(await reviewTrust({ tree: f.tree }, f.authority));
  assert.deepEqual(review.providers.runtime, { type: 'kubernetes', version: builtinVersion, instance: 'kind-dev', executables: { kubectl: pin } });
  await enrollTrust({ tree: f.tree }, f.authority, review.reviewId);
  assert.equal(checked(await checkTrust({ tree: f.tree }, f.authority)).approved, true);
  // A grant made for Docker does not cover Kubernetes, and the other way round.
  await assert.rejects(checkTrust({ tree: f.tree }, { ...f.authority, providers: (await resolve()).records }), coded('TRUST_PROVIDER'));

  await appendFile(f.kubectl, '\n// another build\n');
  const changed = await resolve('k8s');
  assert.notEqual(changed.records.runtime.executables?.['kubectl']?.sha256, pin.sha256);
  await assert.rejects(checkTrust({ tree: f.tree }, { ...f.authority, providers: changed.records }), coded('TRUST_PROVIDER'));
  // A runtime opened with the approved pin does not start the changed program either.
  const calls = (await f.calls()).length;
  await assert.rejects(opened.identify().then(() => opened.inspect('network', 'ns/sbx-x/' + randomUUID())), coded('ENGINE_KUBECTL'));
  await assert.rejects(checkedEngine(provider.open(f.options, { executables: { kubectl: pin } })).identify(), coded('ENGINE_KUBECTL'));
  assert.equal((await f.calls()).length, calls);

  // Where the engine is, and which program reaches it, are machine facts. A checkout can ask for the type only.
  const shared = async (text: string, profile?: string) => {
    await mkdir(join(f.tree, '.sbx'), { recursive: true });
    await writeFile(join(f.tree, '.sbx', 'config.yaml'), head + text);
    return resolve(profile);
  };
  const byType = await shared('bindings:\n  runtime: {type: kubernetes}\nsupports:\n  runtime: [docker, kubernetes]\n');
  assert.equal(byType.runtime.instance.name, 'kind-dev');
  await assert.rejects(shared(instance()), coded('PROVIDER_LOCATION'));
  for (const option of ['kubectl: /tmp/kubectl', 'context: other', 'kubeconfig: /tmp/config']) {
    await assert.rejects(shared(`bindings:\n  runtime: {type: kubernetes, ${option}}\n`), coded('PROVIDER_LOCATION'), option);
    await assert.rejects(shared(`profiles:\n  k8s:\n    bindings:\n      runtime: {type: kubernetes, ${option}}\n`, 'k8s'),
      coded('PROVIDER_LOCATION'), option);
  }
  await rm(join(f.tree, '.sbx'), { recursive: true });
  // The private file of the tree, beside the machine file, may define the instance too.
  await machine('bindings:\n  runtime: mine\n');
  await writeFile(privateSettings(f.tree, { configHome }), head + instance().replace('kind-dev', 'mine'));
  assert.deepEqual([(await resolve()).runtime.instance.name, (await resolve()).runtime.instance.source.layer], ['mine', 'private']);
  await rm(privateSettings(f.tree, { configHome }));

  const inside = join(f.tree, 'kubectl');
  await writeFile(inside, await readFile(f.kubectl), { mode: 0o755 });
  const bad: [string, string][] = [
    ['context: kind-test\n    kubectl: kubectl\n', 'INVALID_SETTINGS'], ['context: kind-test\n', 'PROVIDER_EXECUTABLE'],
    [`kubectl: ${f.kubectl}\n`, 'INVALID_SETTINGS'], [`context: kind-test\n    kubectl: ${f.kubectl}\n    kubeconfig: config\n`, 'INVALID_SETTINGS'],
    // No option names a server, and none allows a remote cluster.
    [`context: kind-test\n    kubectl: ${f.kubectl}\n    server: https://192.0.2.7:6443\n`, 'INVALID_SETTINGS'],
    [`context: kind-test\n    kubectl: ${f.kubectl}\n    allowRemote: true\n`, 'INVALID_SETTINGS'],
    [`context: kind-test\n    kubectl: ${f.kubectl}\n    namespacePrefix: Kube_\n`, 'INVALID_SETTINGS'],
    [`context: "arn:aws:eks:us-east-1:1:cluster/prod"\n    kubectl: ${f.kubectl}\n`, 'PROVIDER_REMOTE'],
    [`context: kind-test\n    kubectl: "ssh://host/kubectl"\n`, 'PROVIDER_REMOTE'],
    [`context: kind-test\n    kubectl: ${join(f.base, 'absent')}\n`, 'PROVIDER_EXECUTABLE'],
    [`context: kind-test\n    kubectl: ${inside}\n`, 'PROVIDER_EXECUTABLE'],
  ];
  for (const [options, code] of bad) {
    await machine(`providers:\n  kind-dev:\n    type: kubernetes\n    ${options}bindings:\n  runtime: kind-dev\n`);
    await assert.rejects(resolve(), coded(code), options);
  }
  // With no instance on the machine, the type is unbound. Its built-in form has no location and opens nothing.
  await machine('bindings:\n  runtime: {type: kubernetes}\n');
  await assert.rejects(resolve(), coded('PROVIDER_UNBOUND'));
});

void test('pod state distinguishes readiness, terminal states and a disappeared workload', async t => {
  const f = await cluster(t);
  const api = f.open();
  const network = await make(api, named('network'));
  const pod = workload(network.id, { health: { argv: ['true'], interval: 2e9, timeout: 1e9, retries: 2 } });
  const { id } = await make(api, pod);
  const own = expected(pod, id);
  const { namespace, name } = parseId('container', id);
  const path = `/api/v1/namespaces/${namespace}/pods/${name}`;
  await api.start(id, own);
  assert.deepEqual(await api.find('container', pod.marks), [{ id, labels: pod.marks }]);
  await assert.rejects(api.find('container', {}), coded('ENGINE_RESPONSE'));
  await assert.rejects(api.find('container', { invalid: 'not a label' }), coded('ENGINE_RESPONSE'));
  const setStatus = (phase: string, status: object) => f.update(state => {
    Object.assign(lookup(state.objects, path), {
      status: { phase, containerStatuses: [{ name: 'workload', ready: false, state: status }] },
    });
  });
  await setStatus('Running', { running: {} });
  assert.deepEqual(await f.open().state(id, own), { running: true, health: 'starting', exitCode: 0 });
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(api.exec(id, own, ['true'], { signal: abort.signal }), { name: 'AbortError' });
  assert.equal((await f.calls('exec')).length, 0);
  await setStatus('Failed', { terminated: { exitCode: 7 } });
  assert.deepEqual(await f.open().state(id, own), { running: false, health: 'unhealthy', exitCode: 7 });
  assert.deepEqual(await f.open().start(id, own), []);
  await setStatus('Failed', { terminated: { exitCode: '7' } });
  await assert.rejects(f.open().inspect('container', id), coded('ENGINE_RESPONSE'));
  for (const [reason, code] of [['ErrImageNeverPull', 'IMAGE_NOT_LOCAL'], ['CreateContainerError', 'ENGINE_OPERATION']] as const) {
    await setStatus('Pending', { waiting: { reason } });
    await assert.rejects(f.open().start(id, own), coded(code));
  }
  await f.update(state => { delete state.objects[path]; });
  const missing = f.open();
  assert.equal(await missing.state(id, own), null);
  assert.equal(await missing.logs(id, own), '');
  await assert.rejects(missing.start(id, own), coded('OWNERSHIP_MISMATCH'));
});

void test('a missing run namespace or replaced claim blocks creation before any pod or alias write', async t => {
  const f = await cluster(t);
  const api = f.open();
  const network = await make(api, named('network'));
  const claim = await make(api, named('volume', { network }));
  const ref = parseId('volume', claim.id);
  const path = '/api/v1/namespaces/' + ref.namespace;
  await f.update(state => {
    lookup(state.objects, path + '/persistentvolumeclaims/' + ref.name).metadata.uid = randomUUID();
  });
  const before = (await f.calls('create')).length;
  const refused = { code: 'OWNERSHIP_MISMATCH', refused: true };
  await assert.rejects(make(api, workload(network.id, { mounts: [{ volume: claim.id, target: '/data' }] })), refused);
  await f.update(state => { delete state.objects[path]; });
  await assert.rejects(make(api, workload(network.id)), refused);
  await assert.rejects(make(api, named('volume', { network })), refused);
  assert.equal((await f.calls('create')).length, before);
});

void test('unusable marks cannot establish ownership and an invalid cluster identity is rejected', async t => {
  const f = await cluster(t);
  await f.update(state => { state.clusterUid = 'invalid'; });
  await assert.rejects(f.open().identify(), coded('ENGINE_RESPONSE'));
  await f.update(state => { state.clusterUid = randomUUID(); });
  const api = f.open();
  const request = named('network');
  const { id } = await make(api, request);
  const path = '/api/v1/namespaces/' + parseId('network', id).namespace;
  for (const annotation of [undefined, 'null', '{', '{"absent":"value"}']) {
    await f.update(state => {
      Object.assign(lookup(state.objects, path).metadata, { annotations: { 'io.sandbox/marks': annotation } });
    });
    assert.deepEqual((await api.inspect('network', id))?.labels, {});
    assert.deepEqual(await api.find('network', request.marks), []);
    await assert.rejects(api.remove('network', id, expected(request, id)), coded('OWNERSHIP_MISMATCH'));
  }
  assert.equal((await f.calls('delete')).length, 0);
});

void test('Kubernetes distinguishes command exit codes from transport failures and a stopped pod', async t => {
  const f = await cluster(t);
  const api = f.open();
  const network = await make(api, named('network'));
  const request = workload(network.id, { endpoints: [], network: { id: network.id } });
  const { id } = await make(api, request);
  const own = expected(request, id);
  await assert.rejects(api.exec(id, own, ['true']), coded('OWNERSHIP_MISMATCH'));
  assert.equal((await f.calls('exec')).length, 0);
  await api.start(id, own);
  assert.deepEqual(await api.exec(id, own, ['fixture-exit']), { stdout: '', stderr: '', code: 4 });
  await assert.rejects(api.exec(id, own, ['fixture-missing']), coded('OWNERSHIP_MISMATCH'));
  await assert.rejects(api.exec(id, own, ['fixture-failure']), coded('ENGINE_OPERATION'));
  const { namespace, name } = parseId('container', id);
  await f.update(state => {
    const pod = lookup(state.objects, '/api/v1/namespaces/' + namespace + '/pods/' + name);
    Object.assign(pod.metadata, { deletionTimestamp: '2026-01-01T00:00:00Z' });
  });
  await assert.rejects(api.exec(id, own, ['true']), coded('OWNERSHIP_MISMATCH'));
  assert.equal((await f.calls('exec')).length, 3);
});

void test('local kubectl discovery rejects incomplete configuration and bounded transport failures', async t => {
  const f = await cluster(t);
  const scenario = (name: string) => writeFile(join(f.base, 'state.json.scenario'), name);
  for (const options of [{}, { ...f.options, context: '' }, { ...f.options, kubeconfig: 'relative' },
    { ...f.options, kubectl: join(f.base, 'missing') }]) {
    await assert.rejects(openKubectl(options).pin(), coded('ENGINE_KUBECTL'));
  }
  for (const name of ['bad-view', 'bad-json', 'overflow']) {
    await scenario(name);
    await assert.rejects(openKubectl(f.options).local(), coded(name === 'bad-view' ? 'ENGINE_UNAVAILABLE' : 'ENGINE_RESPONSE'));
  }
  await scenario('');
  await f.update(state => { state.config = {}; });
  await assert.rejects(openKubectl({ kubectl: f.kubectl, context: 'test' }).local(), coded('ENGINE_RESPONSE'));
  await f.update(state => { state.config = view(); });
  const api = f.open();
  for (const name of ['offline', 'malformed', 'bad-response']) {
    await scenario(name);
    await assert.rejects(api.find('network', { id: 'test' }), coded(name === 'offline' ? 'ENGINE_UNAVAILABLE' : 'ENGINE_RESPONSE'));
  }
  assert.equal(distribution([{ spec: { providerID: 'k3s://local' } }]).name, 'k3s');
  assert.equal(loadCommand('test', { name: 'k3s' }), 'k3d image import test');
  assert.equal(loadCommand('test', { name: 'minikube', cluster: 'dev' }), 'minikube image load test --profile dev');
  assert.match(missingImage('test', distribution([])).message, /Load it into the cluster first/);
});

void test('policy and service errors, bounded gate conflicts and asynchronous deletion remain distinct', async t => {
  const f = await cluster(t, { callMs: 20000, goneMs: 0 });
  const scenario = (name: string) => writeFile(join(f.base, 'state.json.scenario'), name);
  const api = f.open();
  await scenario('networkpolicies');
  await assert.rejects(make(api, named('network')), /without its network policy/);
  await scenario('');
  const network = await make(api, named('network'));
  const pod = workload(network.id);
  await scenario('services');
  await assert.rejects(make(api, pod), coded('ENGINE_OPERATION'));
  await scenario('');
  const { id } = await make(api, pod);
  const own = expected(pod, id);
  await scenario('malformed');
  await assert.rejects(api.inspect('container', id), coded('ENGINE_RESPONSE'));
  await scenario('conflict');
  await assert.rejects(api.start(id, own), coded('ENGINE_OPERATION'));
  assert.equal((await f.calls('replace')).length, 4);
  await scenario('');
  await api.start(id, own);
  await scenario('log-error');
  assert.equal(await api.logs(id, own), '');
  await scenario('retained');
  await assert.rejects(api.remove('container', id, own), coded('ENGINE_TIMEOUT'));
  await scenario('gone');
  await api.remove('container', id, own);
  assert.equal((await f.calls('delete')).length, 2);
});

void test('pod start rechecks existence before and after ungating and bounds pending observations', async t => {
  const f = await cluster(t);
  const api = f.open();
  const network = await make(api, named('network'));
  const pod = workload(network.id);
  const { id } = await make(api, pod);
  const own = expected(pod, id);
  const { namespace, name } = parseId('container', id);
  const path = '/api/v1/namespaces/' + namespace + '/pods/' + name;
  const scenario = (name: string) => writeFile(join(f.base, 'state.json.scenario'), name);
  for (const n of [2, 3]) {
    await scenario('vanish-' + n);
    await assert.rejects(f.open().start(id, own), coded('OWNERSHIP_MISMATCH'));
    assert.equal((await f.calls('replace')).length, n - 2);
  }
  await scenario('');
  const set = (spec: object, status: object) => f.update(state => {
    Object.assign(lookup(state.objects, path), { spec, status });
  });
  await scenario('bad-gate');
  await assert.rejects(f.open().start(id, own), coded('ENGINE_RESPONSE'));
  await scenario('');
  await set({}, { containerStatuses: [{ name: 'workload', state: { waiting: { reason: 'ErrImageNeverPull' } } }] });
  await assert.rejects(f.open().start(id, own), coded('IMAGE_NOT_LOCAL'));
  await set({}, {});
  let now = Date.now();
  t.mock.method(Date, 'now', () => (now += 125_000));
  await assert.rejects(f.open().start(id, own), coded('ENGINE_TIMEOUT'));
  assert.equal((await f.calls('replace')).length, 1);
});

void test('an executable with a missing interpreter cannot report cluster readiness', async t => {
  const f = await cluster(t);
  const kubectl = join(f.base, 'no-interpreter');
  await writeFile(kubectl, '#!/' + randomUUID() + '\n', { mode: 0o700 });
  const provider = openKubectl({ ...f.options, kubectl });
  const pin = await provider.pin();
  assert.equal(pin.path, await realpath(kubectl));
  await assert.rejects(provider.local(), coded('ENGINE_UNAVAILABLE'));
  assert.deepEqual(await f.calls('get'), []);
});
