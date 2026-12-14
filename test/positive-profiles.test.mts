import type { TestContext } from 'node:test';
import { field, json, listField, present, textField } from './json.mts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { stringify } from 'yaml';
import planSchema from '../schema/plan-v1.json' with { type: 'json' };
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const ref = (path: string) => `\${${path}}`;

const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
ajv.addSchema(planSchema);
const validateCompiled = ajv.compile({ $ref: `${planSchema.$id}#/definitions/compiled` });
const validateReport = ajv.compile({ $ref: `${planSchema.$id}#/definitions/report` });

async function makeTree(t: TestContext, files: Record<string, string | object> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-positive-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  await mkdir(tree, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const full = join(tree, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, typeof content === 'string' ? content : stringify(content));
  }
  return { base, tree };
}

function invoke(tree: string, command: string, args: string[] = []) {
  const result = spawnSync(process.execPath, [bin, command, '--tree', tree, ...args], {
    cwd: tree, encoding: 'utf8', env: { PATH: process.env['PATH'] }, timeout: 15_000,
  });
  assert.ifError(result.error);
  return result;
}

function agentSandboxOverlay(extra = {}) {
  return {
    apiVersion: 'sandbox/v1alpha2',
    source: { kind: 'overlay' },
    defaultProfile: 'two-agents',
    inputs: {
      mode: { type: 'string', default: 'interactive', values: ['interactive', 'headless'] },
      workers: { type: 'number', default: 2, values: [1, 2, 4] },
    },
    instance: {
      ttlSeconds: 3600,
      expireWhenTreeVanishes: true,
      listeners: { front: {} },
    },
    templates: {
      'harness-agent': {
        run: 'container',
        image: 'example.invalid/agent-bus-sandbox:1',
        argv: ['ttyd', '-p', '7681', '-b', `/${ref('self.id')}`, 'tmux'],
        endpoint: { port: 7681, protocol: 'tcp', scheme: 'http' },
        needs: [{ target: 'remote-nats', condition: 'healthy' }],
        storage: [
          { source: 'remote-nats-data', target: '/remote-nats-state', readOnly: true },
          { source: `${ref('self.id')}-auth`, target: '/sandbox-auth' },
        ],
        addEnv: {
          SANDBOX_NAME: ref('self.id'),
          SANDBOX_MODE: ref('inputs.mode'),
          SANDBOX_WORKERS: ref('inputs.workers'),
          NATS_URL: `tls://${ref('services.remote-nats.host')}:${ref('services.remote-nats.port')}`,
        },
        probe: {
          kind: 'http',
          url: `${ref(`services.${ref('self.id')}.origin`)}/${ref('self.id')}/`,
          timeoutMs: 10_000,
        },
        route: {
          listener: 'front',
          match: { kind: 'prefix', path: `/${ref('self.id')}` },
          websocket: true,
        },
        check: {
          url: `${ref('listeners.front.origin')}/${ref('self.id')}/`,
          status: 200,
          timeoutMs: 3_000,
        },
        engineOptions: {
          docker: { memory: '1g', cpus: 1 },
        },
      },
    },
    services: {
      'remote-nats': {
        run: 'container',
        image: 'example.invalid/agent-bus:2.0.0',
        argv: ['service', 'run', '--foreground', '--port', '4222', '--root', '/data'],
        endpoint: { port: 4222, protocol: 'tcp' },
        storage: [{ source: 'remote-nats-data', target: '/data' }],
        addEnv: { AGENT_BUS_TLS_HOSTS: 'remote-nats' },
        probe: {
          kind: 'argv',
          argv: ['/usr/local/bin/agent-bus', 'service', 'status', '--healthy'],
          timeoutMs: 10_000,
        },
      },
      'unreferenced-tool': {
        run: 'container',
        image: 'example.invalid/extra-tool:1',
        argv: ['tool', 'serve'],
      },
    },
    profiles: {
      'two-agents': {
        services: {
          alpha: {
            use: 'harness-agent',
            addEnv: { STADIUM_ROLE: 'architect', AGENT_BUS_HOST: 'claude' },
          },
          beta: {
            use: 'harness-agent',
            needs: [{ target: 'alpha', condition: 'started' }],
            addEnv: { STADIUM_ROLE: 'backend', AGENT_BUS_HOST: 'codex' },
          },
        },
      },
      'three-agents': {
        inputs: { mode: 'headless', workers: 4 },
        services: {
          alpha: {
            use: 'harness-agent',
            addEnv: { STADIUM_ROLE: 'architect', AGENT_BUS_HOST: 'claude' },
          },
          beta: {
            use: 'harness-agent',
            needs: [{ target: 'alpha', condition: 'started' }],
            addEnv: { STADIUM_ROLE: 'backend', AGENT_BUS_HOST: 'codex' },
          },
          gamma: {
            use: 'harness-agent',
            needs: [{ target: 'alpha', condition: 'started' }],
            addEnv: { STADIUM_ROLE: 'coordinator', AGENT_BUS_HOST: 'antigravity' },
          },
        },
      },
    },
    ...extra,
  };
}

void test('templates, positive profiles, defaultProfile, and workload-scoped routes/checks compile cleanly to plan-v1', async (t) => {
  const { tree } = await makeTree(t, { 'sandbox.yaml': agentSandboxOverlay() });

  // Default profile is two-agents: alpha, beta + transitive dependency remote-nats; gamma & unreferenced-tool stay inactive.
  const two = await compilePlan({ tree });
  assert.ok(validateCompiled(json(JSON.stringify(two))), ajv.errorsText(validateCompiled.errors));
  const twoReport = planReport(two, true);
  assert.ok(validateReport(json(JSON.stringify(twoReport))), ajv.errorsText(validateReport.errors));

  assert.equal(two.profile.name, 'two-agents');
  assert.equal(two.profile.defaultProfile, 'two-agents');
  assert.deepEqual(two.profile.services, ['alpha', 'beta']);

  const activeTwo = two.workloads.filter(({ active }) => active).map(({ id }) => id).sort();
  assert.deepEqual(activeTwo, ['alpha', 'beta', 'remote-nats']);
  assert.equal(present(two.workloads.find(({ id }) => id === 'unreferenced-tool')).active, false);
  assert.equal(present(two.workloads.find(({ id }) => id === 'gamma')).active, false);

  // Provenance explains direct profile membership vs transitive dependency closure.
  assert.deepEqual(present(two.workloads.find(({ id }) => id === 'alpha')).selection, {
    kind: 'profile',
    profile: 'two-agents',
  });
  assert.deepEqual(present(two.workloads.find(({ id }) => id === 'remote-nats')).selection, {
    kind: 'dependency',
    profile: 'two-agents',
    requiredBy: ['alpha', 'beta'],
  });

  // Template `${self.id}` expanded into argv, storage, addEnv, probe, route and check.
  const alpha = present(two.workloads.find(({ id }) => id === 'alpha'));
  assert.equal(present(alpha.storage.find(({ target }) => target === '/sandbox-auth')).source, 'alpha-auth');
  const beta = present(two.workloads.find(({ id }) => id === 'beta'));
  assert.deepEqual(beta.dependencies.map(({ target }) => target), ['remote-nats', 'alpha']);

  // Only active workloads' routes and checks are active in two-agents (no crash on gamma's route/check!).
  assert.deepEqual(two.routes.map(({ id, target }) => [id, target]), [
    ['alpha', 'alpha'],
    ['beta', 'beta'],
  ]);
  assert.deepEqual(two.checks.map(({ id }) => id), ['alpha', 'beta']);

  // Switching to three-agents activates gamma, its route, its check, and profile-specific inputs.
  const three = await compilePlan({ tree, profile: 'three-agents' });
  assert.ok(validateCompiled(json(JSON.stringify(three))), ajv.errorsText(validateCompiled.errors));
  assert.deepEqual(three.workloads.filter(({ active }) => active).map(({ id }) => id).sort(), [
    'alpha', 'beta', 'gamma', 'remote-nats',
  ]);
  assert.deepEqual(three.routes.map(({ id }) => id), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(three.checks.map(({ id }) => id), ['alpha', 'beta', 'gamma']);
  assert.equal(present(three.inputs['mode']).value, 'headless');
  assert.equal(present(three.inputs['workers']).value, 4);
});

void test('positive profile with service ID list, CLI --input overrides, and unselected profile validation', async (t) => {
  const { tree } = await makeTree(t, {
    'sandbox.yaml': {
      apiVersion: 'sandbox/v1alpha2',
      source: { kind: 'overlay' },
      inputs: {
        tier: { type: 'string', default: 'fast', values: ['fast', 'thorough'] },
      },
      templates: {
        worker: {
          run: 'container',
          image: 'example.invalid/worker:1',
          argv: ['worker', ref('self.id'), ref('inputs.tier')],
          needs: ['broker'],
        },
      },
      services: {
        broker: {
          run: 'container',
          image: 'example.invalid/broker:1',
          endpoint: { port: 4222, protocol: 'tcp' },
        },
        w1: { use: 'worker' },
        w2: { use: 'worker' },
        w3: { use: 'worker' },
      },
      profiles: {
        pair: { services: ['w1', 'w2'] },
        trio: { services: ['w1', 'w2', 'w3'] },
      },
    },
  });

  const cli = invoke(tree, 'plan', ['--profile', 'pair', '--input', 'tier=thorough']);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = json(cli.stdout);
  assert.equal(field(parsed, 'profile', 'inputs', 'tier'), '[redacted]');
  assert.ok(!cli.stdout.includes('thorough'));
  assert.deepEqual(listField(parsed, 'workloads').filter(row => field(row, 'active')).map(row => textField(row, 'id')).sort(), ['broker', 'w1', 'w2']);

  const badInput = invoke(tree, 'plan', ['--profile', 'pair', '--input', 'tier=unknown']);
  assert.equal(badInput.status, 2);
  assert.equal(textField(json(badInput.stderr), 'error', 'code'), 'INVALID_INPUT');

  // Mixing positive `services` with `omit` fails schema validation.
  const { tree: mixedTree } = await makeTree(t, {
    'sandbox.yaml': {
      apiVersion: 'sandbox/v1alpha2',
      source: { kind: 'overlay' },
      services: { a: { run: 'container', image: 'example.invalid/a:1' } },
      profiles: { bad: { services: ['a'], omit: ['a'] } },
    },
  });
  const mixed = invoke(mixedTree, 'plan');
  assert.equal(mixed.status, 2);
  assert.equal(textField(json(mixed.stderr), 'error', 'code'), 'INVALID_OVERLAY');

  // A broken service reference in an unselected profile still fails validation up front.
  const { tree: brokenUnselected } = await makeTree(t, {
    'sandbox.yaml': {
      apiVersion: 'sandbox/v1alpha2',
      source: { kind: 'overlay' },
      defaultProfile: 'good',
      services: { a: { run: 'container', image: 'example.invalid/a:1' } },
      profiles: {
        good: { services: ['a'] },
        broken: { services: ['does-not-exist'] },
      },
    },
  });
  const broken = invoke(brokenUnselected, 'plan');
  assert.equal(broken.status, 2);
  assert.equal(textField(json(broken.stderr), 'error', 'code'), 'INVALID_PROFILE');

  // A top-level route targeting a nonexistent service still fails with INVALID_REFERENCE.
  const { tree: brokenRoute } = await makeTree(t, {
    'sandbox.yaml': agentSandboxOverlay({
      routes: {
        dangling: { listener: 'front', match: { kind: 'prefix', path: '/nope' }, target: 'missing-service' },
      },
    }),
  });
  assert.equal(textField(json(invoke(brokenRoute, 'plan').stderr), 'error', 'code'), 'INVALID_REFERENCE');
});

void test('template inheritance detects cycles and unknown templates', async (t) => {
  const { tree: cycleTree } = await makeTree(t, {
    'sandbox.yaml': {
      apiVersion: 'sandbox/v1alpha2',
      source: { kind: 'overlay' },
      templates: {
        t1: { use: 't2', run: 'container', image: 'example.invalid/a:1' },
        t2: { use: 't1' },
      },
      services: { s1: { use: 't1' } },
    },
  });
  assert.equal(textField(json(invoke(cycleTree, 'plan').stderr), 'error', 'code'), 'DEPENDENCY_CYCLE');

  const { tree: missingTree } = await makeTree(t, {
    'sandbox.yaml': {
      apiVersion: 'sandbox/v1alpha2',
      source: { kind: 'overlay' },
      services: { s1: { use: 'no-such-template' } },
    },
  });
  assert.equal(textField(json(invoke(missingTree, 'plan').stderr), 'error', 'code'), 'INVALID_REFERENCE');
});

void test('one trust enrollment without --profile covers switching across all declared positive profiles', async (t) => {
  const { base, tree } = await makeTree(t, { 'sandbox.yaml': agentSandboxOverlay() });
  const grantStore = join(base, 'grants');
  await mkdir(grantStore, { mode: 0o700 });
  const authority = { launcher: bin, grantStore };

  const review = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, review.reviewId);

  // Both two-agents (default) and three-agents pass trust check under the single grant, including approved input overrides.
  const checkTwo = await checkTrust({ tree, profile: 'two-agents' }, authority);
  assert.equal(checkTwo.approved, true);
  const checkThree = await checkTrust({ tree, profile: 'three-agents', input: ['mode=interactive'] }, authority);
  assert.equal(checkThree.approved, true);

  // Modifying an image in three-agents denies trust check before any effect runs.
  const modified = agentSandboxOverlay();
  Object.assign(modified.profiles['three-agents'].services.gamma, { image: 'example.invalid/unapproved:9' });
  await writeFile(join(tree, 'sandbox.yaml'), stringify(modified));
  await assert.rejects(checkTrust({ tree, profile: 'three-agents' }, authority), { code: 'TRUST_IMAGE' });
});
