import { newIdentity } from '../src/domain/identity.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Ajv } from 'ajv';
import schema from '../schema/plan-v1.json' with { type: 'json' };
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { runtimeValues } from '../src/run/values.ts';
import type { Run } from '../src/run/controller.ts';
import { containerLauncher, validateContainer } from '../src/run/containers.ts';
import { runtimeProviders, supports } from '../src/run/providers.ts';
import { checkCapabilities } from '../src/wiring/index.ts';

import type { TestContext } from 'node:test';
import type { BoundPort, Port } from '../src/wiring/bindings.ts';

interface Mount { lifetime: string; noCopy?: boolean; location?: object }
interface Workload { id: string; storage: Mount[] }
interface Plan { workloads: Workload[]; capabilities: { containers: Workload[] } }
const ajv = new Ajv({ strictRequired: false, strictTypes: false });
const validate = ajv.compile<Plan>(schema);
function checkedPlan<T extends Plan>(value: T): T {
  assert.ok(validate(value), ajv.errorsText(validate.errors));
  return value;
}
function port(port: Port, type: string): BoundPort {
  const source = { layer: 'builtin' } as const;
  const provider: unknown = runtimeProviders.get(type);
  assert.ok(provider && typeof provider === 'object' && 'capabilities' in provider &&
    Array.isArray(provider.capabilities) && provider.capabilities.every(item => typeof item === 'string'));
  return { port, source, binding: type, overridden: [], located: false, capabilities: provider.capabilities,
    instance: { source, type, name: type, options: {} } };
}
const volume = { source: 'state', target: '/data' };
const persistent = { ...volume, lifecycle: 'persistent' };
const service = { run: 'container', workload: { image: 'example.invalid/store:1' } };

/** @param {import('node:test').TestContext} t @param {object} services @param {string} [apiVersion]
 * @returns {Promise<Awaited<ReturnType<typeof compilePlan>>>} */
async function planFor(t: TestContext, services: object, apiVersion = 'sandbox/v1alpha2') {
  const tree = await mkdtemp(join(tmpdir(), 'sbx-storage-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion, source: { kind: 'overlay' }, services }));
  return checkedPlan(await compilePlan({ tree }));
}

void test('persistent mounts survive plan reporting and cannot enter the run allocator', async (t) => {
  const plan = await planFor(t, {
    writer: { ...service, storage: [persistent] },
    reader: { ...service, storage: [{ ...persistent, readOnly: true }] },
  });
  for (const output of [plan, planReport(plan, true), planReport(plan, false)]) {
    assert.ok(validate(JSON.parse(JSON.stringify(output))), ajv.errorsText(validate.errors));
    for (const { storage: [mount] } of checkedPlan(output).workloads) {
      assert.ok(mount);
      assert.equal(mount.lifetime, 'persistent');
      assert.equal(mount.noCopy, true);
      assert.ok(!Object.hasOwn(mount, 'lifecycle'));
    }
  }
  assert.equal(supports({}, 'persistent-volumes'), false);
  const refusal = { code: 'PROVIDER_CAPABILITY', message: /persistent-volumes/ };
  for (const type of ['podman', 'kubernetes']) {
    const runtime = port('runtime', type);
    const processes = port('processes', 'native');
    assert.throws(() => checkCapabilities(plan, { runtime, processes }), refusal);
  }
  const [workload] = plan.workloads;
  assert.ok(workload);
  assert.throws(() => validateContainer(workload, undefined), refusal);
  const unexpected = (): never => assert.fail('Unqualified storage must fail before effects');
  const run: Run = {
    id: newIdentity('run'), generation: newIdentity('generation'), expiresAt: null, logPath: '', workPath: '',
    emit: unexpected, saveIdentities: unexpected, stopRequested: unexpected, update: unexpected,
    inspectResource: unexpected, resources: unexpected, pinEngine: unexpected, attachVolume: unexpected,
    create: unexpected, startContainer: unexpected, recordProcess: unexpected, retireProcess: unexpected,
  };
  const values = runtimeValues(plan, new Map(), new Map());
  const engine = { type: 'unsupported', image: unexpected };
  await assert.rejects(containerLauncher(run, engine, values).start(workload), refusal);
});

void test('storage stays run-scoped unless explicitly opted in with v1alpha2', async (t) => {
  for (const mount of [volume, { ...volume, lifecycle: 'run' }]) {
    const plan = await planFor(t, { store: { ...service, storage: [mount] } });
    const mountRow = plan.workloads[0]?.storage[0];
    assert.ok(mountRow);
    const { location: _location, ...fields } = mountRow;
    assert.deepEqual(fields, { ...volume, kind: 'volume', lifetime: 'run' });
  }
  await assert.rejects(planFor(t, { store: { ...service, storage: [persistent] } }, 'sandbox/v1alpha1'),
    { code: 'INVALID_OVERLAY' });
  await assert.rejects(planFor(t, { store: { ...service, storage: [{ ...volume, lifecycle: 'forever' }] } }),
    { code: 'INVALID_OVERLAY' });
});

void test('rejects mixed ownership, competing writers and implicit image copies', async (t) => {
  for (const mount of [persistent, volume, { ...volume, readOnly: true }]) {
    await assert.rejects(planFor(t, {
      writer: { ...service, storage: [persistent] }, other: { ...service, storage: [mount] },
    }), { code: 'INVALID_ATTACHMENT' });
  }
  await assert.rejects(planFor(t, { writer: { ...service, storage: [{ ...persistent, noCopy: false }] } }),
    { code: 'INVALID_ATTACHMENT' });
});

void test('only writers selected in the same profile compete for a template volume', async (t) => {
  const tree = await mkdtemp(join(tmpdir(), 'sbx-storage-profile-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' },
    templates: { store: { run: 'container', image: 'example.invalid/store:1', storage: [persistent] } },
    services: { archive: { ...service, storage: [persistent] } },
    profiles: {
      single: { services: { primary: { use: 'store' } } },
      both: { services: { primary: { use: 'store' }, secondary: { use: 'store' } } },
    },
  }));
  const profilePlan = (profile: string) => {
    const options = { tree, profile };
    return compilePlan(options);
  };
  const plan = checkedPlan(await profilePlan('single'));
  assert.deepEqual(plan.capabilities.containers.map(({ id }) => id), ['primary']);
  assert.equal(plan.capabilities.containers[0]?.storage[0]?.lifetime, 'persistent');
  await assert.rejects(profilePlan('both'), { code: 'INVALID_ATTACHMENT' });
});
