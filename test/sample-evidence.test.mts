import assert from 'node:assert/strict';
import test from 'node:test';
import { darwin } from './fixtures/plugins/sample-evidence/darwin.mts';
import { ownedBy } from '../src/plugins/evidence.ts';
import { evidenceChecks } from '../src/conformance/evidence.ts';
import { runSuite } from '../src/conformance/harness.ts';

void test('a failed evidence assertion still retires both guarded listeners', async () => {
  const stopped: number[] = [];
  let started = 0;
  const results = await runSuite(evidenceChecks('incomplete', {
    source: { type: process.platform, listenerOwned: async () => { throw new Error('Incomplete evidence'); } },
    start: async () => {
      const pid = ++started;
      return { handle: { pid, guard: pid, monitor: 1 }, port: 1234, stop: async () => { stopped.push(pid); } };
    },
  }));
  assert.equal(results.at(-1)?.status, 'failed');
  assert.deepEqual(stopped, [2, 1]);
});

const table = `,state,
node.42,,
tcp4 127.0.0.1:53147<->*:*,Listen,
tcp6 ::.53147<->*.*,Listen,
tcp-helper.43,,
tcp4 *.53147<->*.*,Listen,
other.44,,
tcp4 *.53148<->*.*,Listen,
tcp4 *.53147<->*.*,Established,`;

void test('the macOS sample bounds each lookup and checks all distinct listener PIDs', () => {
  const observation = darwin(53147, 41, (path, args, options) => {
    assert.ok(options.timeout > 0 && options.timeout <= 1500);
    assert.equal(options.killSignal, 'SIGKILL');
    if (path === '/usr/bin/nettop') return table;
    assert.equal(path, '/usr/sbin/lsof');
    if (args.includes('-FpgR')) {
      assert.deepEqual(args.slice(-3), ['-p', '41', '-FpgR']);
      return 'p41\ng41\nR40\n';
    }
    assert.deepEqual(args.slice(-6), ['-a', '-p', '42,43', '-iTCP:53147', '-sTCP:LISTEN', '-Fpg']);
    return 'p42\ng41\np43\ng43\n';
  });
  assert.deepEqual(observation.listeners, [{ pid: 42, group: 41 }, { pid: 43, group: 43 }]);
  assert.equal(ownedBy({ guard: 41, monitor: 40 }, observation), false);
});

void test('the macOS sample never scans all processes for an unused port', () => {
  const observation = darwin(53149, 41, (path, args) => {
    if (path === '/usr/bin/nettop') return table;
    assert.deepEqual(args.slice(-3), ['-p', '41', '-FpgR']);
    return 'p41\ng41\nR40\n';
  });
  assert.deepEqual(observation.listeners, []);
});

void test('the macOS sample rejects incomplete snapshots and failed lookups', () => {
  for (const invalid of ['', ',state,\ntcp4 *.53147<->*.*,Listen,', ',state,\nnode.0,,\ntcp6 ::.53147<->*.*,Listen,']) {
    assert.throws(() => darwin(53147, 41, () => invalid), /Missing socket table|Unknown socket owner/);
  }
  for (const partial of ['p42\ng41\n', 'p42\ng41\np43\n']) {
    assert.throws(() => darwin(53147, 41, (path) => path === '/usr/bin/nettop' ? table : partial),
      /Missing owner|Incomplete process record/);
  }
  assert.throws(() => darwin(53147, 41, (path) => {
    if (path === '/usr/bin/nettop') return table;
    throw new Error('timeout');
  }), /timeout/);
});

void test('listener ownership needs complete evidence and a matching guard and monitor', () => {
  const expected = { guard: 41, monitor: 40 };
  const leader = { pid: 41, group: 41, parent: 40 };
  const listeners = [{ pid: 42, group: 41 }, { pid: 43, group: 41 }];
  const complete = { complete: true, leader, listeners };
  assert.equal(ownedBy(expected, complete), true);
  assert.equal(ownedBy(expected, { ...complete, listeners: [] }), false);
  for (const observation of [
    { complete: true, listeners }, { ...complete, complete: false },
    ...[{ pid: 2 }, { group: 3 }, { parent: 4 }].map(change => ({ ...complete, leader: { ...leader, ...change } })),
  ]) assert.throws(() => ownedBy(expected, observation), /Incomplete listener ownership evidence/);
});

void test('the sample rejects unknown listener formats and missing guard records', () => {
  for (const row of ['unexpected,Listen,', 'tcp4 unknown,Listen,']) {
    assert.throws(() => darwin(53147, 41, () => ',state,\nnode.42,,\n' + row), /Unknown listener/);
  }
  for (const record of ['', 'p41\ng41\n', 'p1\ng41\nR40\n']) {
    assert.throws(() => darwin(53149, 41, path => path === '/usr/bin/nettop' ? table : record), /Missing guard/);
  }
});
