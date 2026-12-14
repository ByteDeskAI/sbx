import { newIdentity } from '../src/domain/identity.ts';
import assert from 'node:assert/strict';
import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openRunStore } from '../src/run/store.ts';
import { volumeIntent, volumeKey, type VolumeRecord } from '../src/run/volume-registry.ts';

const cli = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const overlay = new URL('./fixtures/compatibility/sandbox.yaml', import.meta.url);
type Interruption = 'lost reply before deletion' | 'lost reply after deletion' | 'crash after acknowledgement';
interface CommandResult {
  readonly status: number | string;
  readonly stdout: string;
  readonly stderr: string;
}

for (const interruption of ['lost reply before deletion', 'lost reply after deletion', 'crash after acknowledgement'] as const) {
  await test('volume rm recovery: ' + interruption, async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-vr-')));
    const tree = join(home, 'tree');
    const runs = join(home, 'runs');
    const socket = join(home, 's');
    const server = createServer();
    t.after(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(home, { recursive: true, force: true });
    });
    await mkdir(tree);
    await mkdir(runs, { mode: 0o700 });
    await copyFile(overlay, join(tree, 'sandbox.yaml'));
    const store = await openRunStore(runs, { initialize: true });
    const storeId = store.id;
    assert.ok(typeof storeId === 'string');
    const volume: VolumeRecord = {
      version: 1, store: storeId, tree, profile: null, engine: 'docker:fixture', source: 'data',
      id: randomUUID(), generation: randomUUID(), stamp: 'original', lease: null,
    };
    const key = volumeKey(volume);
    const { name, marks } = volumeIntent(volume);
    await store.withVolume(key, (journal) => journal.save(volume));

    // Both interrupted runs still reference the retained volume, but neither holds its lease.
    const down = newIdentity('run');
    const gc = newIdentity('run');
    for (const id of [down, gc]) {
      await store.lock(id, () => store.save({
        version: 1, id, storeId, tree, generation: newIdentity('generation'), status: 'stopping', engine: volume.engine,
        createdAt: 1, expiresAt: null, resources: [], processes: [], volumeKeys: [key],
      }), true);
    }

    let stamp = volume.stamp;
    let deletes = 0;
    let fault: Interruption | undefined = interruption;
    let removing: ChildProcess | undefined;
    server.on('request', (request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/v1.48/info') {
        response.end(JSON.stringify({ OSType: 'linux', OperatingSystem: 'Docker Desktop', ServerVersion: '28.0.0', ID: 'fixture' }));
        return;
      }
      assert.equal(request.url, '/v1.48/volumes/' + name);
      if (request.method === 'DELETE') {
        deletes++;
        if (fault !== 'lost reply before deletion') stamp = null;
        if (fault?.startsWith('lost reply')) {
          response.destroy();
          return;
        }
        response.writeHead(204).end();
        return;
      }
      assert.equal(request.method, 'GET');
      if (stamp === null) {
        // The CLI has received the DELETE acknowledgement and is verifying absence
        // under the volume lock. Stop only this fixture child before it can forget.
        if (fault === 'crash after acknowledgement') assert.ok(removing?.kill('SIGKILL'));
        response.writeHead(404).end();
        return;
      }
      response.end(JSON.stringify({ Name: name, CreatedAt: stamp, Labels: marks }));
    });
    server.listen(socket);
    await once(server, 'listening');

    function invoke(...args: string[]): Promise<CommandResult> {
      const flags = ['--run-store', runs, '--json'];
      if (args[1] !== 'ls') flags.push('--docker-socket', socket);
      return new Promise((resolve) => {
        const child = execFile(process.execPath, [cli, ...args, ...flags], {
          cwd: tree, env: { HOME: home, XDG_CONFIG_HOME: join(home, 'config') }, timeout: 30_000,
        }, (error, stdout, stderr) => {
          removing = undefined;
          resolve({ status: error?.signal ?? error?.code ?? 0, stdout, stderr });
        });
        if (args[1] === 'rm') removing = child;
      });
    }
    async function success(...args: string[]): Promise<unknown> {
      const result = await invoke(...args);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
    async function failure(code: string, ...args: string[]): Promise<void> {
      const result = await invoke(...args);
      assert.notEqual(result.status, 0);
      const report: unknown = JSON.parse(result.stderr);
      assert.ok(report && typeof report === 'object' && 'error' in report);
      assert.ok(report.error && typeof report.error === 'object' && 'code' in report.error);
      assert.equal(report.error.code, code);
    }

    const remove = ['volume', 'rm', 'data', '--confirm', volume.id];
    const inspect = ['volume', 'inspect', 'data'];
    const inventory = {
      version: 1, volumes: [{ id: volume.id, source: 'data', profile: null, state: 'retained', lease: null }],
    };
    if (interruption === 'crash after acknowledgement') assert.equal((await invoke(...remove)).status, 'SIGKILL');
    else await failure('ENGINE_UNAVAILABLE', ...remove);
    fault = undefined;
    assert.equal(deletes, 1);
    assert.deepEqual(await success('volume', 'ls'), inventory);
    assert.deepEqual(await store.withVolume(key, (journal) => journal.read()), volume);

    await success('down', down);
    const collected = await success('gc', '--apply');
    assert.ok(collected && typeof collected === 'object' && 'candidates' in collected);
    assert.deepEqual(collected.candidates, [{ id: gc, reason: 'pending' }]);
    for (const id of [down, gc]) {
      const record: unknown = await store.read(id);
      assert.ok(record && typeof record === 'object' && 'status' in record);
      assert.equal(record.status, 'stopped');
    }
    assert.equal(deletes, 1);
    assert.deepEqual(await store.withVolume(key, (journal) => journal.read()), volume);

    if (stamp !== null) {
      assert.deepEqual(await success(...inspect), inventory);
      await failure('VOLUME_CONFIRM', 'volume', 'rm', 'data', '--confirm', randomUUID());
      assert.equal(deletes, 1);
      assert.deepEqual(await success(...remove), { version: 1, volumes: [], removed: volume.id });
      assert.equal(deletes, 2);
      assert.deepEqual(await store.volumeKeys(), []);
    } else {
      await failure('VOLUME_MISMATCH', ...inspect);
      await failure('VOLUME_MISMATCH', ...remove);
      stamp = 'replacement';
      await failure('VOLUME_MISMATCH', ...remove);
      assert.equal(deletes, 1);
      assert.deepEqual(await success('volume', 'ls'), inventory);
    }
  });
}
