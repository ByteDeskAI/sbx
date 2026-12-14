import type { TestContext } from 'node:test';
import type { SpawnSyncReturns } from 'node:child_process';
import type { Data } from '../src/compose/yaml.ts';
import { field, json as parse, textField, listField, objectField, present } from './json.mts';
import manifest from '../package.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };

type Copy = Awaited<ReturnType<typeof install>>;
type Cleanup = () => Promise<unknown>;
import { stagePackage } from '../tools/build.mts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { localEnv, localNpm } from '../scripts/local-npm.mts';

const root = fileURLToPath(new URL('..', import.meta.url));
const name = present(Object.keys(manifest.bin)[0]);
const installedEntry = 'bin/sbx.js';
const prepacked = process.env['SBX_TEST_TARBALL'];
let base: string;
let tarball: string;
let installedCopy: ReturnType<typeof installOnce> | undefined;

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-package-')));
  if (prepacked) {
    tarball = await realpath(prepacked);
    return;
  }
  const npm = await localNpm(join(base, 'pack-env'), join(base, 'pack-prefix'));
  const stage = await stagePackage({ parent: base });
  const packed = npm(['pack', '--json', '--pack-destination', base, '.'], stage);
  assert.ifError(packed.error);
  assert.equal(packed.status, 0, packed.stderr);
  const report = field(parse(packed.stdout), 0);
  tarball = join(base, textField(report, 'filename'));
});
after(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

void test('packed archive contains the CLI, docs, schema and all locked dependency licenses', async () => {
  const result = spawnSync('tar', ['-tzf', tarball], { env: { ...localEnv(base) }, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const files = result.stdout.trim().split('\n').map((path) => path.replace(/^package\//, ''));
  for (const file of [installedEntry, 'package.json',
    'README.md', 'capabilities.json', 'schema/sandbox-v1alpha1.json', 'src/trust/index.js',
    'src/run/processes.js', 'src/run/child-monitor.js', 'src/run/child-guard.js', 'src/run/child-protocol.js']) assert.ok(files.includes(file), file);
  for (const [path, { license }] of Object.entries(lock.packages).slice(1)) {
    assert.ok(files.includes(path + '/package.json'), 'missing bundled ' + path);
    assert.ok(files.some((file) => file.startsWith(path + '/') &&
      /^licen[cs]e(?:\.[a-z]+)?$/i.test(basename(file))), path + ' ' + license);
  }
  assert.ok(!files.some((file) => /^(?:src|bin)\/.*\.[cm]?ts$/.test(file)));
  assert.ok(files.includes('NOTICE.md'));
  assert.ok(files.includes('LICENSE'));
  assert.equal(basename(tarball), 'ryanhelms-sbx-' + manifest.version + '.tgz');
  for (const file of files) {
    assert.match(file, /^(?:(?:bin|src|schema|node_modules)\/|README\.md$|LICENSE$|NOTICE\.md$|capabilities\.json$|package\.json$)/);
  }
});

async function installOnce(t: TestContext) {
  const directory = await mkdtemp(join(base, 'install-'));
  const prefix = join(directory, 'prefix');
  const home = join(directory, 'home');
  const outside = join(directory, 'outside');
  const npm = await localNpm(home, prefix);
  await mkdir(outside);
  assert.deepEqual(await readdir(prefix), []);
  const result = npm(['install', '--no-save', '--no-package-lock', tarball], outside);
  assert.ifError(result.error);
  t.diagnostic('npm install exit ' + result.status + '\n' + (result.stdout + result.stderr).trim());
  assert.equal(result.status, 0, result.stderr);
  const modules = join(prefix, 'node_modules');
  const installed = join(modules, manifest.name);
  const bin = join(modules, '.bin', name);
  const env = { ...localEnv(home) };
  const command = (...args: string[]) => {
    const result = spawnSync(bin, args, { cwd: outside, env, encoding: 'utf8', timeout: 26_000 });
    assert.ifError(result.error);
    return result;
  };
  return { installed, bin, outside, env, command };
}

async function install(t: TestContext) {
  installedCopy ??= installOnce(t);
  return { ...await installedCopy, directory: await mkdtemp(join(base, 'fixtures-')) };
}

function json(result: SpawnSyncReturns<string>, expected = 0, code?: string): Data {
  assert.equal(result.status, expected, result.stderr || result.stdout);
  if (code) assert.equal(result.stdout, '');
  const data = parse(code ? result.stderr : result.stdout);
  assert.equal(field(data, 'version'), 1);
  if (code) assert.equal(field(data, 'error', 'code'), code);
  return data;
}

void test('installed context provider advertises and serves the same contract', async (t) => {
  const { installed, bin, env, outside } = await install(t);
  const descriptor = parse(await readFile(join(installed, 'capabilities.json'), 'utf8'));
  const provider = present(listField(descriptor, 'provides').find(item => field(item, 'contract') === 'context-provider@1'));
  assert.ok(listField(provider, 'transports').includes('exec'));
  const request = { spi: field(descriptor, 'spiVersion'), contract: field(provider, 'contract'), id: 'offline', op: 'collect', params: {} };
  const result = spawnSync(bin, ['spi', 'context-provider'], {
    input: JSON.stringify(request) + '\n', env, cwd: outside, encoding: 'utf8', timeout: 26000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parse(result.stdout), {
    spi: '0.2', provider: textField(provider, 'id'), id: request.id, ok: true, result: { items: [] },
  });
});

void test('installed executable works after local offline installation by its package bin name', async (t) => {
  const { bin, installed, command } = await install(t);
  assert.equal(await realpath(bin), join(installed, installedEntry));
  const metadata = parse(await readFile(join(installed, 'package.json'), 'utf8'));
  assert.equal(field(metadata, 'name'), '@ryanhelms/sbx');
  assert.equal(installed, join(dirname(dirname(dirname(bin))), 'node_modules', '@ryanhelms', 'sbx'));
  assert.deepEqual(field(metadata, 'bin'), { sbx: './bin/sbx.js' });
  assert.equal(field(metadata, 'private'), true);
  assert.equal(field(metadata, 'license'), 'Apache-2.0');
  assert.equal(lock.packages[''].license, 'Apache-2.0');
  const license = await readFile(join(installed, 'LICENSE'));
  assert.equal(createHash('sha256').update(license).digest('hex'),
    createHash('sha256').update(await readFile(join(root, 'LICENSE'))).digest('hex'));
  assert.match(license.toString(), /Apache License\s+Version 2\.0, January 2004/);
  assert.equal(field(metadata, 'version'), manifest.version);
  assert.equal(field(metadata, 'engines', 'node'), '24.x');
  for (const phase of ['preinstall', 'install', 'postinstall']) assert.equal(objectField(metadata, 'scripts')[phase], undefined);
  const notice = await readFile(join(installed, 'NOTICE.md'), 'utf8');
  assert.match(notice, /licensed under the Apache License, Version 2\.0/);
  assert.doesNotMatch(notice, /no license has been granted/i);
  for (const [path, { version, license }] of Object.entries(lock.packages).slice(1)) {
    const bundled = parse(await readFile(join(installed, path, 'package.json'), 'utf8'));
    assert.equal(field(bundled, 'version'), version);
    assert.match(notice, new RegExp(textField(bundled, 'name') + '.*' + license));
  }
  const help = command('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.equal(textField(json(command('--help', '--json')), 'usage').trim(), help.stdout.trim());
  for (const cmd of ['doctor', 'check', 'down']) assert.match(help.stdout, new RegExp(name + ' ' + cmd + ' '));
  assert.match(help.stdout, /check \[<run-id>\]/);
  assert.match(help.stdout, /down \[<run-id>\]/);
});

function overlay(status: number) {
  return {
    apiVersion: 'sandbox/v1alpha1',
    source: { kind: 'overlay' },
    services: {
      clock: {
        run: 'native', workload: {}, argv: [process.execPath, 'clock.cjs'],
        endpoint: { port: 'auto' }, probe: { kind: 'http', url: '${services.clock.origin}' },
      },
    },
    instance: { ttlSeconds: 120, listeners: { page: {} } },
    routes: {
      clock: { listener: 'page', match: { kind: 'prefix', path: '/' }, target: 'clock' },
    },
    checks: { chime: { url: '${listeners.page.origin}/', status, bodyIncludes: 'quarter hour' } },
  };
}

function git(cwd: string, args: string[], input?: string) {
  const env = { ...localEnv(base), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'git-config') };
  const result = spawnSync('git', args, { cwd, env, input, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function addWorktree(primary: string, tree: string) {
  git(base, ['init', '--template=', primary]);
  const empty = git(primary, ['mktree'], '');
  const commit = git(primary, ['-c', 'user.name=Fixture Author', '-c', 'user.email=fixture@example.invalid',
    'commit-tree', empty, '-m', 'Temporary empty tree']);
  git(primary, ['worktree', 'add', '--detach', tree, commit]);
}

async function makeTree(copy: Copy, linked = false, status = 200) {
  const tree = linked ? join(copy.directory, 'worktrees', 'linked') : join(copy.directory, 'plain');
  if (linked) addWorktree(join(copy.directory, 'primary'), tree);
  else await mkdir(tree);
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay(status)));
  await writeFile(join(tree, 'clock.cjs'), `
    require('node:http').createServer((_request, response) => {
      response.end('quarter hour');
    }).listen(Number(process.env.SBX_PORT), '127.0.0.1');
  `);
  return tree;
}

interface InstalledTrust {
  enrollTrust(...args: Parameters<typeof import('../src/trust/index.ts').enrollTrust>): Promise<unknown>;
}
function hasEnrollment(value: unknown): value is InstalledTrust {
  return !!value && typeof value === 'object' && 'enrollTrust' in value && typeof value.enrollTrust === 'function';
}

async function enroll(copy: Copy, tree: string, grantStore: string | undefined, extra: string[] = []) {
  const executableDir = dirname(await realpath(process.execPath));
  const launcher = await realpath(copy.bin);
  const review = json(copy.command('trust', 'review', '--tree', tree,
    ...extra, '--exec-dir', executableDir, ...(grantStore ? ['--grant-store', grantStore] : [])));
  const installedModule: unknown = await import(pathToFileURL(join(copy.installed, 'src/trust/index.js')).href);
  assert.ok(hasEnrollment(installedModule));
  const result: unknown = await installedModule.enrollTrust({ tree }, {
    grantStore: textField(review, 'grantStore'), launcher, executableDirs: [executableDir],
    linkedRoots: listField(review, 'linkedRoots').map(item => textField(item, 'path')),
  }, textField(review, 'reviewId'));
  assert.ok(result && typeof result === 'object' && 'grantId' in result && typeof result.grantId === 'string');
  const { grantId } = result;
  assert.equal(grantId, textField(review, 'reviewId'));
  return { grantId, executableDir };
}

void test('before the first run, lifecycle commands report no runs and write nothing', async (t) => {
  const copy = await install(t);
  const home = join(copy.directory, 'fresh-home');
  const tree = join(copy.directory, 'untouched');
  await Promise.all([mkdir(home), mkdir(tree)]);
  const run = (...args: string[]) => spawnSync(copy.bin, args, {
    cwd: tree, env: { ...copy.env, HOME: home }, encoding: 'utf8', timeout: 10_000,
  });
  assert.deepEqual(field(json(run('ls')), 'runs'), []);
  assert.deepEqual(field(json(run('ls', '--all')), 'runs'), []);
  assert.deepEqual(field(json(run('gc')), 'candidates'), []);
  for (const args of [['check'], ['down'], ['logs', 'a'.repeat(8)]]) json(run(...args), 2, 'RUN_NOT_FOUND');
  json(run('ls', '--run-store', join(home, 'misspelt')), 2, 'RUN_STORE');
  assert.deepEqual(await readdir(home), []);
});

void test('installed trust rejects changed application source, schema, license and bundled dependency bytes', async (t) => {
  const copy = await install(t);
  const tree = await makeTree(copy);
  const grantStore = join(copy.directory, 'grants');
  await mkdir(grantStore, { mode: 0o700 });
  const { grantId, executableDir } = await enroll(copy, tree, grantStore);
  const args = ['--tree', tree, '--grant-store', grantStore, '--json'];
  const check = () => copy.command('trust', 'check', ...args);
  assert.equal(field(json(check()), 'grantId'), grantId);
  for (const [file, change] of [
    ['src/plan/compiler.js', '\n// packaging identity probe\n'],
    ['schema/sandbox-v1alpha1.json', '\n '],
    ['LICENSE', '\n '],
    ['node_modules/yaml/package.json', '\n '],
  ] as const) {
    await t.test(file, async () => {
      const path = join(copy.installed, file);
      const original = await readFile(path);
      try {
        await appendFile(path, change);
        json(check(), 2, 'TRUST_LAUNCHER');
        const review = json(copy.command('trust', 'review', ...args, '--exec-dir', executableDir));
        assert.notEqual(textField(review, 'reviewId'), grantId);
      } finally {
        await writeFile(path, original);
      }
      assert.equal(field(json(check()), 'grantId'), grantId);
    });
  }
});

async function start(copy: Copy, tree: string, t: TestContext, cleanups: Cleanup[]) {
  const child = spawn(copy.bin, ['up', '--tree', tree, '--json'], {
    cwd: copy.outside, env: copy.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once('error', reject).once('close', (code, signal) => resolve([code, signal]));
  });
  const cleanup = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return closed;
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 12_000);
    try {
      return await closed;
    } finally {
      clearTimeout(force);
    }
  };
  cleanups.push(cleanup);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const ready = Promise.withResolvers<Data>();
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    try { ready.resolve(parse(stdout)); } catch (error) {
      if (!(error instanceof SyntaxError)) ready.reject(error);
    }
  });
  const stop = new AbortController();
  try {
    const response = await Promise.race([
      ready.promise,
      closed.then(([code]) => { throw new Error('up exit ' + code + '\n' + stderr); }),
      delay(20_000, undefined, { signal: stop.signal }).then(() => { throw new Error('up readiness timed out'); }),
    ]);
    assert.equal(field(response, 'version'), 1);
    const run = { status: field(response, 'status'), id: textField(response, 'id'),
      revision: field(response, 'revision'), origin: textField(response, 'listeners', 0, 'origin') };
    assert.equal(run.status, 'ready');
    assert.match(run.id, /^[a-f0-9-]{36}$/);
    return { run, async ended() {
      const [code, signal] = await closed;
      t.diagnostic('up exit ' + code + ' (supervisor PID ' + child.pid + ' reaped)');
      assert.deepEqual([code, signal], [0, null], stderr);
    } };
  } finally {
    stop.abort();
  }
}

void test('installed CLI uses tree scope and versioned JSON from a second process', async (t) => {
  const copy = await install(t);
  const cleanups: Cleanup[] = [];
  try {
    for (const linked of [false, true]) {
      const kind = linked ? 'linked worktree' : 'plain directory';
      const tree = await makeTree(copy, linked, linked ? 201 : 200);
      const scoped = (cmd: string, ...args: string[]) => copy.command(cmd, '--tree', tree, '--json', ...args);
      const expectedCheckExit = linked ? 1 : 0;
      await mkdir(join(copy.env.HOME, '.sbx-grants'), { mode: 0o700, recursive: true });
      const expectedTreeKind = linked ? 'git' : 'directory';
      const valid = json(scoped('validate'));
      assert.equal(field(valid, 'inventory', 'tree', 'kind'), expectedTreeKind);
      assert.equal(objectField(valid, 'inventory', 'tree')['git'] ? field(valid, 'inventory', 'tree', 'git', 'linked') : false, linked);
      assert.equal(field(json(scoped('plan', '--explain')), 'inventory', 'tree', 'root'), tree);
      assert.equal(field(json(scoped('doctor')), 'profile', 'name'), null);
      json(scoped('up'), 2, 'TRUST_NOT_ENROLLED');
      t.diagnostic(kind + ' validate 0, plan 0, doctor 0, unapproved up 2');

      await enroll(copy, tree, undefined, linked ? ['--linked-root', dirname(tree)] : []);
      const first = await start(copy, tree, t, cleanups);
      assert.equal(first.run.revision, linked ? git(tree, ['rev-parse', 'HEAD']) : null);
      assert.equal(field(json(scoped('ls')), 'runs', 0, 'id'), first.run.id);
      const check = json(scoped('check'), expectedCheckExit);
      assert.equal(field(check, 'id'), first.run.id);
      assert.equal(field(check, 'checks', 0, 'status'), linked ? 'failed' : 'passed');
      assert.equal(field(json(scoped('logs', first.run.id)), 'id'), first.run.id);
      t.diagnostic(kind + ' ls 0, check ' + expectedCheckExit + ', logs 0');
      if (!linked) {
        const second = await start(copy, tree, t, cleanups);
        json(scoped('check'), 2, 'RUN_AMBIGUOUS');
        json(scoped('down'), 2, 'RUN_AMBIGUOUS');
        json(scoped('check', second.run.id));
        assert.equal(field(json(scoped('down', second.run.id)), 'record', 'id'), second.run.id);
        await second.ended();
        t.diagnostic(kind + ' ambiguous check 2 and down 2, explicit check 0 and down 0');
      }
      await writeFile(join(tree, 'sandbox.yaml'), '{ broken');
      json(scoped('validate'), 2, 'INVALID_YAML');
      const down = json(scoped('down'));
      const record = field(down, 'record'), issues = field(down, 'issues');
      assert.equal(field(record, 'id'), first.run.id);
      assert.equal(field(record, 'status'), 'stopped');
      assert.deepEqual(issues, []);
      assert.equal(listField(record, 'processes').length, 1);
      assert.ok(listField(record, 'processes').every(item => field(item, 'state') === 'removed'));
      await first.ended();
      await assert.rejects(fetch(first.run.origin, { signal: AbortSignal.timeout(1500) }));
      json(scoped('check'), 2, 'RUN_NOT_FOUND');
      t.diagnostic(kind + ' invalid validate 2, down 0, check after down 2, process monitor ' +
        field(record, 'processes', 0, 'pid') + ' removed, listener closed');
    }
  } finally {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  }
});

void test('package command verifies and writes only the tarball, digest and installation record', {
  skip: Boolean(prepacked), timeout: 300_000,
}, async () => {
  const destination = join(base, 'release');
  await mkdir(destination);
  const script = join(root, 'scripts', 'package-alpha.mts');
  const fromOutside = spawnSync(process.execPath, [script, destination], {
    cwd: base, env: { ...localEnv(base) }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(fromOutside.status, 2, fromOutside.stderr);
  assert.deepEqual(await readdir(destination), []);
  const result = spawnSync(process.execPath, [script, destination], {
    cwd: root, env: { ...localEnv(base) }, encoding: 'utf8', timeout: 270_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const artifact = basename(tarball);
  const files = await readdir(destination);
  assert.deepEqual(files.sort(), ['installation.json', artifact, artifact + '.sha256'].sort());
  const bytes = await readFile(join(destination, artifact));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(await readFile(join(destination, artifact + '.sha256'), 'utf8'), sha256 + '  ' + artifact + '\n');
  const record = parse(await readFile(join(destination, 'installation.json'), 'utf8'));
  assert.deepEqual({
    version: field(record, 'version'), artifact: field(record, 'artifact'), sha256: field(record, 'sha256'), platform: field(record, 'host', 'platform'),
    arch: field(record, 'host', 'arch'), node: field(record, 'host', 'node'), exitCode: field(record, 'verification', 'exitCode'),
  }, {
    version: manifest.version, artifact, sha256, platform: process.platform,
    arch: process.arch, node: process.version, exitCode: 0,
  });
  assert.match(textField(record, 'verification', 'output'), /npm install exit 0/);
  assert.match(textField(record, 'verification', 'output'), /linked worktree .*down 0/);
});
