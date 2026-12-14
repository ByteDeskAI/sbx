import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import planSchema from '../schema/plan-v1.json' with { type: 'json' };
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { walkPlan } from '../src/plan/walk.ts';
import { checkIntent, dockerEngineOptions, planIntent } from '../src/run/docker-intents.ts';
import { dockerBackend } from '../src/run/docker.ts';
import { engineOptionErrors, runtimeProviders } from '../src/run/providers.ts';
import { downRun, superviseRun } from '../src/run/supervisor.js';
import { containerLauncher } from '../src/run/containers.js';
import { runtimeValues } from '../src/run/values.js';
import { resolveCapabilities } from '../src/trust/capabilities.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { FakeEngine } from './conformance/fakes.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));
const docker = runtimeProviders.get('docker');
const compose = 'services:\n  lamp:\n    image: busybox:1.37\n  moth:\n    image: busybox:1.37\n';
const tuning = {
  memory: '512m', shmSize: '64m', cpus: 1.5, pidsLimit: 256, ulimits: { nofile: { soft: 1024, hard: 4096 } },
  tmpfs: { '/tmp': { size: '16m' }, '/run/lock': {} }, platform: 'linux/arm64', stopSignal: 'SIGINT', user: '1000:1000',
};

// Each of these would weaken a safety rule. None is on the allow-list, under any spelling.
const unsafe = [
  { privileged: true }, { Privileged: true }, { network: 'host' }, { networkMode: 'host' }, { NetworkMode: 'host' },
  { pid: 'host' }, { pidMode: 'host' }, { ipc: 'host' }, { ipcMode: 'host' }, { uts: 'host' }, { userns: 'host' },
  { capAdd: ['SYS_ADMIN'] }, { CapAdd: ['ALL'] }, { capabilities: ['NET_ADMIN'] }, { securityOpt: ['seccomp=unconfined'] },
  { binds: ['/:/host'] }, { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] }, { volumes: ['/etc:/etc'] },
  { mounts: [{ type: 'bind', source: '/', target: '/host' }] }, { volumesFrom: ['other'] },
  { devices: ['/dev/sda'] }, { Devices: [{ PathOnHost: '/dev/kmsg' }] }, { deviceCgroupRules: ['a *:* rwm'] },
  { ports: ['0.0.0.0:80:80'] }, { publish: ['80:80'] }, { PortBindings: {} }, { publishAllPorts: true },
  { labels: { 'io.sandbox.run': 'another' } }, { Labels: {} }, { extraHosts: ['host.docker.internal:host-gateway'] },
  { cgroupParent: '/' }, { runtime: 'runc' }, { sysctls: { 'net.ipv4.ip_forward': '1' } }, { restart: 'always' },
  { hostConfig: { Privileged: true } }, { HostConfig: { Privileged: true } },
  // A listed option cannot smuggle one in either.
  { tmpfs: { '/tmp': { options: 'exec,suid' } } }, { tmpfs: { '/tmp': 'exec' } }, { tmpfs: { '/../host': {} } }, { tmpfs: { relative: {} } },
  { user: 'root --privileged' }, { platform: 'linux/amd64&name=other' }, { platform: 'windows/amd64' }, { stopSignal: 'SIGSTOP' },
  { memory: '-1' }, { memory: 512 }, { cpus: 0 }, { pidsLimit: -1 }, { ulimits: { unknown: { soft: 1, hard: 1 } } },
  { ulimits: { nofile: { soft: 1, hard: 1, extra: 1 } } },
];

const name = 'workbench-run-11111111-1111-4111-8111-111111111111-44444444-4444-4444-8444-444444444444';
const marks = { 'io.sandbox.store': 's', 'io.sandbox.run': 'r', 'io.sandbox.generation': 'g', 'io.sandbox.object': 'o' };
const request = (extra) => ({
  kind: 'workload', name, marks, image: 'sha256:' + 'a'.repeat(64), argv: ['serve'], env: { LAMP: 'lit' },
  network: { id: 'b'.repeat(64), aliases: ['lamp'] }, mounts: [{ volume: name, target: '/data' }],
  endpoints: [{ target: 8080, protocol: 'tcp', host: '127.0.0.1', port: 'auto' }], ...extra,
});

async function fixture(t, overlay) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-engine-options-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, store, grantStore] = ['tree', 'runs', 'grants'].map((part) => join(base, part));
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), compose);
  const f = { base, tree, store, authority: { launcher, grantStore } };
  f.overlay = (services) => writeFile(join(tree, 'sandbox.yaml'),
    JSON.stringify({ apiVersion: 'sandbox/v1alpha1', services }, null, 2));
  f.enroll = async () => enrollTrust({ tree }, f.authority, (await reviewTrust({ tree }, f.authority)).reviewId);
  if (overlay) await f.overlay(overlay);
  return f;
}

test('the Docker allow-list holds only harmless tuning, and each option has one place in the request', () => {
  assert.deepEqual(Object.keys(dockerEngineOptions.properties).sort(),
    ['cpus', 'memory', 'pidsLimit', 'platform', 'shmSize', 'stopSignal', 'tmpfs', 'ulimits', 'user']);
  assert.equal(dockerEngineOptions.additionalProperties, false);
  assert.equal(docker.engineOptions, dockerEngineOptions);
  assert.equal(engineOptionErrors(docker, tuning), null);
  assert.equal(engineOptionErrors(docker, {}), null);

  const plain = planIntent(request());
  const tuned = planIntent(request({ engineOptions: tuning }));
  assert.deepEqual(planIntent(request({ engineOptions: {} })), plain);
  const { Memory, ShmSize, NanoCpus, PidsLimit, Ulimits, Tmpfs, ...host } = tuned.body.HostConfig;
  assert.deepEqual({ Memory, ShmSize, NanoCpus, PidsLimit, Ulimits, Tmpfs }, {
    Memory: 512 * 2 ** 20, ShmSize: 64 * 2 ** 20, NanoCpus: 1_500_000_000, PidsLimit: 256,
    Ulimits: [{ Name: 'nofile', Soft: 1024, Hard: 4096 }], Tmpfs: { '/tmp': 'size=16777216', '/run/lock': '' },
  });
  const { User, StopSignal, HostConfig, ...body } = tuned.body;
  assert.deepEqual([User, StopSignal, tuned.platform], ['1000:1000', 'SIGINT', 'linux/arm64']);
  // Nothing else moves: the network, the mounts, the publications and the marks are as without options.
  const { HostConfig: plainHost, ...plainBody } = plain.body;
  assert.deepEqual([host, body], [plainHost, plainBody]);
  assert.deepEqual(tuned.body.Labels, marks);
  assert.equal(checkIntent(tuned), tuned);
});

test('the Docker schema refuses every option that could weaken a safety rule', () => {
  for (const options of unsafe) {
    assert.notEqual(engineOptionErrors(docker, options), null, JSON.stringify(options));
    assert.throws(() => planIntent(request({ engineOptions: options })), { code: 'ENGINE_OPTIONS' }, JSON.stringify(options));
    assert.throws(() => planIntent(request({ engineOptions: { ...tuning, ...options } })), { code: 'ENGINE_OPTIONS' });
  }
  // A type that owns no schema takes no engine options at all.
  assert.equal(engineOptionErrors(runtimeProviders.get('native'), {}), null);
  assert.notEqual(engineOptionErrors(runtimeProviders.get('native'), { nice: 5 }), null);
});

test('Docker refuses an unsafe request at plan and a forged intent at create, before it sends anything', async () => {
  const refused = [
    { network: { id: 'host', aliases: [] } }, { network: { id: 'bridge', aliases: [] } }, { network: undefined },
    { network: { id: 'b'.repeat(64), aliases: [], mode: 'host' } },
    { mounts: [{ volume: '/etc', target: '/host' }] }, { mounts: [{ volume: name, target: '/data', bind: '/etc' }] },
    { endpoints: [{ target: 80, protocol: 'tcp', host: '0.0.0.0', port: 'auto' }] },
    { endpoints: [{ target: 80, protocol: 'tcp', host: '::', port: 8080 }] },
    { endpoints: [{ target: 80, protocol: 'tcp', port: 'auto' }] },
    { endpoints: [{ target: 80, protocol: 'tcp', host: '127.0.0.1', port: 'auto', hostIp: '0.0.0.0' }] },
    { image: 'busybox:latest' }, { privileged: true }, { labels: {} }, { marks: undefined }, { name: 'lamp' },
  ];
  for (const change of refused) assert.throws(() => planIntent(request(change)), { code: 'ENGINE_REQUEST' }, JSON.stringify(change));
  for (const kind of ['network', 'volume']) {
    assert.throws(() => planIntent({ kind, name, marks, driver: 'host' }), { code: 'ENGINE_REQUEST' });
    assert.throws(() => planIntent({ kind, name, marks, engineOptions: {} }), { code: 'ENGINE_REQUEST' });
  }
  assert.throws(() => planIntent({ kind: 'image', name, marks }), { code: 'ENGINE_REQUEST' });
  // An sbx-chosen port is still a loopback port.
  assert.deepEqual(planIntent(request({ endpoints: [{ target: 80, protocol: 'udp', host: '127.0.0.1', port: 4815 }] }))
    .body.HostConfig.PortBindings, { '80/udp': [{ HostIp: '127.0.0.1', HostPort: '4815' }] });

  const good = planIntent(request({ engineOptions: tuning }));
  const change = (edit) => {
    const copy = structuredClone(good);
    edit(copy);
    return copy;
  };
  const forged = [
    change((intent) => { intent.body.HostConfig.Privileged = true; }),
    change((intent) => { intent.body.HostConfig.NetworkMode = 'host'; }),
    change((intent) => { intent.body.HostConfig.PidMode = 'host'; }),
    change((intent) => { intent.body.HostConfig.CapAdd = ['SYS_ADMIN']; }),
    change((intent) => { intent.body.HostConfig.Binds = ['/:/host']; }),
    change((intent) => { intent.body.HostConfig.Devices = [{ PathOnHost: '/dev/kmsg' }]; }),
    change((intent) => { intent.body.HostConfig.Mounts[0] = { Type: 'bind', Source: '/etc', Target: '/host' }; }),
    change((intent) => { intent.body.HostConfig.Mounts[0].Source = 'someone-elses-volume'; }),
    change((intent) => { intent.body.HostConfig.PortBindings['8080/tcp'][0].HostIp = '0.0.0.0'; }),
    change((intent) => { intent.body.HostConfig.PortBindings['8080/tcp'].push({ HostIp: '0.0.0.0', HostPort: '' }); }),
    change((intent) => { intent.body.NetworkingConfig.EndpointsConfig.host = {}; }),
    change((intent) => { intent.body.NetworkDisabled = false; }),
    change((intent) => { intent.platform = 'linux/amd64&name=other'; }),
    change((intent) => { intent.path = '/containers/other/update'; }),
    change((intent) => { intent.engine = 'podman'; }), change((intent) => { intent.name = 'lamp'; }),
    { ...planIntent({ kind: 'network', name, marks }), body: { Name: name, Driver: 'host', Labels: marks } },
    change((intent) => { intent.kind = 'network'; }),
    (() => { const intent = planIntent({ kind: 'volume', name, marks }); intent.body.DriverOpts = { device: '/' }; return intent; })(),
  ];
  // The socket does not exist. A forged intent fails on the check and never on the connection.
  const engine = dockerBackend(join(tmpdir(), 'sbx-no-such-socket'));
  try {
    for (const intent of forged) {
      assert.throws(() => checkIntent(intent), { code: 'ENGINE_REQUEST' }, JSON.stringify(intent).slice(0, 300));
      await assert.rejects(engine.create(intent), { code: 'ENGINE_REQUEST' });
    }
    await assert.rejects(engine.create(good), { code: 'ENGINE_UNAVAILABLE' });
  } finally {
    engine.close();
  }
});

test('the overlay takes engine options per workload, checks each against its engine, and warns about an unknown one', async (t) => {
  const f = await fixture(t);
  const bare = await compilePlan({ tree: f.tree });
  assert.ok(!('warnings' in bare) && bare.workloads.every((workload) => !('engineOptions' in workload)));

  await f.overlay({ lamp: { engineOptions: { docker: tuning, nomad: { resources: { cpu: '500m', memory: 'synthetic-512Mi' } } } } });
  const plan = await compilePlan({ tree: f.tree });
  const [lamp, moth] = plan.workloads;
  assert.deepEqual(lamp.engineOptions, { docker: tuning, nomad: { resources: { cpu: '500m', memory: 'synthetic-512Mi' } } });
  assert.ok(!('engineOptions' in moth));
  assert.deepEqual(plan.warnings.map(({ code, workload, engine, location: { file } }) => [code, workload, engine, file]),
    [['ENGINE_OPTIONS_IGNORED', 'lamp', 'nomad', 'sandbox.yaml']]);
  assert.ok(plan.warnings[0].location.line > 1);
  // Everything else in the plan is as without them.
  const { warnings, ...rest } = plan;
  const strip = ({ engineOptions, ...workload }) => workload;
  assert.equal(JSON.stringify({ ...rest, workloads: rest.workloads.map(strip) }).replaceAll('"sandbox.yaml"', 'null'),
    JSON.stringify({ ...bare, workloads: bare.workloads.map(strip) }).replaceAll('"sandbox.yaml"', 'null'));

  // The walk reaches every scalar, so the report shows the option names and no value.
  const seen = [];
  assert.equal(JSON.stringify(walkPlan(plan, { raw: (data, at) => void seen.push([at.join('.'), data]) })), JSON.stringify(plan));
  assert.ok(seen.some(([at, data]) => at === 'workloads.lamp.engineOptions.docker.ulimits.nofile.hard' && data === 4096));
  const report = planReport(plan, true);
  assert.deepEqual(report.workloads[0].engineOptions.nomad, { resources: { cpu: '[redacted]', memory: '[redacted]' } });
  assert.deepEqual(Object.keys(report.workloads[0].engineOptions.docker), Object.keys(tuning));
  assert.ok(!JSON.stringify(report).includes('synthetic-512Mi'));
  assert.deepEqual(report.warnings, plan.warnings);
  const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
  ajv.addSchema(planSchema);
  for (const [definition, value] of [['compiled', plan], ['report', report], ['compiled', bare]]) {
    const validate = ajv.compile({ $ref: `${planSchema.$id}#/definitions/${definition}` });
    assert.ok(validate(JSON.parse(JSON.stringify(value))), ajv.errorsText(validate.errors));
  }

  // An option off the allow-list fails at the field, whichever engine is bound.
  for (const [options, line] of [[{ privileged: true }, 'privileged'], [{ memory: '512m', capAdd: ['ALL'] }, 'capAdd'],
    [{ tmpfs: { '/tmp': { options: 'exec' } } }, 'options']]) {
    await f.overlay({ lamp: { engineOptions: { docker: options } } });
    const error = await compilePlan({ tree: f.tree }).then(() => assert.fail('must be refused'), (failure) => failure);
    assert.equal(error.code, 'INVALID_ENGINE_OPTIONS', JSON.stringify(options));
    const text = JSON.stringify({ apiVersion: 'sandbox/v1alpha1', services: { lamp: { engineOptions: { docker: options } } } }, null, 2);
    assert.equal(error.location.file, 'sandbox.yaml');
    assert.ok(text.split('\n')[error.location.line - 1].includes(line), `${line} at line ${error.location.line}`);
  }
  // Native takes none. A workload that does not run takes none either.
  await f.overlay({ lamp: { engineOptions: { native: { nice: 5 } } } });
  await assert.rejects(compilePlan({ tree: f.tree }), { code: 'INVALID_ENGINE_OPTIONS' });
  await f.overlay({ lamp: { run: 'exclude', reason: 'unused', engineOptions: { docker: {} } } });
  await assert.rejects(compilePlan({ tree: f.tree }), { code: 'INVALID_RUNNER_FIELD' });
  for (const broken of [{ docker: 'fast' }, { Docker: {} }, {}, []]) {
    await f.overlay({ lamp: { engineOptions: broken } });
    await assert.rejects(compilePlan({ tree: f.tree }), { code: 'INVALID_OVERLAY' }, JSON.stringify(broken));
  }
});

test('engine options are part of what trust reviews: a change needs a new grant', async (t) => {
  const f = await fixture(t);
  const rows = async () => (await resolveCapabilities(await compilePlan({ tree: f.tree }), [], [f.tree]))
    .map(({ capability }) => JSON.stringify(capability));
  const before = await rows();
  const first = await f.enroll();
  assert.ok(!before.some((row) => row.includes('engineOptions')));

  await f.overlay({ lamp: { engineOptions: { docker: { memory: '512m' } } } });
  await assert.rejects(checkTrust({ tree: f.tree }, f.authority), { code: 'TRUST_ENGINE_OPTIONS' });
  const after = await rows();
  // One row is added. Every other row is the same, so a plan without options keeps its grant.
  assert.deepEqual(after.filter((row) => !row.includes('"engineOptions"')), before);
  assert.equal(after.length, before.length + 1);
  const review = await reviewTrust({ tree: f.tree }, f.authority);
  assert.deepEqual(review.capabilities.filter(({ kind }) => kind === 'engineOptions'),
    [{ kind: 'engineOptions', id: 'lamp', scope: { engine: 'docker' }, detail: '[redacted]' }]);
  const second = await f.enroll();
  assert.notEqual(second.grantId, first.grantId);
  assert.equal((await checkTrust({ tree: f.tree }, f.authority)).approved, true);

  for (const changed of [{ docker: { memory: '1g' } }, { docker: { memory: '512m', user: '0' } },
    { docker: { memory: '512m' }, nomad: { hostNetwork: true } }]) {
    await f.overlay({ lamp: { engineOptions: changed } });
    await assert.rejects(checkTrust({ tree: f.tree }, f.authority), { code: 'TRUST_ENGINE_OPTIONS' }, JSON.stringify(changed));
  }
  // A grant covers a plan that asks for less.
  await rm(join(f.tree, 'sandbox.yaml'));
  assert.equal((await checkTrust({ tree: f.tree }, f.authority)).approved, true);
});

test('a workload gets only the options of the engine that runs it', async (t) => {
  const f = await fixture(t, { lamp: { engineOptions: { docker: { memory: '512m' }, kubernetes: { resources: {} } } } });
  await f.enroll();
  const engine = new FakeEngine();
  const requests = [];
  const plan = engine.plan.bind(engine);
  engine.plan = (asked) => { requests.push(...asked); return plan(asked); };
  const start = (type) => superviseRun({ tree: f.tree }, f.authority, { store: f.store, engine }, async ({ plan: compiled, run }) => {
    engine.type = type;
    const workloads = compiled.workloads.filter(({ id }) => id === 'lamp');
    const containers = containerLauncher(run, engine, runtimeValues(compiled, new Map(), new Map()));
    await containers.prepare(workloads);
    for (const workload of workloads) await containers.start(workload);
  });
  // The fake has no options of its own in the plan, so it is asked for none.
  const { record } = await start('fake');
  assert.deepEqual(requests.map(({ kind }) => kind), ['network', 'workload']);
  assert.deepEqual(Object.keys(requests[0]).sort(), ['kind', 'marks', 'name']);
  assert.equal(requests[1].engineOptions, undefined);
  assert.deepEqual((await downRun({ store: f.store, tree: f.tree, id: record.id, engine })).issues, []);
  // An engine of the named type gets its own options and no other engine's. The fake refuses any.
  requests.length = 0;
  const failure = await start('docker').then(() => assert.fail('the fake takes no options'), (error) => error);
  assert.equal(failure.code, 'ENGINE_OPTIONS');
  assert.deepEqual(requests.at(-1).engineOptions, { memory: '512m' });
  // The refusal came from plan: no intent for the workload was journaled, and the network is gone again.
  assert.deepEqual(failure.issues, []);
  assert.equal(engine.objects.size, 0);
});
