import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, realpath, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compilePlan, initOverlay } from '../src/plan/compiler.ts';
import { overlayErrors, readOverlay, projectPath } from '../src/plan/config.ts';
import type { OverlayData } from '../src/plan/overlay.ts';
async function root(t: TestContext): Promise<string> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-classify-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  return tree;
}
async function setup(t: TestContext, service: object) {
  const tree = await root(t);
  await writeFile(
    join(tree, 'compose.yaml'),
    JSON.stringify({ services: { api: { image: 'app', ...service }, db: { image: 'db' } } }),
  );
  async function plan(data: OverlayData) {
    await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha1', ...data }));
    return compilePlan({ tree });
  }
  return { tree, plan };
}

void test('overlay discovery distinguishes absent, forbidden and malformed files', async (t) => {
  const tree = await root(t);
  const empty = await readOverlay(tree);
  assert.equal(empty.file, null);
  assert.equal(empty.at('services').line, 1);
  assert.deepEqual(overlayErrors({ apiVersion: 1 }), []);
  assert.deepEqual(overlayErrors({ apiVersion: 'other' }), []);
  assert.equal(overlayErrors({ apiVersion: 'sandbox/v1alpha1' }), null);
  await assert.rejects(readOverlay(tree, 'missing.yaml'), { code: 'PATH_NOT_FOUND' });
  await writeFile(join(tree, '.env.local'), '');
  await symlink('.env.local', join(tree, 'alias.yaml'));
  for (const file of ['.env.local', 'alias.yaml'])
    await assert.rejects(readOverlay(tree, file), { code: 'INVALID_OVERLAY' });
  const path = (p: string) => projectPath(tree, p, 'path', { file: 'sandbox.yaml' }, { future: true });
  await assert.rejects(path('../future'), { code: 'PATH_OUTSIDE_TREE' });
  await mkdir(join(tree, 'out'));
  assert.equal(await path('out'), 'out');
  assert.equal(await path('out/tmp/future'), 'out/tmp/future');
  assert.equal(await path('.'), '.');
});

void test('file key decisions track their declaration without opening source files', async (t) => {
  const { tree, plan } = await setup(t, { env_file: ['missing', 'discard'] });
  const draft = await compilePlan({ tree, draft: true });
  assert.deepEqual(
    draft.issues.map((i) => i.code),
    ['UNCOVERED_ENV_FILE', 'UNCOVERED_ENV_FILE'],
  );
  await assert.rejects(compilePlan({ tree }), { code: 'UNCOVERED' });
  await assert.rejects(plan({ services: { api: { envFiles: { old: { replace: true } } } } }), {
    code: 'STALE_SELECTOR',
  });
  const result = await plan({
    services: { api: { envFiles: { missing: { keys: ['RATE'] }, discard: { replace: true } } } },
    environment: [{ services: 'api', bind: { RATE: 2 } }],
  });
  const row = result.inventory.workloads.find((w) => w.id === 'api');
  assert.deepEqual(
    row?.environmentFiles.map((f) => f.coverage),
    ['keys', 'replaced'],
  );
  assert.equal(row?.environment[0]?.origin.kind, 'env_file');
  await assert.rejects(initOverlay({ tree }, true), { code: 'CONFIG_EXISTS' });
});

void test('environment overrides require consistent selector scope and matching defaults', async (t) => {
  const { plan } = await setup(t, { environment: { RATE: '${RATE:-3}', TAG: 'text', MISSING: null } });
  const services = 'api';
  const group = (workloads: string[]) => ({ group: 'all', workloads });
  await assert.rejects(plan({ services: { api: { addEnv: { RATE: 2 } } } }), { code: 'ENV_COLLISION' });
  await assert.rejects(plan({ environment: [{ services, drop: ['old'] }] }), { code: 'STALE_SELECTOR' });
  await assert.rejects(
    plan({
      environment: [
        { services, drop: ['TAG'] },
        { services, keep: ['TAG'] },
      ],
    }),
    { code: 'RULE_CONFLICT' },
  );
  for (const ids of [['db'], ['api', 'db']]) {
    await assert.rejects(
      plan({
        environment: [
          { services: group(['api']), drop: ['TAG'] },
          { services: group(ids), drop: ['RATE'] },
        ],
      }),
      { code: 'RULE_CONFLICT' },
    );
  }
  for (const keep of [['MISSING'], { RATE: { default: 4 } }, { TAG: { default: 'text' } }])
    await assert.rejects(plan({ environment: [{ services, keep }] }), { code: 'INVALID_KEEP' });
  const result = await plan({
    environment: [{ services, keep: { RATE: { default: 3 } }, drop: ['TAG', 'MISSING'] }],
  });
  assert.equal(
    result.workloads.find((w) => w.id === 'api')?.environment.find((row) => row.key === 'RATE')?.action,
    'keep',
  );
});

void test('implicit settings and dependency DNS allow only non-sensitive values', async (t) => {
  const { tree, plan } = await setup(t, {
    depends_on: ['db'],
    environment: { HOST: 'db', DEBUG: false, N: '42', AUTH_KEY: '1', LABEL: 'not-a-setting', RATE: '$RATE' },
  });
  const draft = await compilePlan({ tree, draft: true });
  assert.equal(draft.issues.length, 3);
  const result = await plan({ environment: [{ services: 'api', drop: ['AUTH_KEY', 'LABEL', 'RATE'] }] });
  assert.deepEqual(
    result.workloads
      .find((w) => w.id === 'api')
      ?.environment.filter((e) => e.action === 'keep')
      .map((e) => e.key)
      .sort(),
    ['DEBUG', 'HOST', 'N'],
  );
  const gen = { id: 'shared', bytes: 16, encoding: 'hex' as const };
  for (const other of [
    { ...gen, bytes: 32 },
    { ...gen, encoding: 'base64' as const },
  ]) {
    await assert.rejects(
      plan({ environment: [{ services: 'api', generate: { AUTH_KEY: gen, LABEL: other }, drop: ['RATE'] }] }),
      { code: 'GENERATION_CONFLICT' },
    );
  }
});

void test('positive profiles distinguish conditional, inactive, planned and skipped jobs', async (t) => {
  const tree = await root(t);
  const job = { stage: 'beforeReady', argv: ['tool'] };
  const data = {
    apiVersion: 'sandbox/v1alpha2',
    source: { kind: 'overlay' },
    services: { api: { run: 'native', argv: ['app'] } },
    inputs: { flag: { type: 'boolean' } },
    jobs: { always: job, optional: { ...job, enabledBy: 'flag' }, other: job },
    profiles: { dev: { services: ['api'], jobs: ['always', 'optional'] } },
  };
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(data));
  for (const input of [undefined, 'flag=false', 'flag=true']) {
    const plan = await compilePlan({ tree, profile: 'dev', ...(input && { input: [input] }) });
    assert.deepEqual(Object.fromEntries(plan.jobs.map((j) => [j.id, j.status])), {
      always: 'planned',
      optional: input === undefined ? 'conditional' : input === 'flag=false' ? 'skipped' : 'planned',
      other: 'inactive',
    });
  }
});
