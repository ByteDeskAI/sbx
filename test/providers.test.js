import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry } from '../src/providers/registry.ts';
import {
  missingCapabilities, requiredCapabilities, runtimeCapabilities, runtimeMethods, runtimeProviders, supports,
} from '../src/run/providers.ts';

test('a registry checks provider shape, refuses duplicates and names known types', () => {
  const registry = createRegistry('widget', ['make']);
  assert.throws(() => registry.register({ type: 'Bad', make() {} }), { code: 'PROVIDER_INVALID' });
  assert.throws(() => registry.register({ type: 'plain' }), { code: 'PROVIDER_INVALID' });
  registry.register({ type: 'plain', make() {} });
  assert.throws(() => registry.register({ type: 'plain', make() {} }), { code: 'PROVIDER_CONFLICT' });
  assert.throws(() => registry.get('other'), (error) => error.code === 'PROVIDER_UNKNOWN' && /Known: plain/.test(error.message));
  assert.equal(registry.has('plain'), true);
  assert.deepEqual(registry.types(), ['plain']);
});

test('each built-in runtime opens with its type, its capabilities and the methods of its contract', () => {
  assert.deepEqual(runtimeProviders.types(), ['docker', 'kubernetes', 'native', 'podman']);
  for (const type of runtimeProviders.types()) {
    const provider = runtimeProviders.get(type);
    const runtime = provider.open(type === 'native' ? undefined : { socket: '/nonexistent/sbx-test.sock' });
    try {
      assert.equal(runtime.type, type);
      assert.deepEqual(runtime.capabilities(), provider.capabilities);
      for (const capability of runtime.capabilities()) assert.ok(runtimeCapabilities.includes(capability), capability);
      for (const method of runtimeMethods[provider.workloads]) assert.equal(typeof runtime[method], 'function', type + '.' + method);
    } finally {
      runtime.close?.();
    }
  }
  const docker = runtimeProviders.get('docker').open({ socket: '/nonexistent/sbx-test.sock' });
  for (const method of ['image', 'start', 'state', 'exec', 'logs']) assert.equal(typeof docker[method], 'function', method);
  docker.close();
});

test('a plan names the capabilities it needs, and a gap names the workload', () => {
  const plan = { capabilities: {
    containers: [{ id: 'db', ports: [{ target: 5432 }], storage: [{ target: '/data' }] }],
    probes: [{ id: 'db', probe: { test: ['CMD', 'true'] } }],
    jobs: [{ id: 'fill', seed: { database: 'db' } }],
  } };
  assert.deepEqual(requiredCapabilities(plan).map(({ capability }) => capability).sort(),
    ['containers', 'exec', 'images', 'networks', 'publish', 'state', 'volumes']);
  const limited = { capabilities: () => ['containers', 'networks', 'images', 'publish', 'volumes', 'state'] };
  assert.deepEqual(missingCapabilities(plan, limited), [{ capability: 'exec', workload: 'fill' }]);
  assert.deepEqual(missingCapabilities({ capabilities: {} }, limited), []);
  // An engine that lists no capabilities is judged by its methods.
  assert.equal(supports({ exec() {} }, 'exec'), true);
  assert.equal(supports({}, 'exec'), false);
  assert.equal(supports(undefined, 'containers'), false);
});
