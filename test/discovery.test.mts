import { field, json, listField, objectField, present, textField } from './json.mts';
type Result = ReturnType<typeof invoke>;
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const fixture = join(project, 'test', 'fixtures', 'observatory', 'compose.yaml');

async function temporary(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sbx-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function invoke(cwd: string, args: string[] = [], nodeArgs: string[] = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, bin, 'inventory', ...args], {
    cwd, encoding: 'utf8', env: { INVENTED_TOKEN: 'ambient-tripwire' }, timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function success(result: Result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const data = json(result.stdout);
  return {
    version: field(data, 'version'), tree: field(data, 'tree'), source: field(data, 'source'),
    workloads: listField(data, 'workloads').map(row => objectField(row)), storage: field(data, 'storage'),
  };
}

function failure(result: Result, code: string) {
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  const error = field(json(result.stderr), 'error');
  assert.equal(field(error, 'code'), code);
  return error;
}

async function writeCompose(directory: string, contents: string) {
  await writeFile(join(directory, 'compose.yaml'), contents);
}

void test('reads the exact, canonical plain tree from an unrelated working directory', async (t) => {
  const sandbox = await temporary(t);
  const tree = join(sandbox, 'chosen');
  const elsewhere = join(sandbox, 'unrelated');
  await mkdir(tree);
  await mkdir(elsewhere);
  await copyFile(fixture, join(tree, 'compose.yaml'));
  await writeCompose(elsewhere, 'include: [must-not-be-read.yaml]\n');
  await symlink(tree, join(sandbox, 'alias'));

  const inventory = success(invoke(elsewhere, ['--tree', '../alias']));
  assert.equal(inventory.version, 1);
  assert.deepEqual(inventory.tree, { root: tree, kind: 'directory' });
  assert.deepEqual(inventory.source, { kind: 'compose', path: 'compose.yaml' });
  assert.deepEqual(inventory.workloads.map(({ id }) => id), ['collector', 'archive', 'replay']);
  failure(invoke(elsewhere, ['--tree', '../absent']), 'TREE_NOT_FOUND');
});

void test('reads primary and linked worktree metadata from Git layout files', async (t) => {
  const sandbox = await temporary(t);
  const main = join(sandbox, 'primary');
  const linked = join(sandbox, 'linked');
  const commonDir = join(main, '.git');
  const gitDir = join(commonDir, 'worktrees', 'linked');
  const revision = '320dcee4c4a32613719385d4301d9892a5454a2a';
  await mkdir(gitDir, { recursive: true });
  await mkdir(linked);
  await copyFile(fixture, join(main, 'compose.yaml'));
  await copyFile(fixture, join(linked, 'compose.yaml'));
  // Only layout metadata is needed. These files contain no object database or history.
  await writeFile(join(commonDir, 'HEAD'), 'ref: refs/heads/primary\n');
  await writeFile(join(commonDir, 'packed-refs'), `${revision} refs/heads/primary\n`);
  await writeFile(join(linked, '.git'), `gitdir: ${gitDir}\n`);
  await writeFile(join(gitDir, 'gitdir'), `${join(linked, '.git')}\n`);
  await writeFile(join(gitDir, 'commondir'), '../..\n');
  await writeFile(join(gitDir, 'HEAD'), `${revision}\n`);

  assert.deepEqual(success(invoke(main)).tree, {
    root: main, kind: 'git', git: { gitDir: commonDir, commonDir, linked: false, revision },
  });
  assert.deepEqual(success(invoke(sandbox, ['--tree', linked])).tree, {
    root: linked, kind: 'git', git: { gitDir, commonDir, linked: true, revision },
  });
  await writeFile(join(gitDir, 'gitdir'), `${join(main, '.git')}\n`);
  failure(invoke(linked), 'INVALID_GIT_METADATA');
});

void test('fails ambiguous discovery and accepts an explicitly declared Compose file', async (t) => {
  const tree = await temporary(t);
  await copyFile(fixture, join(tree, 'compose.yaml'));
  await copyFile(fixture, join(tree, 'docker-compose.yml'));
  const error = failure(invoke(tree), 'COMPOSE_AMBIGUOUS');
  assert.match(textField(error, 'message'), /compose\.yaml.*docker-compose\.yml/);
  await rm(join(tree, 'docker-compose.yml'));
  await writeFile(join(tree, 'compose.override.yaml'), 'must not be read');
  failure(invoke(tree), 'COMPOSE_AMBIGUOUS');
  assert.deepEqual(success(invoke(tree, ['--compose', 'compose.yaml'])).source, {
    kind: 'compose', path: 'compose.yaml',
  });
});

void test('preserves inherited environment rows, locations, predicates, and graph edges', () => {
  const inventory = success(invoke(dirname(fixture)));
  const [collector, archive, replay] = inventory.workloads;
  assert.ok(collector && archive && replay);
  const source = (line: number, column: number) => ({ file: 'compose.yaml', line, column });
  assert.deepEqual(collector['location'], source(9, 3));
  assert.equal(collector['role'], 'long-running');
  assert.deepEqual(collector['profile'], { anyOf: [] });
  assert.deepEqual(replay['profile'], { anyOf: ['replay'] });
  assert.deepEqual(collector['build'], { context: '.' });
  assert.deepEqual(collector['command'], ['collect', 'samples']);
  assert.deepEqual(collector['ports'], [
    { target: 7310, published: 7311, appProtocol: 'http', protocol: 'tcp', location: source(13, 9) },
    { target: 7313, published: 7312, hostIp: '127.0.0.1', protocol: 'udp', location: source(14, 9) },
  ]);
  assert.deepEqual(collector['dependencies'], [
    { target: 'archive', condition: 'healthy', required: false, restart: false, location: source(20, 7) },
  ]);
  assert.deepEqual(replay['dependencies'], [
    { target: 'archive', condition: 'started', required: true, restart: false, location: source(38, 18) },
  ]);
  assert.deepEqual(archive['health'], { test: ['CMD', 'archive-status'], interval: '2s' });
  assert.deepEqual(archive['storage'], [
    { kind: 'volume', source: 'samples', target: '/var/archive', readOnly: true, location: source(25, 15) },
  ]);
  assert.deepEqual(inventory.storage, [{ id: 'samples', kind: 'volume', location: source(40, 3) }]);
  assert.deepEqual(collector['environment'], [
    { workload: 'collector', key: 'SAMPLE_RATE', kind: 'literal', value: 4, location: source(2, 3),
      origin: { kind: 'inherited', via: [source(16, 7), source(16, 12)] } },
    { workload: 'collector', key: 'OPTIONAL_LABEL', kind: 'missing', location: source(3, 3),
      origin: { kind: 'inherited', via: [source(16, 7), source(16, 12)] } },
    { workload: 'collector', key: 'CHANNEL', kind: 'literal', value: 'primary', location: source(17, 7),
      origin: { kind: 'declared' } },
    { workload: 'collector', key: 'PASSIVE', kind: 'literal', value: true, location: source(7, 3),
      origin: { kind: 'inherited', via: [source(16, 7), source(16, 25)] } },
    { workload: 'collector', key: 'TARGET', kind: 'expression', value: '${COLLECTOR_TARGET:-archive}',
      location: source(18, 7), origin: { kind: 'declared' } },
  ]);
  assert.deepEqual(listField(replay, 'environment').map(row => [field(row, 'key'), field(row, 'kind'), objectField(row)['value']]), [
    ['EMPTY', 'literal', ''], ['MISSING', 'missing', undefined], ['MATCH', 'literal', 'key=value'],
    ['EXPR', 'expression', '$REPLAY_LABEL'], ['ESCAPED', 'literal', '$$REPLAY_LABEL'],
  ]);
});

void test('rejects duplicate keys, recursive aliases, and unfamiliar composition with locations', async (t) => {
  const tree = await temporary(t);
  const cases: [string, string, number][] = [
    ['services: {}\nservices: {}\n', 'INVALID_YAML', 2],
    ['x-loop: &loop { <<: *loop }\nservices: {}\n', 'YAML_LIMIT', 1],
    ['include: [https://example.invalid/base.yaml]\nservices: {}\n', 'UNSUPPORTED_COMPOSE', 1],
    ['services:\n  app:\n    image: example.invalid/app\n    extends: {file: .env, service: base}\n', 'UNSUPPORTED_COMPOSE', 4],
    ['services:\n  app:\n    image: !override test\n', 'INVALID_YAML', 3],
  ];
  for (const [contents, code, line] of cases) {
    await writeCompose(tree, contents);
    const error = failure(invoke(tree), code);
    assert.equal(field(error, 'location', 'file'), 'compose.yaml');
    assert.equal(field(error, 'location', 'line'), line);
  }
});

void test('a declared path or local build context cannot escape through a symlink', async (t) => {
  const sandbox = await temporary(t);
  const tree = join(sandbox, 'tree');
  await mkdir(tree);
  await copyFile(fixture, join(sandbox, 'outside.yaml'));
  await symlink(join(sandbox, 'outside.yaml'), join(tree, 'escape.yaml'));
  await symlink(sandbox, join(tree, 'external'));
  failure(invoke(tree, ['--compose', 'escape.yaml']), 'PATH_OUTSIDE_TREE');
  await writeCompose(tree, 'services: { app: { build: ./external } }\n');
  failure(invoke(tree), 'PATH_OUTSIDE_TREE');
});

void test('leaves dotenv and env_file tripwires untouched and performs no child or network operation', async (t) => {
  const sandbox = await temporary(t);
  const tree = join(sandbox, 'tree');
  await mkdir(tree);
  const tripwire = join(sandbox, 'tripwire.txt');
  const marker = 'INVENTED_TOKEN=untouched\n';
  await writeFile(tripwire, marker);
  await symlink(tripwire, join(tree, '.env'));
  await symlink(tripwire, join(tree, 'private.settings'));
  await writeCompose(tree, `services:
  sniffer:
    image: example.invalid/sensor
    env_file:
      - path: private.settings
        required: false
    environment: [INVENTED_TOKEN, 'SAMPLE=$INVENTED_TOKEN']
`);
  const guard = join(sandbox, 'guard.mjs');
  await writeFile(guard, `import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
const forbidden = new Set(${JSON.stringify([tripwire, join(tree, '.env'), join(tree, 'private.settings')])});
for (const owner of [fs, fs.promises]) {
  for (const method of ['open', 'openSync', 'readFile', 'readFileSync', 'realpath', 'realpathSync', 'lstat', 'lstatSync', 'stat', 'statSync', 'access', 'accessSync']) {
    const original = owner[method];
    if (!original) continue;
    owner[method] = function (path, ...args) {
      if (forbidden.has(String(path))) throw new Error('Secret tripwire touched');
      return original.call(this, path, ...args);
    };
  }
}
function denyNetwork() { throw new Error('Network tripwire touched'); }
net.Socket.prototype.connect = denyNetwork;
net.Server.prototype.listen = denyNetwork;
tls.connect = denyNetwork;
dgram.createSocket = denyNetwork;
globalThis.fetch = denyNetwork;
syncBuiltinESMExports();
`);
  const inventory = success(invoke(tree, [], [
    '--permission', `--allow-fs-read=${project}`, `--allow-fs-read=${tree}`,
    `--allow-fs-read=${guard}`, '--import', guard,
  ]));
  assert.deepEqual(field(present(inventory.workloads[0]), 'environmentFiles'), [
    { path: 'private.settings', required: false, coverage: 'unresolved',
      location: { file: 'compose.yaml', line: 5, column: 9 } },
  ]);
  assert.deepEqual(listField(present(inventory.workloads[0]), 'environment').map(row => [field(row, 'kind'), objectField(row)['value']]), [
    ['missing', undefined], ['expression', '$INVENTED_TOKEN'],
  ]);
  assert.equal(await readFile(tripwire, 'utf8'), marker);
});
