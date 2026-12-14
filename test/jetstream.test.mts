import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { openDocker, startFixture, stopFixture } from './fixtures/docker-run.ts';
import { marks } from '../src/run/store.ts';
import { collectRuns, startDockerRun } from '../src/run/supervisor.ts';
import { manageVolumes } from '../src/run/volumes.ts';

type Exercise = (exec: (argv: string[]) => Promise<string>) => Promise<void>;
interface Collection { candidates: { reason: string }[]; results: { issues: unknown[] }[] }
interface Consumer { ack_floor: Position; delivered: Position; num_ack_pending: number }
interface Position { stream_seq: number }
interface State { first_seq: number; last_seq: number; messages: number }
function position(value: unknown): value is Position {
  return !!value && typeof value === 'object' && 'stream_seq' in value && Number.isInteger(value.stream_seq);
}
function consumer(json: string): Consumer {
  const value: unknown = JSON.parse(json);
  assert.ok(value && typeof value === 'object' && 'ack_floor' in value && position(value.ack_floor) &&
    'delivered' in value && position(value.delivered) && 'num_ack_pending' in value && typeof value.num_ack_pending === 'number');
  return { ack_floor: value.ack_floor, delivered: value.delivered, num_ack_pending: value.num_ack_pending };
}
function streamState(json: string): State {
  const value: unknown = JSON.parse(json);
  assert.ok(value && typeof value === 'object' && 'state' in value);
  const { state } = value;
  assert.ok(state && typeof state === 'object' && 'first_seq' in state && typeof state.first_seq === 'number' &&
    'last_seq' in state && typeof state.last_seq === 'number' && 'messages' in state && typeof state.messages === 'number');
  return { first_seq: state.first_seq, last_seq: state.last_seq, messages: state.messages };
}

const broker = process.env['SBX_TEST_NATS_IMAGE'];
const client = process.env['SBX_TEST_NATS_BOX'];
const socket = process.env['SBX_TEST_DOCKER_SOCKET'];

void test('JetStream retains messages and durable positions with no host ports', {
  skip: !broker || !client || !socket, timeout: 180_000,
}, async (t) => {
  assert.ok(socket && broker && client);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-jetstream-')));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  for (const path of [tree, store, grantStore]) await mkdir(path, { mode: 0o700 });
  const engine = openDocker(socket);
  const authority = { launcher: fileURLToPath(new URL('../bin/sbx.js', import.meta.url)), grantStore };
  const values = { tree, 'run-store': store, 'docker-socket': socket };
  t.after(async () => {
    engine.close();
    const { volumes } = await manageVolumes({ values, positionals: ['ls'] });
    for (const { id, source } of volumes) {
      await manageVolumes({ values: { ...values, confirm: id }, positionals: ['rm', source] });
    }
    await rm(base, { recursive: true, force: true });
  });

  /** @param {string} source @param {boolean} expire @param {(exec: (argv: string[]) => Promise<string>) => Promise<void>} exercise */
  async function cycle(source: 'data' | 'restore', expire: boolean, exercise: Exercise): Promise<void> {
    await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
      apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance: { ttlSeconds: 300 },
      services: {
        broker: { run: 'container', workload: { image: broker }, argv: ['nats-server', '-js', '-sd', '/data'],
          storage: [{ source, target: '/data', lifecycle: 'persistent' }] },
        client: { run: 'container', workload: { image: client }, argv: ['sleep', '300'],
          storage: [{ source: 'archive', target: '/backup', lifecycle: 'persistent' }] },
      },
    }));
    const { record, result } = await startFixture({ tree, authority, store, engine });
    try {
      assert.deepEqual(result.publications, []);
      const box = record.resources.find(({ kind, logical }) => kind === 'container' && logical === 'client');
      assert.ok(box);
      const { id } = box;
      const expected = { id, labels: marks(record, box) };
      /** @param {string[]} args @returns {Promise<string>} */
      async function exec(args: string[]): Promise<string> {
        const argv = ['nats', '--server=nats://broker:4222', '--timeout=5s', ...args];
        const output = await engine.exec(id, expected, argv, { timeoutMs: 20_000 });
        assert.equal(output.code, 0, args.join(' ') + ': ' + output.stderr + output.stdout);
        return output.stdout.trim();
      }
      for (let retry = 0; ; retry++) {
        try { await exec(['stream', 'ls', '--json']); break; }
        catch (error) { if (retry >= 4) throw error; await delay(250); }
      }
      const checksums = ['sh', '-ec', 'cd /backup && find current -type f -exec sha256sum {} + > SHA256SUMS && test -s SHA256SUMS'];
      if (source === 'restore') {
        const result = await engine.exec(id, expected, ['sh', '-ec', 'cd /backup && sha256sum -c SHA256SUMS']);
        assert.equal(result.code, 0, result.stderr);
      }
      await exercise(exec);
      if (expire) {
        const result = await engine.exec(id, expected, checksums);
        assert.equal(result.code, 0, result.stderr);
      }
    } finally {
      if (expire) {
        const expiry = record.expiresAt;
        assert.ok(typeof expiry === 'number');
        const report: Collection = await collectRuns({ tree, store, engine, apply: true, clock: () => expiry + 1 });
        assert.equal(report.results.length, 1);
        assert.deepEqual(report.results[0]?.issues, []);
      } else {
        await stopFixture({ store, tree, engine, id: record.id });
      }
    }
  }

  const info = ['consumer', 'info', 'EVENTS', 'worker', '--json'];
  const next = ['consumer', 'next', 'EVENTS', 'worker', '--raw'];
  const stream = ['stream', 'info', 'EVENTS', '--json'];
  await cycle('data', false, async (exec) => {
    t.diagnostic(await exec(['--version']));
    await exec(['stream', 'add', 'EVENTS', '--subjects=events', '--storage=file', '--defaults']);
    await exec(['consumer', 'add', 'EVENTS', 'worker', '--pull', '--ack=explicit', '--wait=2s', '--defaults']);
    await exec(['pub', 'events', 'first']);
    assert.equal(await exec([...next, '--ack']), 'first');
    await exec(['pub', 'events', 'second', '-H', 'Nats-Msg-Id:second']);
    assert.equal(await exec([...next, '--no-ack']), 'second');
  });
  const original = await manageVolumes({ values, positionals: ['inspect', 'data'] });
  for (const phase of ['lease', 'started']) {
    const child = fileURLToPath(new URL('./fixtures/interrupt-supervisor.mts', import.meta.url));
    const result = spawnSync(process.execPath, [child, phase, tree, grantStore, store], {
      encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, 'SIGKILL', result.stderr);
    const id = result.stdout;
    try {
      const attached = await manageVolumes({ values, positionals: ['inspect', 'data'] });
      assert.equal(attached.volumes[0]?.lease, id);
      await assert.rejects(startDockerRun({ tree }, authority, { store, engine }), { code: 'VOLUME_BUSY' });
    } finally {
      await stopFixture({ tree, store, engine, id });
    }
    await stopFixture({ tree, store, engine, id });
    // The rejected competing start has its own failed journal. Collect it before the expiry case.
    const cleanup: Collection = await collectRuns({ tree, store, engine, apply: true });
    assert.deepEqual(cleanup.candidates.map(({ reason }) => reason), ['failed']);
    assert.deepEqual(cleanup.results.map(({ issues }) => issues), [[]]);
    assert.deepEqual(await manageVolumes({ values, positionals: ['inspect', 'data'] }), original);
  }
  await cycle('data', true, async (exec) => {
    const state = consumer(await exec(info));
    assert.equal(state.ack_floor.stream_seq, 1);
    assert.equal(state.delivered.stream_seq, 2);
    assert.equal(state.num_ack_pending, 1);
    await exec(['pub', 'events', 'second', '-H', 'Nats-Msg-Id:second']);
    assert.equal(streamState(await exec(stream)).messages, 2);
    await exec(['backup', 'account', '--check', '--consumers', '--critical-warnings', '--force', '/backup/current']);
    assert.equal(await exec([...next, '--ack']), 'second');
    await exec(['pub', 'events', 'after-backup']);
  });
  assert.deepEqual(await manageVolumes({ values, positionals: ['inspect', 'data'] }), original);
  await cycle('data', false, async (exec) => {
    assert.equal(consumer(await exec(info)).ack_floor.stream_seq, 2);
    assert.equal(await exec([...next, '--ack']), 'after-backup');
  });
  await cycle('restore', false, async (exec) => {
    await exec(['backup', 'restore', 'account', '/backup/current']);
    const state = streamState(await exec(stream));
    assert.deepEqual([state.first_seq, state.last_seq, state.messages], [1, 2, 2]);
    for (const [sequence, payload] of [['1', 'first'], ['2', 'second']] as const) {
      const message: unknown = JSON.parse(await exec(['stream', 'get', 'EVENTS', sequence, '--json']));
      assert.ok(message && typeof message === 'object' && 'data' in message && typeof message.data === 'string');
      assert.equal(Buffer.from(message.data, 'base64').toString(), payload);
    }
    const durable = consumer(await exec(info));
    assert.equal(durable.ack_floor.stream_seq, 1);
    assert.equal(durable.num_ack_pending, 1);
    assert.equal(await exec([...next, '--ack']), 'second');
    await exec(['pub', 'events', 'new']);
    assert.equal(await exec([...next, '--ack']), 'new');
  });
});
