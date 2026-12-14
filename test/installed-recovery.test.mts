import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stagePackage } from '../tools/build.mts';
import { archiveMetadata, localEnv, localNpm } from '../scripts/local-npm.mts';

async function install(base: string): Promise<string> {
  let archive = process.env['SBX_TEST_TARBALL'];
  if (!archive) {
    const stage = await stagePackage({ parent: base });
    const pack = await localNpm(join(base, 'pack-home'), join(base, 'pack-prefix'));
    const result = pack(['pack', '--json', '--pack-destination', base, '.'], stage);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    archive = join(base, archiveMetadata(result.stdout).filename);
  }
  const prefix = join(base, 'prefix');
  const npm = await localNpm(join(base, 'npm-home'), prefix);
  const result = npm(['install', '--no-save', '--no-package-lock', await realpath(archive)], base);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const bin = join(prefix, 'node_modules/.bin/sbx');
  assert.equal(await realpath(bin), join(prefix, 'node_modules/@ryanhelms/sbx/bin/sbx.js'));
  return bin;
}

async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

void test('installed CLI recovers an alpha.2 journal and releases only the persistent lease', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-pkg-v1-')));
  const tree = join(base, 'tree');
  const runs = join(base, 'runs');
  const socket = join(base, 's');
  const server = createServer();
  t.after(async () => {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(base, { recursive: true, force: true });
  });
  const bin = await install(base);
  for (const path of [tree, runs]) await mkdir(path, { mode: 0o700 });
  await copyFile(new URL('./fixtures/compatibility/sandbox.yaml', import.meta.url), join(tree, 'sandbox.yaml'));

  // Independent v1 wire shapes from v0.1.0-alpha.2. Only this temporary directory owns the files.
  const store = randomUUID();
  const run = randomUUID();
  const generation = randomUUID();
  const token = randomUUID();
  const name = 'workbench-run-' + run + '-' + token;
  const marks = {
    'io.sandbox.store': store, 'io.sandbox.run': run, 'io.sandbox.generation': generation, 'io.sandbox.object': token,
  };
  const scope = { engine: 'docker:fixture', profile: null, source: 'data', store, tree };
  const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  const volume = { version: 1, ...scope, id: randomUUID(), generation: randomUUID(), stamp: 'retained', lease: run };
  const retained = 'workbench-run-' + volume.id + '-' + volume.generation;
  const resource = { kind: 'volume', token, name, logical: 'scratch', id: name, stamp: 'original', state: 'recorded' };
  const info = await stat(runs, { bigint: true });
  const directory = { path: runs, device: String(info.dev), inode: String(info.ino), owner: Number(info.uid) };
  const save = (file: string, data: object) => writeFile(join(runs, file + '.json'), JSON.stringify(data), { mode: 0o600 });
  await save('.store', { version: 1, id: store, directory });
  await save('volume-' + key, volume);
  // The original writer creates private SQLite lock files before recording resources.
  for (const lock of [run + '.lock', 'volume-' + key + '.json.lock']) {
    await writeFile(join(runs, lock), '', { flag: 'wx', mode: 0o600 });
  }
  await save(run, {
    version: 1, id: run, storeId: store, tree, generation, engine: scope.engine, status: 'stopping',
    createdAt: 1, expiresAt: null, processes: [], resources: [resource], volumeKeys: [key],
  });

  const deletes: string[] = [];
  let stamp = 'replacement';
  server.on('request', (req, res) => {
    const send = (body: object) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'DELETE') {
      deletes.push(req.url ?? '');
      if (req.url === '/v1.48/volumes/' + name) return res.writeHead(204).end();
    }
    if (req.method === 'GET') {
      if (req.url === '/v1.48/info') return send({
        OSType: 'linux', OperatingSystem: 'Docker Desktop', ServerVersion: '28.0.0', ID: 'fixture',
      });
      if (req.url === '/v1.48/volumes/' + name && !deletes.length) return send({ Name: name, CreatedAt: stamp, Labels: marks });
      if (req.url === '/v1.48/volumes/' + retained) return send({
        Name: retained, CreatedAt: volume.stamp, Labels: {
          'io.sandbox.store': store, 'io.sandbox.volume': volume.id,
          'io.sandbox.generation': volume.generation, 'io.sandbox.scope': key,
        },
      });
    }
    return res.writeHead(404).end();
  });
  server.listen(socket);
  await once(server, 'listening');
  async function invoke(status: number, ...args: string[]): Promise<unknown> {
    const flags = ['--run-store', runs, '--docker-socket', socket, '--json'];
    const output = await new Promise<string>((resolve, reject) => {
      execFile(bin, [...args, ...flags], { cwd: tree, env: { ...localEnv(base) }, timeout: 60_000 }, (error, stdout, stderr) => {
        if ((error?.code ?? 0) === status && !error?.signal && stdout) resolve(stdout);
        else reject(new Error(stderr || error?.message || stdout));
      });
    });
    return JSON.parse(output);
  }
  const leasePath = join(runs, 'volume-' + key + '.json');
  const journalPath = join(runs, run + '.json');
  const refused = await invoke(1, 'down', run);
  assert.ok(refused && typeof refused === 'object' && 'issues' in refused && Array.isArray(refused.issues));
  const issue: unknown = refused.issues[0];
  assert.ok(issue && typeof issue === 'object' && 'code' in issue);
  assert.equal(issue.code, 'OWNERSHIP_MISMATCH');
  assert.deepEqual(deletes, []);
  assert.deepEqual(await json(leasePath), volume);

  stamp = resource.stamp;
  const result = await invoke(0, 'gc', '--apply');
  assert.ok(result && typeof result === 'object' && 'candidates' in result);
  assert.deepEqual(result.candidates, [{ id: run, reason: 'pending' }]);
  const journal = await json(journalPath);
  assert.ok(journal && typeof journal === 'object' && 'status' in journal && 'resources' in journal);
  assert.equal(journal.status, 'stopped');
  assert.deepEqual(journal.resources, [{ ...resource, state: 'removed' }]);
  assert.deepEqual(await json(leasePath), { ...volume, lease: null });
  const again = await invoke(0, 'gc', '--apply');
  assert.ok(again && typeof again === 'object' && 'candidates' in again);
  assert.deepEqual(again.candidates, []);
  assert.deepEqual(await invoke(0, 'volume', 'inspect', scope.source), {
    version: 1, volumes: [{ id: volume.id, profile: null, source: scope.source, state: 'retained', lease: null }],
  });
  assert.deepEqual(deletes, ['/v1.48/volumes/' + name]);
});
