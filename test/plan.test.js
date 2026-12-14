import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const fixtures = join(project, 'test', 'fixtures');
const apiVersion = 'sandbox/v1alpha1';
const overlay = (fields = {}) => ({ apiVersion, ...fields });

async function temporary(t, compose) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-plan-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  if (compose) await writeFile(join(tree, 'compose.yaml'), compose);
  return tree;
}

function invoke(tree, command = 'plan', args = [], write = false) {
  const permissions = ['--permission', `--allow-fs-read=${project}`, `--allow-fs-read=${tree}`];
  if (write) permissions.push(`--allow-fs-write=${tree}`);
  const result = spawnSync(process.execPath, [...permissions, bin, command, '--tree', tree, ...args], {
    cwd: tree, encoding: 'utf8', env: { AMBIENT: 'synthetic-ambient-marker' }, timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function failure(result, code, file = 'sandbox.yaml') {
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  const { error } = JSON.parse(result.stderr);
  assert.equal(error.code, code, result.stderr);
  assert.equal(error.location.file, file);
  assert.ok(error.location.line >= 1 && error.location.column >= 1);
  return error;
}

function writeOverlay(tree, document) {
  return writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(document, null, 2));
}

const smallCompose = `services:
  kiln: {image: 'example.invalid/kiln:1', environment: {RATE: 4}}
  glaze: {image: 'redis:alpine'}
`;

test('default Compose and manifest-only native fixtures use the same inventory contract', () => {
  const defaultRun = success(invoke(join(fixtures, 'kiln'), 'plan', ['--explain']));
  const native = success(invoke(join(fixtures, 'sundial'), 'plan', ['--explain']));
  for (const result of [defaultRun, native]) {
    assert.equal(result.version, 1);
    for (const workload of result.inventory.workloads) {
      assert.ok(workload.location.line > 0);
      assert.equal(workload.role, 'long-running');
      for (const key of ['dependencies', 'environment', 'environmentFiles', 'ports', 'storage']) {
        assert.ok(Array.isArray(workload[key]), key);
      }
      assert.ok(workload.environment.every((row) => row.workload === workload.id && row.origin));
    }
  }
  assert.equal(defaultRun.defaults, 'compose-local');
  assert.equal(defaultRun.overlay, null);
  assert.deepEqual(defaultRun.workloads.map(({ run }) => run), ['container', 'container']);
  const [kiln, glaze] = defaultRun.workloads;
  assert.deepEqual(kiln.environment.map(({ key, action }) => [key, action]), [
    ['CACHE_HOST', 'keep'], ['BATCH_SIZE', 'keep'], ['METRICS', 'keep'],
  ]);
  assert.equal(kiln.dependencies[0].condition, 'healthy');
  assert.equal(kiln.ports[0].bind, '127.0.0.1');
  assert.equal(kiln.ports[0].published, 'auto');
  assert.equal(glaze.storage[0].lifetime, 'run');
  assert.equal(defaultRun.capabilities.network.kind, 'private');
  assert.deepEqual(native.workloads.map(({ run }) => run), ['native', 'native']);
  assert.equal(native.workloads[1].environment[0].value.type, 'number');
  for (const marker of ['synthetic-env-marker', 'synthetic-input-marker', 'synthetic-command-marker']) {
    assert.ok(!JSON.stringify(native).includes(marker));
  }
  const validated = success(invoke(join(fixtures, 'sundial'), 'validate'));
  assert.equal(validated.valid, true);
  assert.deepEqual(validated.workloads, native.workloads);
});

test('reports missing services and unknown active, inactive, inherited, and excluded environment rows together', async (t) => {
  const tree = await temporary(t, `x-env: &shared
  FROM_ANCHOR: synthetic-inherited-marker
services:
  live:
    image: example.invalid/live:1
    environment:
      <<: *shared
      NOVEL: synthetic-active-marker
  replay:
    image: example.invalid/replay:1
    profiles: [replay]
    environment: {LATENT: synthetic-inactive-marker}
  old:
    image: example.invalid/old:1
    environment: {OBSOLETE: synthetic-excluded-marker}
`);
  await writeOverlay(tree, overlay({ defaults: 'explicit', services: { old: { run: 'exclude', reason: 'Retired' } } }));
  for (const command of ['plan', 'validate']) {
    const result = invoke(tree, command);
    const error = failure(result, 'UNCOVERED', 'compose.yaml');
    assert.deepEqual(error.issues.filter(({ code }) => code === 'UNCOVERED_WORKLOAD').map(({ workload }) => workload), ['live', 'replay']);
    const rows = error.issues.filter(({ code }) => code === 'UNCOVERED_ENVIRONMENT');
    assert.deepEqual(rows.map(({ workload, key, active }) => [workload, key, active]), [
      ['live', 'FROM_ANCHOR', true], ['live', 'NOVEL', true], ['replay', 'LATENT', false], ['old', 'OBSOLETE', false],
    ]);
    assert.equal(rows[0].location.line, 2);
    assert.equal(rows[0].origin.kind, 'inherited');
    assert.ok(rows[0].origin.via.length);
    assert.ok(!result.stderr.includes('synthetic-'));
  }
  assert.deepEqual((await readdir(tree)).sort(), ['compose.yaml', 'sandbox.yaml']);
});

test('checks selector staleness and equal-priority conflicts and shows exact precedence', async (t) => {
  const tree = await temporary(t, smallCompose);
  const group = { group: 'processors', workloads: ['kiln', 'glaze'] };
  const rule = { services: group, keep: ['RATE'] };
  await writeOverlay(tree, overlay({ environment: [{ services: 'retired', drop: ['RATE'] }] }));
  failure(invoke(tree), 'STALE_SELECTOR');
  await writeOverlay(tree, overlay({ environment: [{ services: 'kiln', drop: ['ABSENT'] }] }));
  failure(invoke(tree), 'STALE_SELECTOR');
  await writeOverlay(tree, overlay({ environment: [rule, { services: { ...group, group: 'other' }, drop: ['RATE'] }] }));
  failure(invoke(tree), 'RULE_CONFLICT');
  await writeOverlay(tree, overlay({ environment: [rule, { services: 'kiln', drop: ['RATE'] }] }));
  const report = success(invoke(tree, 'plan', ['--explain']));
  const [decision] = report.workloads[0].environment;
  assert.equal(decision.action, 'drop');
  assert.equal(decision.rule.priority, 'exact');
});

test('rejects dangling, mistyped and cyclic references with source locations', async (t) => {
  const tree = await temporary(t, smallCompose);
  const bind = (value) => ({ environment: [{ services: 'kiln', bind: { RATE: value } }] });
  await writeOverlay(tree, overlay(bind('${services.missing.hostPort}')));
  failure(invoke(tree), 'INVALID_REFERENCE');
  await writeOverlay(tree, overlay(bind('${services.glaze.hostPort}')));
  failure(invoke(tree), 'INVALID_REFERENCE');
  await writeOverlay(tree, overlay(bind('${AMBIENT:-synthetic-fallback}')));
  const invalid = invoke(tree);
  failure(invalid, 'INVALID_REFERENCE');
  assert.ok(!invalid.stderr.includes('synthetic-'));
  await writeOverlay(tree, overlay({ services: { kiln: { argv: ['node', '${inputs.missing}'] } } }));
  failure(invoke(tree), 'INVALID_REFERENCE');
  await writeOverlay(tree, overlay({
    source: { kind: 'overlay' },
    inputs: { mode: { type: 'string', default: 'day' } },
    services: { dial: { run: 'native', workload: {}, argv: ['node'], endpoint: { port: '${inputs.mode}' } } },
  }));
  failure(invoke(tree), 'REFERENCE_TYPE');
  await writeOverlay(tree, overlay({ services: { kiln: { needs: ['glaze'] }, glaze: { needs: ['kiln'] } } }));
  failure(invoke(tree), 'DEPENDENCY_CYCLE');
  await writeOverlay(tree, overlay({ services: { kiln: { needs: ['missing'] } } }));
  failure(invoke(tree), 'INVALID_DEPENDENCY');
  await writeOverlay(tree, overlay({ services: { glaze: { run: 'exclude', reason: 'Excluded' }, kiln: { needs: ['glaze'] } } }));
  failure(invoke(tree), 'INVALID_DEPENDENCY');
  await writeOverlay(tree, overlay({
    services: { glaze: { run: 'exclude', reason: 'Excluded' }, kiln: { needs: ['glaze'], replaceNeeds: [] } },
  }));
  failure(invoke(tree), 'INVALID_OVERLAY');
});

test('rejects unsafe attachments before any process, allocation, or write', async (t) => {
  const tree = await temporary(t);
  for (const [fields, code] of [
    ['volumes: [./outside:/data]', 'UNSUPPORTED_COMPOSE'],
    ["ports: ['0.0.0.0:8081:8080']", 'UNSAFE_ATTACHMENT'],
    ['privileged: true', 'UNSUPPORTED_COMPOSE'],
    ['volumes: [unlisted:/data]', 'INVALID_ATTACHMENT'],
  ]) {
    await writeFile(join(tree, 'compose.yaml'), `services:\n  glaze:\n    image: redis:alpine\n    ${fields}\n`);
    for (const command of ['validate', 'plan']) failure(invoke(tree, command), code, 'compose.yaml');
    assert.deepEqual(await readdir(tree), ['compose.yaml']);
  }
});

test('env_file key declarations participate in coverage without opening the files', async (t) => {
  const tree = await temporary(t, `services:
  kiln:
    image: example.invalid/kiln:1
    env_file: [unread-source.txt, discard-source.txt]
    environment: {RATE: 4}
`);
  for (const file of ['unread-source.txt', 'discard-source.txt']) {
    await symlink(join(tree, 'nonexistent-secret-source'), join(tree, file));
  }
  failure(invoke(tree), 'UNCOVERED', 'compose.yaml');
  const manifest = overlay({
    services: { kiln: { envFiles: { 'unread-source.txt': { keys: ['TOKEN', 'RATE'] }, 'discard-source.txt': { replace: true } } } },
    environment: [{ services: 'kiln', bind: { TOKEN: 'synthetic-binding-marker' } }],
  });
  await writeOverlay(tree, manifest);
  const report = success(invoke(tree, 'plan', ['--explain']));
  assert.deepEqual(report.workloads[0].environment.map(({ key, action }) => [key, action]), [['TOKEN', 'bind'], ['RATE', 'keep']]);
  assert.deepEqual(report.inventory.workloads[0].environmentFiles.map(({ coverage }) => coverage), ['keys', 'replaced']);
  assert.ok(!JSON.stringify(report).includes('synthetic-binding-marker'));
  manifest.services.kiln.envFiles['stale.txt'] = { replace: true };
  await writeOverlay(tree, manifest);
  failure(invoke(tree), 'STALE_SELECTOR');
});

test('checks schema versions, unknown fields, and explicit config selection', async (t) => {
  const tree = await temporary(t, smallCompose);
  await writeOverlay(tree, { apiVersion: 'sandbox/v2' });
  failure(invoke(tree), 'UNSUPPORTED_VERSION');
  await writeOverlay(tree, overlay({ services: { kiln: { arbitrary: 'synthetic-schema-marker' } } }));
  const invalid = invoke(tree);
  const error = failure(invalid, 'INVALID_OVERLAY');
  assert.equal(error.location.line, 5);
  assert.ok(!invalid.stderr.includes('synthetic-schema-marker'));
  await writeFile(join(tree, 'selected.json'), JSON.stringify(overlay({ source: { kind: 'compose', path: 'compose.yaml' } })));
  const report = success(invoke(tree, 'plan', ['--config', 'selected.json']));
  assert.equal(report.overlay, 'selected.json');
});

test('init reports gaps, writes a data-only draft on request, and never overwrites it', async (t) => {
  const tree = await temporary(t, smallCompose.replace('RATE: 4', 'LABEL: synthetic-draft-marker'));
  const draft = success(invoke(tree, 'init'));
  assert.equal(draft.overlay.apiVersion, apiVersion);
  assert.equal(draft.unresolved[0].key, 'LABEL');
  assert.deepEqual(await readdir(tree), ['compose.yaml']);
  success(invoke(tree, 'init', ['--write'], true));
  const saved = await readFile(join(tree, 'sandbox.yaml'), 'utf8');
  assert.match(saved, /apiVersion: sandbox\/v1alpha1/);
  assert.ok(!saved.includes('synthetic-draft-marker'));
  failure(invoke(tree, 'init', ['--write'], true), 'CONFIG_EXISTS');
  assert.equal(await readFile(join(tree, 'sandbox.yaml'), 'utf8'), saved);
});

test('an inactive profile is validated and a fake routes references to its replacement', async (t) => {
  const tree = await temporary(t, `services:
  kiln:
    image: example.invalid/kiln:1
    depends_on: [glaze]
    environment: {CACHE_HOST: glaze}
  glaze: {image: redis:alpine}
  replay:
    profiles: [replay]
    image: example.invalid/replay:1
`);
  const manifest = overlay({
    services: {
      glaze: { run: 'fake', replacement: 'glaze-fixture' },
      'glaze-fixture': { run: 'container', workload: { image: 'redis:alpine' } },
      replay: { needs: ['missing'] },
    },
  });
  await writeOverlay(tree, manifest);
  failure(invoke(tree), 'INVALID_DEPENDENCY');
  delete manifest.services.replay;
  manifest.environment = [{ services: 'kiln', bind: { CACHE_HOST: '${services.glaze.host}' } }];
  await writeOverlay(tree, manifest);
  const plan = success(invoke(tree, 'plan', ['--profile', 'replay']));
  const kiln = plan.workloads.find(({ id }) => id === 'kiln');
  const replacement = plan.workloads.find(({ id }) => id === 'glaze-fixture');
  assert.equal(kiln.environment[0].value.target, 'glaze-fixture');
  assert.deepEqual(replacement.networkAliases, ['glaze']);
  assert.equal(plan.workloads.find(({ id }) => id === 'replay').active, true);
});

test('files, network, and runtime effects stay behind the plan boundary', async (t) => {
  const tree = await temporary(t, `services:
  batch:
    image: postgres:alpine
    env_file: [unopened.txt]
`);
  await writeOverlay(tree, overlay({ services: { batch: { envFiles: { 'unopened.txt': { keys: [] } } } } }));
  const guard = join(tree, 'guard.mjs');
  await writeFile(guard, `
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
for (const owner of [fs, fs.promises]) {
  for (const method of ['open', 'openSync', 'readFile', 'readFileSync', 'realpath', 'realpathSync', 'lstat', 'lstatSync', 'stat', 'statSync', 'access', 'accessSync']) {
    const original = owner[method];
    if (!original) continue;
    owner[method] = function (path, ...args) {
      if (String(path).endsWith('/unopened.txt')) throw new Error('env_file accessed');
      return original.call(this, path, ...args);
    };
  }
}
const deny = () => { throw new Error('plan attempted a network effect'); };
net.Server.prototype.listen = deny;
net.Socket.prototype.connect = deny;
globalThis.fetch = deny;
syncBuiltinESMExports();
`);
  const result = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${project}`, `--allow-fs-read=${tree}`,
    '--import', guard, bin, 'plan', '--explain',
  ], { cwd: tree, encoding: 'utf8', env: {}, timeout: 10_000 });
  assert.ifError(result.error);
  const report = success(result);
  assert.equal(report.workloads[0].environment[0].action, 'generate');
  assert.equal(report.workloads[0].environment[0].value.kind, 'generated');
  assert.deepEqual((await readdir(tree)).sort(), ['compose.yaml', 'guard.mjs', 'sandbox.yaml']);
});

test('rejects same-workload output cycles and container-to-native endpoint bindings', async (t) => {
  const tree = await temporary(t);
  const manifest = overlay({
    source: { kind: 'overlay' },
    services: {
      clock: {
        workload: {},
        run: 'native',
        argv: ['node'],
        endpoint: { port: 'auto' },
        addEnv: { LOOP: '${services.clock.outputs.loop}' },
        outputs: { loop: { type: 'string', from: '${env.LOOP}' } },
      },
    },
  });
  await writeOverlay(tree, manifest);
  failure(invoke(tree), 'DEPENDENCY_CYCLE');
  delete manifest.services.clock.addEnv;
  delete manifest.services.clock.outputs;
  manifest.services.reader = {
    workload: { image: 'redis:alpine' }, run: 'container', addEnv: { PORT: '${services.clock.port}' },
  };
  await writeOverlay(tree, manifest);
  failure(invoke(tree), 'INVALID_REFERENCE');
});
