import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Ajv from 'ajv';
import schema from '../schema/plan-v1.json' with { type: 'json' };
import { compilePlan } from '../src/plan/compiler.js';
import { planReport } from '../src/plan/report.js';
import { containerLauncher, validateContainer } from '../src/run/containers.js';
import { runtimeProviders, supports } from '../src/run/providers.js';
import { checkCapabilities } from '../src/wiring/index.js';

const volume = { source: 'state', target: '/data' };
const persistent = { ...volume, lifecycle: 'persistent' };
const service = { run: 'container', workload: { image: 'example.invalid/store:1' } };

/** @param {import('node:test').TestContext} t @param {object} services @param {string} [apiVersion]
 * @returns {Promise<Awaited<ReturnType<typeof compilePlan>>>} */
async function planFor(t, services, apiVersion = 'sandbox/v1alpha2') {
  const tree = await mkdtemp(join(tmpdir(), 'sbx-storage-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion, source: { kind: 'overlay' }, services }));
  return compilePlan({ tree });
}

test('persistent mounts survive plan reporting and cannot enter the run allocator', async (t) => {
  const plan = await planFor(t, {
    writer: { ...service, storage: [persistent] },
    reader: { ...service, storage: [{ ...persistent, readOnly: true }] },
  });
  const ajv = new Ajv({ strictRequired: false, strictTypes: false });
  const validate = ajv.compile(schema);
  for (const output of [plan, planReport(plan, true), planReport(plan, false)]) {
    assert.ok(validate(JSON.parse(JSON.stringify(output))), ajv.errorsText(validate.errors));
    for (const { storage: [mount] } of output.workloads) {
      assert.equal(mount.lifetime, 'persistent');
      assert.equal(mount.noCopy, true);
      assert.ok(!Object.hasOwn(mount, 'lifecycle'));
    }
  }
  assert.equal(supports({}, 'persistent-volumes'), false);
  const refusal = { code: 'PROVIDER_CAPABILITY', message: /persistent-volumes/ };
  for (const type of ['docker', 'podman', 'kubernetes']) {
    const runtime = { instance: { type, name: type }, capabilities: runtimeProviders.get(type).capabilities };
    assert.throws(() => checkCapabilities(plan, { runtime }), refusal);
  }
  const [workload] = plan.workloads;
  assert.throws(() => validateContainer(workload), refusal);
  await assert.rejects(containerLauncher({}, {}, {}).start(workload), refusal);
});

test('storage stays run-scoped unless explicitly opted in with v1alpha2', async (t) => {
  for (const mount of [volume, { ...volume, lifecycle: 'run' }]) {
    const plan = await planFor(t, { store: { ...service, storage: [mount] } });
    const [{ location, ...fields }] = plan.workloads[0].storage;
    assert.deepEqual(fields, { ...volume, kind: 'volume', lifetime: 'run' });
  }
  await assert.rejects(planFor(t, { store: { ...service, storage: [persistent] } }, 'sandbox/v1alpha1'),
    { code: 'INVALID_OVERLAY' });
  await assert.rejects(planFor(t, { store: { ...service, storage: [{ ...volume, lifecycle: 'forever' }] } }),
    { code: 'INVALID_OVERLAY' });
});

test('rejects mixed ownership, competing writers and implicit image copies', async (t) => {
  for (const mount of [persistent, volume, { ...volume, readOnly: true }]) {
    await assert.rejects(planFor(t, {
      writer: { ...service, storage: [persistent] }, other: { ...service, storage: [mount] },
    }), { code: 'INVALID_ATTACHMENT' });
  }
  await assert.rejects(planFor(t, { writer: { ...service, storage: [{ ...persistent, noCopy: false }] } }),
    { code: 'INVALID_ATTACHMENT' });
});

test('only writers selected in the same profile compete for a template volume', async (t) => {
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
  const plan = await compilePlan({ tree, profile: 'single' });
  assert.deepEqual(plan.capabilities.containers.map(({ id }) => id), ['primary']);
  assert.equal(plan.capabilities.containers[0].storage[0].lifetime, 'persistent');
  await assert.rejects(compilePlan({ tree, profile: 'both' }), { code: 'INVALID_ATTACHMENT' });
});
