import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { parseCompose } from '../src/compose/reader.ts';
import { decodeYaml, toData } from '../src/compose/yaml.ts';
import { command } from '../src/compose/fields.ts';
import { DiscoveryError } from '../src/errors.ts';

const file = 'compose.yaml';
const parse = (service: object) => parseCompose(JSON.stringify({ services: { api: { image: 'app:1', ...service } } }), file);
async function rejects(service: object, code = 'INVALID_COMPOSE'): Promise<void> {
  await assert.rejects(
    parse(service),
    (error: unknown) => {
      assert.ok(error instanceof DiscoveryError);
      assert.equal(error.code, code, error.message);
      assert.equal(error.location?.file, file);
      assert.equal(error.location.line, 1);
      return true;
    },
    JSON.stringify(service),
  );
}

void test('ports preserve numeric ranges and deferred addresses', async () => {
  const ports = [
    80,
    '[::1]:4000-4001:80-81/udp',
    '$PORT',
    {
      target: '$TARGET',
      published: '$PUBLISHED',
      host_ip: '$HOST',
      name: 'web',
      mode: 'host',
      app_protocol: 'http',
    },
  ];
  const [api] = (await parse({ ports })).workloads;
  assert.ok(api);
  assert.deepEqual(
    api.ports.map(({ location, ...data }) => data),
    [
      { target: 80, protocol: 'tcp' },
      { hostIp: '::1', target: { start: 80, end: 81 }, published: { start: 4000, end: 4001 }, protocol: 'udp' },
      { expression: '$PORT' },
      {
        target: '$TARGET',
        published: '$PUBLISHED',
        hostIp: '$HOST',
        protocol: 'tcp',
        name: 'web',
        mode: 'host',
        appProtocol: 'http',
      },
    ],
  );
  for (const port of [
    0,
    65536,
    '10-4',
    'not-a-port',
    'local:80:80',
    {},
    { target: [] },
    { target: 'x' },
    { target: 80, published: {} },
    { target: 80, host_ip: 'bad' },
    { target: 80, mode: 'side' },
  ])
    await rejects({ ports: [port] });
  await rejects({ ports: '80' });
});

void test('volume declarations require a named source and an absolute target', async () => {
  const mount = { type: 'volume', source: 'db', target: '/var/data', read_only: true };
  const row = (
    await parse({
      volumes: ['$VOL', { ...mount, volume: { nocopy: true } }, { ...mount, source: '$SOURCE', target: '$DIR' }],
    })
  ).workloads[0];
  assert.ok(row);
  assert.deepEqual(
    row.storage.map((v) => v.kind),
    ['expression', 'volume', 'volume'],
  );
  assert.ok(row.storage[1]?.kind === 'volume' && row.storage[1].noCopy);
  for (const item of ['./host:/target', { type: 'bind' }, { type: 'volume' }, { type: 'volume', source: 'db' }])
    await rejects({ volumes: [item] }, 'UNSUPPORTED_COMPOSE');
  for (const item of [
    { ...mount, source: './db' },
    { ...mount, target: 'relative' },
    { ...mount, read_only: 'maybe' },
  ])
    await rejects({ volumes: [item] });
  await assert.rejects(parseCompose('services: {}\nvolumes: {"bad id": {}}', file), { code: 'INVALID_COMPOSE' });
  const model = await parseCompose('name: demo\nservices: {}\nvolumes: {db: {}, logs: null}', file);
  assert.equal(model.source.name, 'demo');
  assert.deepEqual(
    model.storage.map((v) => v.id),
    ['db', 'logs'],
  );
});

void test('malformed service fields fail at discovery and deferred inputs stay deferred', async () => {
  for (const environment of [['$VAR=1'], ['=a'], ['A', 'A=1'], { 'A=B': 'x' }, { A: [] }, { A: 'x\0y' }])
    await rejects({ environment });
  for (const env_file of [{}, { path: 'x', format: 'other' }, { path: [] }, { path: 'x', required: [] }])
    await rejects({ env_file });
  for (const test of [[], ['INVALID'], null]) await rejects({ healthcheck: { test } });
  for (const retries of [-1, 1.5, 'bad', {}]) await rejects({ healthcheck: { retries } });
  for (const image of [3, ' ', 'a\0b']) await rejects({ image });
  await rejects({ depends_on: { db: { condition: 'sometimes' } } });
  const [row] = (
    await parse({
      env_file: { path: '.env', required: '$NEED', format: 'raw' },
      command: null,
      healthcheck: { test: ['$MODE'], retries: '$N', disable: false },
      depends_on: { db: {}, cache: { condition: '$WHEN', restart: true } },
    })
  ).workloads;
  assert.ok(row);
  assert.equal(row.command, null);
  assert.equal(row.environmentFiles[0]?.format, 'raw');
  assert.equal(row.environmentFiles[0]?.required, '$NEED');
  assert.equal(row.health?.retries, '$N');
  assert.deepEqual(
    row.dependencies.map((edge) => edge.condition),
    ['started', '$WHEN'],
  );
  assert.throws(() => command(undefined, 'argv'), { code: 'INVALID_COMPOSE' });
  for (const doc of ['name: only', 'services: []', 'services: {"bad id": {}}'])
    await assert.rejects(parseCompose(doc, file), { code: 'INVALID_COMPOSE' });
});

void test('relative Dockerfiles resolve against context and deferred build paths remain literal', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-compose-build-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'app'));
  await writeFile(join(root, 'app', 'Devfile'), '');
  const read = async (build: object) =>
    (await parseCompose(JSON.stringify({ services: { api: { build } } }), file, {}, root)).workloads[0]?.build;
  assert.deepEqual(await read({ context: 'app', dockerfile: 'Devfile' }), {
    context: 'app',
    dockerfile: 'app/Devfile',
  });
  assert.deepEqual(await read({ dockerfile: '$FILE' }), { context: '.', dockerfile: '$FILE' });
  assert.deepEqual(await read({ context: '$$APP', dockerfile: 'Devfile' }), {
    context: '$$APP',
    dockerfile: 'Devfile',
  });
  for (const build of ['', '/app', 'git@host:tree', 'https://example.test', 'a\\b'])
    await rejects({ build }, 'UNSUPPORTED_COMPOSE');
});

void test('YAML merge order is deterministic and unsupported scalar and alias forms are rejected', () => {
  const data = toData(decodeYaml('a: &a {name: one}\nb: &b {name: two, x: 1}\nc: {<<: [*a, *b]}', file));
  assert.deepEqual(data, { a: { name: 'one' }, b: { name: 'two', x: 1 }, c: { name: 'one', x: 1 } });
  for (const doc of ['%YAML 1.1\n---\na: 1', '123: value', 'a: .inf', 'a: *missing', 'a: {<<: [false]}'])
    assert.throws(() => decodeYaml(doc, file), { code: 'INVALID_YAML' }, doc);
  assert.throws(() => decodeYaml('one: &x value\nall: [' + Array(257).fill('*x').join(',') + ']', file), {
    code: 'YAML_LIMIT',
  });
});
