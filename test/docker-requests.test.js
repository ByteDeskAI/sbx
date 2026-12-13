import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { containerLauncher } from '../src/run/containers.js';
import { dockerBackend } from '../src/run/docker.ts';
import { workloadHealth } from '../src/run/probes.ts';
import { downRun, superviseRun } from '../src/run/supervisor.js';
import { runtimeValues } from '../src/run/values.js';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

// The requests in the golden file were recorded from the launcher as it was before engines were
// asked for neutral resources. The Docker adapter must keep sending exactly these for the same plans.
const golden = new URL('./fixtures/docker-requests.json', import.meta.url);
const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));
const ref = (name) => '$' + '{' + name + '}';

const plans = {
  lamp: { compose: 'services:\n  lamp:\n    image: busybox:1.37\n' },
  kiln: { compose: await readFile(new URL('./fixtures/kiln/compose.yaml', import.meta.url), 'utf8') },
  press: {
    compose: `services:
  press:
    image: example.invalid/press:2
    entrypoint: [/sbin/tini, --]
    command: [press, --roll, "4"]
    ports:
      - {target: 7400, app_protocol: http}
      - {target: 7401, protocol: udp}
    environment: {INK: black, SHEETS: 12, PROOF: "true"}
    volumes:
      - paper:/var/paper
      - {type: volume, source: plates, target: /plates, read_only: true, volume: {nocopy: true}}
    healthcheck:
      test: [CMD, press, status]
      interval: 1m30s
      timeout: 2s500ms
      retries: 7
      start_period: 10s
      start_interval: 250ms
    depends_on: [dryer]
  dryer:
    image: example.invalid/dryer:1
    healthcheck: {disable: true}
  folder:
    image: example.invalid/folder:1
    healthcheck: {test: [NONE]}
  bindery: {image: example.invalid/bindery:1}
volumes:
  paper:
  plates:
`,
    overlay: {
      apiVersion: 'sandbox/v1alpha1',
      services: {
        dryer: { probe: { kind: 'argv', argv: ['dryer', 'ready', '--quiet'] }, addEnv: { HEAT: 'low' } },
        bindery: { run: 'fake', replacement: 'stitcher' },
        stitcher: {
          run: 'container',
          workload: {
            image: 'example.invalid/stitcher:3', argv: ['stitch', ref('services.dryer.host') + ':80', ref('services.stitcher.port')],
            endpoint: { port: 7500, scheme: 'http' }, storage: [{ source: 'spool', target: '/spool', readOnly: true }],
            probe: { kind: 'tcp' }, env: { THREAD: 'waxed' },
          },
        },
        ledger: { run: 'container', workload: { image: 'example.invalid/ledger:9', env: { LEDGER_KEY: null } } },
      },
      environment: [
        { services: 'press', keep: ['INK', 'SHEETS', 'PROOF'] },
        { services: 'stitcher', keep: ['THREAD'] },
        { services: 'ledger', generate: { LEDGER_KEY: { id: 'ledger-key', bytes: 16, encoding: 'hex' } } },
      ],
    },
    // The image declares volumes of its own. One is already mounted by the plan.
    volumes: { 'example.invalid/press:2': ['/var/paper', '/var/cache/press'], 'example.invalid/ledger:9': ['/ledger'] },
  },
};

const hex = (text) => createHash('sha256').update(text).digest('hex');

// A daemon that answers what the adapter asks while it creates, starts and removes one run.
async function recordingDaemon(t, base, declared = {}) {
  const socket = join(base, 's');
  const objects = new Map();
  const requests = [];
  let created = 0;
  let port = 30_000;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const url = new URL(request.url, 'http://daemon.invalid');
    const path = url.pathname.replace('/v1.48', '');
    requests.push({ method: request.method, path: decodeURIComponent(request.url), ...(body !== undefined && { body }) });
    const reply = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const [, group, name, action] = path.split('/').map(decodeURIComponent);
    if (path === '/info') {
      return reply(200, { OSType: 'linux', ServerVersion: '28.0.0', OperatingSystem: 'Docker Desktop', ID: 'recording-daemon' });
    }
    if (group === 'images') {
      return reply(200, { Id: 'sha256:' + hex(name), Os: 'linux',
        Config: { Volumes: Object.fromEntries((declared[name] ?? []).map((target) => [target, {}])) } });
    }
    if (request.method === 'POST' && name === 'create') {
      const id = group === 'volumes' ? body.Name : hex('object-' + ++created);
      objects.set(id, { group, id, labels: body.Labels, state: 'created', body });
      return reply(201, group === 'volumes'
        ? { Name: id, Driver: 'local', CreatedAt: '2026-01-01T00:00:00Z', Labels: body.Labels } : { Id: id });
    }
    if (group === 'containers' && name === 'json') {
      const [id] = JSON.parse(url.searchParams.get('filters')).id;
      const item = objects.get(id);
      return reply(200, item?.group === 'containers'
        ? [{ Id: id, Labels: item.labels, State: item.state, Ports: item.reportedPorts ?? (item.ports?.length ? item.ports : null) }] : []);
    }
    const item = objects.get(name);
    if (item?.group !== group) return reply(404, { message: 'absent' });
    if (action === 'start') {
      item.state = 'running';
      item.ports = Object.keys(item.body.HostConfig.PortBindings).map((key) => {
        const [target, protocol] = key.split('/');
        return { PrivatePort: Number(target), Type: protocol, IP: '127.0.0.1', PublicPort: port++ };
      });
      return reply(204);
    }
    if (action === 'stop') {
      item.state = 'exited';
      return reply(204);
    }
    if (request.method === 'DELETE') {
      objects.delete(name);
      return reply(204);
    }
    if (group === 'networks') return reply(200, { Id: name, Labels: item.labels });
    return reply(200, { Name: name, Labels: item.labels, CreatedAt: '2026-01-01T00:00:00Z' });
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { socket, requests, objects };
}

// Run IDs, object tokens and generated values differ in every run. Each becomes its order of appearance.
function normalize(requests) {
  const seen = new Map();
  const name = (value, kind) => seen.get(value) ?? seen.set(value, `<${kind}-${seen.size + 1}>`).get(value);
  const text = JSON.stringify(requests)
    .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, (id) => name(id, 'uuid'))
    .replace(/LEDGER_KEY=[a-f0-9]{32}/g, 'LEDGER_KEY=<generated>');
  return JSON.parse(text);
}

async function record(t, { compose, overlay, volumes }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-requests-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, store, grantStore] = ['tree', 'runs', 'grants'].map((name) => join(base, name));
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), compose);
  if (overlay) await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay));
  const authority = { launcher, grantStore };
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  const daemon = await recordingDaemon(t, base, volumes);
  const engine = dockerBackend(daemon.socket);
  let sent;
  let journal;
  try {
    ({ record: journal } = await superviseRun({ tree }, authority, { store, engine }, async ({ plan, run }) => {
      const workloads = plan.workloads.filter(({ active, run: runner }) => active && runner === 'container');
      const values = runtimeValues(plan, new Map(workloads.map((workload) => [workload.id, workload])), new Map());
      const containers = containerLauncher(run, engine, values);
      await containers.prepare(workloads);
      for (const workload of workloads) await containers.start(workload, workloadHealth(workload, values));
    }));
    sent = structuredClone(daemon.requests);
    assert.deepEqual((await downRun({ store, tree, id: journal.id, engine })).issues, []);
    assert.equal(daemon.objects.size, 0);
  } finally {
    engine.close();
  }
  return { requests: normalize(daemon.requests), sent, journal };
}

test('the Docker adapter sends the same requests as before engines were asked for neutral resources', async (t) => {
  const recorded = {};
  for (const [name, plan] of Object.entries(plans)) recorded[name] = (await record(t, plan)).requests;
  if (process.env.SBX_RECORD_DOCKER_REQUESTS === '1') {
    await writeFile(golden, JSON.stringify(recorded, null, 2) + '\n');
    return t.skip('recorded the golden requests');
  }
  const expected = JSON.parse(await readFile(golden, 'utf8'));
  assert.deepEqual(Object.keys(recorded), Object.keys(expected));
  for (const [name, requests] of Object.entries(recorded)) {
    const creates = requests.filter(({ method, path }) => method === 'POST' && path.includes('/create'));
    assert.ok(creates.length >= 2, name);
    // Field order is compared too: the bodies are identical byte for byte once the run's IDs are named.
    assert.equal(JSON.stringify(requests, null, 2), JSON.stringify(expected[name], null, 2), name);
  }
  const bodies = JSON.stringify(expected.press);
  for (const field of ['Entrypoint', 'StartInterval', 'NoCopy', '7401/udp', 'Aliases', '/var/cache/press']) {
    assert.ok(bodies.includes(field), `the golden plans reach ${field}`);
  }
});

const creates = (requests) => requests.filter(({ method, path }) => method === 'POST' && path.includes('/create'));
const sha256 = (value) => ({ sha256: createHash('sha256').update(JSON.stringify(value)).digest('hex') });

test('the journal holds each Docker intent as it was sent, with run values kept as digests', async (t) => {
  const { sent, journal } = await record(t, plans.press);
  const made = creates(sent);
  assert.deepEqual(journal.resources.map(({ kind, intent }) => [kind, intent.engine, intent.kind]),
    made.map(({ path }) => path.split('/')[2]).map((group) => (group === 'containers'
      ? ['container', 'docker', 'workload'] : [group.slice(0, -1), 'docker', group.slice(0, -1)])));
  for (const [index, { path, body }] of made.entries()) {
    const { name, intent } = journal.resources[index];
    assert.ok(path.endsWith(name) || body.Name === name, name);
    // What a reviewer reads in the journal is what the daemon received, field for field.
    const sealed = Object.fromEntries(['Cmd', 'Entrypoint', 'Env', 'Healthcheck'].filter((key) => key in body)
      .map((key) => [key, sha256(body[key])]));
    assert.deepEqual(intent.body, intent.kind === 'workload' ? { ...body, ...sealed } : body, name);
  }
  const text = JSON.stringify(journal);
  const key = /LEDGER_KEY=([a-f0-9]{32})/.exec(JSON.stringify(sent))[1];
  for (const value of [key, 'INK=black', 'waxed', 'tini']) assert.ok(!text.includes(value), value);
  for (const structure of ['"NetworkMode"', '"Mounts"', '"PortBindings"', '"HostIp":"127.0.0.1"', 'io.sandbox.run']) {
    assert.ok(text.includes(structure), structure);
  }
});

test('Docker engine options add only the fields they name to the same requests', async (t) => {
  const overlay = { apiVersion: 'sandbox/v1alpha1', services: { lamp: { engineOptions: {
    docker: { memory: '512m', cpus: 2, tmpfs: { '/tmp': { size: '8m' } }, platform: 'linux/arm64', user: '1000', stopSignal: 'SIGINT' },
    kubernetes: { resources: { cpu: '500m' } },
  } } } };
  const { requests } = await record(t, { ...plans.lamp, overlay });
  const expected = JSON.parse(await readFile(golden, 'utf8')).lamp;
  const container = expected.find(({ path }) => path.includes('/containers/create'));
  container.path += '&platform=linux/arm64';
  Object.assign(container.body.HostConfig, { Memory: 536870912, NanoCpus: 2e9, Tmpfs: { '/tmp': 'size=8388608' } });
  Object.assign(container.body, { User: '1000', StopSignal: 'SIGINT' });
  assert.deepEqual(requests, expected);
});

test('Docker reports null Ports for a started workload with no exposed or published ports', async (t) => {
  await record(t, { compose: 'services:\n  worker: {image: "example.invalid/worker:1"}\n', volumes: {} });
});

test('Docker rejects malformed port entries without treating them as zero publications', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ports-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const daemon = await recordingDaemon(t, base);
  const engine = dockerBackend(daemon.socket);
  t.after(() => engine.close());
  const id = hex('worker');
  const labels = { 'io.sandbox.run': 'fixture' };
  const item = { group: 'containers', labels, body: { HostConfig: { PortBindings: {} } } };
  daemon.objects.set(id, item);
  for (const entry of [null, { PublicPort: '8080', PrivatePort: 80, Type: 'tcp', IP: '127.0.0.1' }]) {
    item.reportedPorts = [entry];
    await assert.rejects(engine.start(id, { id, labels }), { code: 'ENGINE_RESPONSE' });
  }
});
