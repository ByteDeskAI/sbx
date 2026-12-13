import assert from 'node:assert/strict';
import test from 'node:test';
import { runSuite } from '../src/conformance/harness.ts';
import { pluginRuntimeChecks, runtimeChecks } from '../src/conformance/runtime.ts';
import { FakeEngine } from './conformance/fakes.ts';

class Fixture extends FakeEngine {
  declared = ['containers', 'networks'];
  override capabilities(): string[] { return [...this.declared]; }
  async forward(): Promise<never> { assert.fail('no forwarding capability'); }
}

void test('runtime checks honor a minimal container engine without optional capabilities', async () => {
  const engine = new Fixture();
  const suite = runtimeChecks('minimal', { open: () => engine, engineOptions: {}, unsafeOptions: [{ unsupported: true }] });
  const reports = await runSuite(suite);
  assert.deepEqual(reports.filter(result => result.status === 'failed'), []);
  assert.equal(reports.length, suite.checks.length);
  assert.deepEqual(reports.filter(result => result.status === 'skipped').map(result => result.message), [
    'the runtime declares no exec capability', 'the runtime declares no publish capability',
    'no lookup by ownership marks', 'no lookup by ownership marks',
  ]);
  assert.equal(engine.objects.size, 0);
  assert.deepEqual(engine.executions, []);
  assert.ok(engine.mutations.some(([action]) => action === 'start'));
});

void test('plugin conformance distinguishes unavailable capabilities from missing methods', async () => {
  const engine = new Fixture();
  const check = async (omitted?: string) => runSuite(pluginRuntimeChecks('fixture', {
    open: () => engine, offers: async method => method !== omitted,
  }));
  const complete = await check();
  assert.deepEqual(complete.map(row => row.status), ['passed', 'passed', 'passed', 'passed']);
  assert.equal(engine.objects.size, 0);
  engine.declared = ['containers'];
  const missing = await check('create');
  assert.deepEqual(missing.map(row => row.status), ['failed', 'passed', 'skipped', 'passed']);
  assert.match(missing[0]?.message ?? '', /needs create/);
  assert.equal(missing[2]?.message, 'the runtime declares no networks capability');
  engine.declared = ['networks'];
  const invalid = await check();
  assert.deepEqual(invalid.map(row => row.status), ['failed', 'passed', 'passed', 'skipped']);
  assert.equal(invalid[3]?.message, 'the runtime declares no containers capability');
  assert.equal(engine.objects.size, 0);
});

void test('runtime conformance reports cleanup failure separately from the check that failed', async () => {
  const engine = new Fixture();
  engine.remove = async () => { throw new Error('fixture cannot remove'); };
  const suite = runtimeChecks('unavailable removal', { open: () => engine });
  const lifecycle = suite.checks.find(check => check.title.startsWith('creates, starts'));
  assert.ok(lifecycle);
  const results = await runSuite({ ...suite, checks: [lifecycle] });
  assert.deepEqual(results.map(result => result.status), ['failed', 'failed']);
  assert.deepEqual(results[1], {
    id: 'conformance/teardown', status: 'failed', message: 'Conformance objects are still on the engine.',
  });
  assert.ok(engine.objects.size > 0);
});
