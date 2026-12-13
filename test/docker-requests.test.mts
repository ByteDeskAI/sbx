import type { TestContext } from 'node:test';
import type { DockerIntent } from '../src/run/docker-contracts.ts';
interface Body { Name?: string; Labels?: object; HostConfig?: { PortBindings?: object } }
interface Request { method: string; path: string; body?: Body }
interface Item {
  group: string; id?: string; labels: object; state?: string; body: Body;
  reportedPorts?: unknown[]; ports?: object[];
}
type Volumes = Record<string, string[]>;
interface Scenario { compose: string; overlay?: object; volumes?: Volumes }
interface Journal { id: string; resources: { kind: string; name: string; intent: DockerIntent }[] }
interface Stage { run: object; plan: { workloads: (Parameters<typeof workloadHealth>[0] & { active: boolean })[] } }
function isBody(value: unknown): value is Body {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    (!('Name' in value) || typeof value.Name === 'string') &&
    (!('Labels' in value) || (!!value.Labels && typeof value.Labels === 'object')) &&
    (!('HostConfig' in value) || (!!value.HostConfig && typeof value.HostConfig === 'object' &&
      (!('PortBindings' in value.HostConfig) || typeof value.HostConfig.PortBindings === 'object')));
}
function isRequests(value: unknown): value is Request[] {
  return Array.isArray(value) && value.every((row: unknown) => row && typeof row === 'object' &&
    'method' in row && typeof row.method === 'string' && 'path' in row && typeof row.path === 'string' &&
    (!('body' in row) || isBody(row.body)));
}
function isJournal(value: unknown): value is Journal {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' &&
    'resources' in value && Array.isArray(value.resources) && value.resources.every((row: unknown) =>
      row && typeof row === 'object' && 'kind' in row && typeof row.kind === 'string' &&
      'name' in row && typeof row.name === 'string' && 'intent' in row && row.intent && typeof row.intent === 'object' &&
      'engine' in row.intent && row.intent.engine === 'docker' && 'kind' in row.intent && 'body' in row.intent);
}
async function snapshots(): Promise<Record<string, Request[]>> {
  const value: unknown = JSON.parse(await readFile(golden, 'utf8'));
  assert.ok(value && typeof value === 'object');
  return Object.fromEntries(Object.entries(value).map(([name, rows]) => {
    assert.ok(isRequests(rows));
    return [name, rows];
  }));
}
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
const ref = (name: string) => '$' + '{' + name + '}';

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

const hex = (text: string) => createHash('sha256').update(text).digest('hex');

// A daemon that answers what the adapter asks while it creates, starts and removes one run.
async function recordingDaemon(t: TestContext, base: string, declared: Volumes = {}) {
  const socket = join(base, 's');
  const objects = new Map<string, Item>();
  const requests: Request[] = [];
  let created = 0;
  let port = 30_000;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      assert.ok(Buffer.isBuffer(chunk));
      chunks.push(chunk);
    }
    assert.ok(request.url && request.method);
    const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    assert.ok(body === undefined || isBody(body));
    const url = new URL(request.url, 'http://daemon.invalid');
    const path = url.pathname.replace('/v1.48', '');
    requests.push({ method: request.method, path: decodeURIComponent(request.url), ...(body !== undefined && { body }) });
    const reply = (status: number, value?: object) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const [, group = '', name = '', action] = path.split('/').map(decodeURIComponent);
    if (path === '/info') {
      return reply(200, { OSType: 'linux', ServerVersion: '28.0.0', OperatingSystem: 'Docker Desktop', ID: 'recording-daemon' });
    }
    if (group === 'images') {
      return reply(200, { Id: 'sha256:' + hex(name), Os: 'linux',
        Config: { Volumes: Object.fromEntries((declared[name] ?? []).map((target) => [target, {}])) } });
    }
    if (request.method === 'POST' && name === 'create') {
      assert.ok(body && body.Labels);
      const id = group === 'volumes' ? body.Name : hex('object-' + ++created);
      assert.ok(id);
      objects.set(id, { group, id, labels: body.Labels, state: 'created', body });
      return reply(201, group === 'volumes'
        ? { Name: id, Driver: 'local', CreatedAt: '2026-01-01T00:00:00Z', Labels: body.Labels } : { Id: id });
    }
    if (group === 'containers' && name === 'json') {
      const filters: unknown = JSON.parse(url.searchParams.get('filters') ?? 'null');
      assert.ok(filters && typeof filters === 'object' && 'id' in filters && Array.isArray(filters.id));
      const id: unknown = filters.id[0];
      assert.ok(typeof id === 'string');
      const item = objects.get(id);
      return reply(200, item?.group === 'containers'
        ? [{ Id: id, Labels: item.labels, State: item.state, Ports: item.reportedPorts ?? (item.ports?.length ? item.ports : null) }] : []);
    }
    const item = objects.get(name);
    if (item?.group !== group) return reply(404, { message: 'absent' });
    if (action === 'start') {
      assert.ok(item.body.HostConfig?.PortBindings);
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
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { socket, requests, objects };
}

// Run IDs, object tokens and generated values differ in every run. Each becomes its order of appearance.
function normalize(requests: Request[]): Request[] {
  const seen = new Map<string, string>();
  const name = (value: string, kind: string): string => {
    const marker = seen.get(value) ?? `<${kind}-${seen.size + 1}>`;
    seen.set(value, marker);
    return marker;
  };
  const text = JSON.stringify(requests)
    .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, (id: string) => name(id, 'uuid'))
    .replace(/LEDGER_KEY=[a-f0-9]{32}/g, 'LEDGER_KEY=<generated>');
  const rows: unknown = JSON.parse(text);
  assert.ok(isRequests(rows));
  return rows;
}

async function record(t: TestContext, { compose, overlay, volumes }: Scenario) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-requests-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), compose);
  if (overlay) await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay));
  const authority = { launcher, grantStore };
  const review: unknown = await reviewTrust({ tree }, authority);
  assert.ok(review && typeof review === 'object' && 'reviewId' in review && typeof review.reviewId === 'string');
  const { reviewId } = review;
  await enrollTrust({ tree }, authority, reviewId);
  const daemon = await recordingDaemon(t, base, volumes);
  const engine = dockerBackend(daemon.socket);
  let sent;
  let journal: Journal;
  try {
    const started: unknown = await superviseRun({ tree }, authority, { store, engine, events: undefined, processes: undefined, preflight: undefined }, async ({ plan, run }: Stage) => {
      const workloads = plan.workloads.filter(({ active, run: runner }) => active && runner === 'container');
      const values = runtimeValues(plan, new Map(workloads.map((workload) => [workload.id, workload])), new Map());
      const containers = containerLauncher(run, engine, values, undefined, undefined, undefined);
      await containers.prepare(workloads);
      for (const workload of workloads) await containers.start(workload, workloadHealth(workload, values));
    });
    assert.ok(started && typeof started === 'object' && 'record' in started && isJournal(started.record));
    journal = started.record;
    sent = structuredClone(daemon.requests);
    const stopped: unknown = await downRun({ store, tree, id: journal.id, engine });
    assert.ok(stopped && typeof stopped === 'object' && 'issues' in stopped);
    assert.deepEqual(stopped.issues, []);
    assert.equal(daemon.objects.size, 0);
  } finally {
    engine.close();
  }
  return { requests: normalize(daemon.requests), sent, journal };
}

void test('the Docker adapter sends the same requests as before engines were asked for neutral resources', async (t) => {
  const recorded: Record<string, Request[]> = {};
  for (const [name, plan] of Object.entries(plans)) recorded[name] = (await record(t, plan)).requests;
  if (process.env['SBX_RECORD_DOCKER_REQUESTS'] === '1') {
    await writeFile(golden, JSON.stringify(recorded, null, 2) + '\n');
    return t.skip('recorded the golden requests');
  }
  const expected = await snapshots();
  assert.deepEqual(Object.keys(recorded), Object.keys(expected));
  for (const [name, requests] of Object.entries(recorded)) {
    const creates = requests.filter(({ method, path }) => method === 'POST' && path.includes('/create'));
    assert.ok(creates.length >= 2, name);
    // Field order is compared too: the bodies are identical byte for byte once the run's IDs are named.
    assert.equal(JSON.stringify(requests, null, 2), JSON.stringify(expected[name], null, 2), name);
  }
  const bodies = JSON.stringify(expected['press']);
  for (const field of ['Entrypoint', 'StartInterval', 'NoCopy', '7401/udp', 'Aliases', '/var/cache/press']) {
    assert.ok(bodies.includes(field), `the golden plans reach ${field}`);
  }
});

const creates = (requests: Request[]) => requests.filter(({ method, path }) => method === 'POST' && path.includes('/create'));
const sha256 = (value: unknown) => ({ sha256: createHash('sha256').update(JSON.stringify(value)).digest('hex') });

void test('the journal holds each Docker intent as it was sent, with run values kept as digests', async (t) => {
  const { sent, journal } = await record(t, plans.press);
  const made = creates(sent);
  assert.deepEqual(journal.resources.map(({ kind, intent }) => [kind, intent.engine, intent.kind]),
    made.map(({ path }) => path.split('/')[2] ?? '').map((group) => (group === 'containers'
      ? ['container', 'docker', 'workload'] : [group.slice(0, -1), 'docker', group.slice(0, -1)])));
  for (const [index, { path, body }] of made.entries()) {
    const resource = journal.resources[index];
    assert.ok(resource && body);
    const { name, intent } = resource;
    assert.ok(path.endsWith(name) || body.Name === name, name);
    // What a reviewer reads in the journal is what the daemon received, field for field.
    const sealed = Object.fromEntries(['Cmd', 'Entrypoint', 'Env', 'Healthcheck'].filter((key) => key in body)
      .map((key) => [key, sha256(Reflect.get(body, key))]));
    assert.deepEqual(intent.body, intent.kind === 'workload' ? { ...body, ...sealed } : body, name);
  }
  const text = JSON.stringify(journal);
  const key = /LEDGER_KEY=([a-f0-9]{32})/.exec(JSON.stringify(sent))?.[1];
  assert.ok(key);
  for (const value of [key, 'INK=black', 'waxed', 'tini']) assert.ok(!text.includes(value), value);
  for (const structure of ['"NetworkMode"', '"Mounts"', '"PortBindings"', '"HostIp":"127.0.0.1"', 'io.sandbox.run']) {
    assert.ok(text.includes(structure), structure);
  }
});

void test('Docker engine options add only the fields they name to the same requests', async (t) => {
  const overlay = { apiVersion: 'sandbox/v1alpha1', services: { lamp: { engineOptions: {
    docker: { memory: '512m', cpus: 2, tmpfs: { '/tmp': { size: '8m' } }, platform: 'linux/arm64', user: '1000', stopSignal: 'SIGINT' },
    kubernetes: { resources: { cpu: '500m' } },
  } } } };
  const { requests } = await record(t, { ...plans.lamp, overlay });
  const expected = (await snapshots())['lamp'];
  assert.ok(expected);
  const container = expected.find(({ path }) => path.includes('/containers/create'));
  assert.ok(container?.body?.HostConfig);
  container.path += '&platform=linux/arm64';
  Object.assign(container.body.HostConfig, { Memory: 536870912, NanoCpus: 2e9, Tmpfs: { '/tmp': 'size=8388608' } });
  Object.assign(container.body, { User: '1000', StopSignal: 'SIGINT' });
  assert.deepEqual(requests, expected);
});

void test('Docker reports null Ports for a started workload with no exposed or published ports', async (t) => {
  await record(t, { compose: 'services:\n  worker: {image: "example.invalid/worker:1"}\n', volumes: {} });
});

void test('Docker rejects malformed port entries without treating them as zero publications', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ports-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const daemon = await recordingDaemon(t, base);
  const engine = dockerBackend(daemon.socket);
  t.after(() => engine.close());
  const id = hex('worker');
  const labels = { 'io.sandbox.run': 'fixture' };
  const item: Item = { group: 'containers', labels, body: { HostConfig: { PortBindings: {} } } };
  daemon.objects.set(id, item);
  for (const entry of [null, { PublicPort: '8080', PrivatePort: 80, Type: 'tcp', IP: '127.0.0.1' }]) {
    item.reportedPorts = [entry];
    await assert.rejects(engine.start(id, { id, labels }), { code: 'ENGINE_RESPONSE' });
  }
});
