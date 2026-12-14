import assert from 'node:assert/strict';
import test from 'node:test';
import { detectedVersion, type Overlay } from '../src/plan/config.ts';
import { coerceCliInputValue, expandOverlay, mergeServiceSpecs, parseCliInputs, resolvePositiveSelection } from '../src/plan/expand.ts';
import type { InlineRoute, OverlayData, Service, ValueType } from '../src/plan/overlay.ts';

const location = { file: 'sandbox.yaml', line: 7, column: 3 };
function overlay(data: OverlayData): Overlay {
  return { version: detectedVersion, data, file: location.file, at: () => location };
}

void test('input parsing separates the first equals sign and enforces declared scalar bounds', () => {
  assert.deepEqual([...parseCliInputs()], []);
  assert.deepEqual([...parseCliInputs([' a =1', 'b=', 'a=x=y'])], [['a', 'x=y'], ['b', '']]);
  for (const entry of ['no-value', '=value', '   =value']) {
    assert.throws(() => parseCliInputs([entry]), { code: 'INVALID_ARGUMENT' });
  }
  const valid: [ValueType, string, string | number | boolean][] = [
    ['boolean', 'true', true], ['boolean', 'false', false], ['string', '001', '001'],
    ['port', '1', 1], ['port', '65535', 65535], ['number', '-2.5', -2.5],
  ];
  for (const [type, input, result] of valid) assert.equal(coerceCliInputValue(input, type, location), result);
  const invalid: [ValueType, string][] = [['boolean', '1'], ['number', ' '], ['number', 'NaN'],
    ['number', 'Infinity'], ['port', '0'], ['port', '65536'], ['port', '80.5']];
  for (const [type, input] of invalid) {
    assert.throws(() => coerceCliInputValue(input, type, location), { code: 'INVALID_INPUT', location });
  }
});

void test('service overrides merge mounts by target, dependencies by name and options per engine', () => {
  const base: Service = {
    needs: ['db', { target: 'cache' }], addEnv: { A: 'base', B: 2 },
    storage: [{ source: 'old', target: '/data' }, { source: 'logs', target: '/log' }],
    engineOptions: { docker: { cpu: 1, memory: 128 }, podman: { cpu: 2 } },
  };
  const child: Service = {
    needs: [{ target: 'db', condition: 'healthy' }, 'broker'], addEnv: { A: 'child' },
    storage: [{ source: 'new', target: '/data', lifecycle: 'persistent' }],
    engineOptions: { docker: { cpu: 3 }, kubernetes: { cpu: 4 } },
  };
  const originals = structuredClone([base, child]);
  assert.deepEqual(mergeServiceSpecs(base, child), {
    needs: [{ target: 'db', condition: 'healthy' }, { target: 'cache' }, 'broker'], addEnv: { A: 'child', B: 2 },
    storage: [{ source: 'new', target: '/data', lifecycle: 'persistent' }, { source: 'logs', target: '/log' }],
    engineOptions: { docker: { cpu: 3, memory: 128 }, podman: { cpu: 2 }, kubernetes: { cpu: 4 } },
  });
  assert.deepEqual(mergeServiceSpecs(base, {}), base);
  assert.deepEqual(mergeServiceSpecs({}, child), child);
  assert.deepEqual(mergeServiceSpecs({ needs: ['db'] }, { replaceNeeds: [] }), { replaceNeeds: [] });
  assert.deepEqual([base, child], originals);
});

void test('positive selection follows replacements and references and distinguishes omitted and empty job lists', () => {
  const profile = { name: 'local', positive: true, directServices: ['api', 'missing', 'hidden'], directJobs: null };
  const plans: Parameters<typeof resolvePositiveSelection>[1] = new Map([
    ['api', { dependencies: [{ target: 'db' }, { target: 'hidden' }, { target: 'opt', required: false }],
      references: [{ target: 'mock', effectiveTarget: 'real' }] }],
    ['mock', { run: 'fake', replacement: 'real' }], ['hidden', { run: 'exclude' }],
    ['real', { references: [{ target: 'api' }, { target: 'db' }] }], ['db', {}], ['opt', {}], ['seed', {}],
  ]);
  const jobs = { seed: { stage: 'beforeReady' as const, seed: { database: 'db' } } };
  const result = resolvePositiveSelection(profile, plans, jobs);
  assert.ok(result);
  assert.deepEqual([...result.activeIds], ['api', 'db', 'mock', 'real', 'seed']);
  assert.deepEqual(result.provenance.get('api'), { kind: 'profile', profile: 'local' });
  assert.deepEqual(result.provenance.get('db'), { kind: 'dependency', profile: 'local', requiredBy: ['api', 'real'] });
  assert.deepEqual(result.provenance.get('real'), { kind: 'dependency', profile: 'local', requiredBy: ['api', 'mock'] });
  assert.equal(resolvePositiveSelection({ ...profile, directJobs: [] }, plans, jobs)?.activeIds.has('seed'), false);
  assert.equal(resolvePositiveSelection({ ...profile, positive: false }, plans), null);
});

const route: InlineRoute = { listener: 'web', match: { kind: 'prefix', path: '/' } };
void test('all profiles and generated IDs are validated even when the failing profile is inactive', () => {
  const failures: [OverlayData, string][] = [
    [{ defaultProfile: 'missing' }, 'INVALID_PROFILE'],
    [{ templates: { bad: { use: 'missing' } } }, 'INVALID_REFERENCE'],
    [{ services: { app: { use: 'missing' } } }, 'INVALID_REFERENCE'],
    [{ profiles: { other: { inputs: { missing: 1 } } } }, 'INVALID_INPUT'],
    [{ profiles: { other: { jobs: ['missing'] } } }, 'INVALID_PROFILE'],
    [{ routes: { app: route }, services: { app: { route } } }, 'ROUTE_CONFLICT'],
    [{ checks: { app: {} }, services: { app: { check: { argv: ['true'] } } } }, 'INVALID_CHECK'],
    [{ checks: { 'app-ready': {} }, services: { app: { check: { ready: { url: '/' } } } } }, 'INVALID_CHECK'],
  ];
  for (const [data, code] of failures) {
    assert.throws(() => expandOverlay(overlay(data)), { code, location }, JSON.stringify(data));
  }
});

void test('inline routes and checks expand to unique IDs with locations on generated nodes', () => {
  const source = overlay({
    services: { api: { route: [route, { ...route, id: 'second' }],
      check: { ready: { argv: ['probe'], services: ['db', 'api'] } } } },
    profiles: { dev: { services: { api: { addEnv: { DEBUG: true } }, db: { run: 'container' } } } },
    defaultProfile: 'dev',
  });
  const { config, effectiveProfile } = expandOverlay(source);
  assert.equal(effectiveProfile, 'dev');
  assert.deepEqual(Object.keys(config.data.routes ?? {}), ['api-1', 'second']);
  assert.deepEqual(config.data.checks?.['api-ready']?.services, ['api', 'db']);
  assert.equal(config.node?.('checks', 'api-ready', 'argv', 0)?.kind, 'scalar');
  assert.equal(config.node?.('checks', 'api-ready', 'argv', 0, 'absent'), undefined);
  assert.deepEqual(config.at('routes', 'api-1', 'listener'), location);
  assert.deepEqual(config.data.services?.['api'], { addEnv: { DEBUG: true } });
  assert.deepEqual(source.data.services?.['api']?.route, [route, { ...route, id: 'second' }]);
});
