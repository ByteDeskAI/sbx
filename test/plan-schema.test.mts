import type { TestContext } from 'node:test';
import type { Plan } from '../src/plan/contracts.ts';
import type { PlanRequest } from '../src/plan/compiler.ts';
import type { Data } from '../src/compose/yaml.ts';
import { json as decode, objectField } from './json.mts';

interface Scenario {
  name: string;
  fixture?: string;
  compose?: string;
  files?: Record<string, string>;
  overlay?: object;
  config?: object;
  profile?: string;
}
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import schema from '../schema/plan-v1.json' with { type: 'json' };
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { walkPlan } from '../src/plan/walk.ts';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const apiVersion = 'sandbox/v1alpha1';
const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
const validators = {
  any: ajv.compile(schema),
  compiled: ajv.compile({ $ref: `${schema.$id}#/definitions/compiled` }),
  report: ajv.compile({ $ref: `${schema.$id}#/definitions/report` }),
};
const json = (value: object) => decode(JSON.stringify(value));
const markers = (value: Scenario) => new Set(JSON.stringify(value).match(/synthetic-[a-z-]+-marker/g));

function accepts(name: keyof typeof validators, value: object, label: string) {
  const validate = validators[name];
  assert.ok(validate(json(value)), `${label} as ${name}: ${ajv.errorsText(validate.errors)}`);
}

function rejects(name: keyof typeof validators, value: object, keyword = 'additionalProperties') {
  const validate = validators[name];
  assert.equal(validate(json(value)), false);
  assert.ok(validate.errors?.some((error) => error.keyword === keyword), ajv.errorsText(validate.errors));
}

const ref = (name: string) => '$' + '{' + name + '}';
const node = process.execPath;
const web = (extra: object) => ({
  run: 'native', workload: {}, argv: [node, 'serve.cjs', ref('services.lamp.hostPort')], endpoint: { port: 'auto' },
  probe: { kind: 'http', url: ref('services.lamp.origin') + '/ready', timeoutMs: 2_500 }, ...extra,
});
const observatoryRules = {
  environment: [
    { services: 'collector', keep: { TARGET: { default: 'archive' } }, bind: { CHANNEL: 'synthetic-channel-marker' },
      drop: ['OPTIONAL_LABEL'] },
    { services: 'replay', bind: { EXPR: 'synthetic-expr-marker', MISSING: ref('services.archive.host') }, drop: ['EMPTY'],
      generate: { MATCH: { id: 'match', bytes: 12, encoding: 'base64url' } } },
    { services: { group: 'tail', workloads: ['replay', 'collector'] },
      match: { type: 'string', origin: 'declared', action: 'keep' } },
    { services: { group: 'rates', workloads: ['collector'] }, match: { type: 'number', origin: 'inherited', action: 'drop' } },
  ],
  services: { replay: { image: 'example.invalid/telemetry/replay:2' } },
};

// Each scenario names a tree to compile. Inline ones are written under the given base directory.
const scenarios: Scenario[] = [
  { name: 'kiln', fixture: 'kiln' },
  { name: 'sundial', fixture: 'sundial' },
  { name: 'observatory', fixture: 'observatory', config: observatoryRules },
  { name: 'observatory-replay', fixture: 'observatory', config: observatoryRules, profile: 'replay' },
  {
    name: 'gateway',
    files: { 'tls/cert.pem': '', 'tls/key.pem': '', 'tls/ca.pem': '', 'catalog.txt': '', 'desk/.keep': '' },
    overlay: {
      source: { kind: 'overlay' },
      inputs: {
        catalog: { type: 'file', default: 'catalog.txt' },
        door: { type: 'port', default: 8443, values: [8443, 9443] },
        label: { type: 'string', default: 'synthetic-input-marker', sensitive: true },
        open: { type: 'port', values: [7443, 7444] },
      },
      identities: { lark: {}, wren: {} },
      instance: {
        ttlSeconds: 600, expireWhenTreeVanishes: true,
        listeners: {
          ui: { hostLabel: 'violet', port: ref('inputs.door'), tls: { provider: {
            argv: [node, 'provider.cjs', 'synthetic-provider-marker'], output: { cert: 'file', key: 'file', ca: 'file' },
          } } },
          files: { bind: '::1', port: 9444, tls: { cert: 'tls/cert.pem', key: 'tls/key.pem', ca: 'tls/ca.pem' } },
          plain: {},
        },
      },
      services: {
        lamp: web({
          cwd: 'desk', watch: ['drafts', 'catalog.txt'],
          needs: [{ target: 'issuer', condition: 'started', required: false }],
          addEnv: {
            DIAL_PASS: ref('services.login.outputs.pass'), LABEL: 'synthetic-env-marker', RATE: 4, FLAG: true,
            GREETING: 'hello ' + ref('identities.lark.username') + ' at ' + ref('listeners.ui.origin'),
            SECRET: ref('identities.lark.password'), CATALOG: ref('inputs.catalog'),
          },
          outputs: {
            label: { type: 'string', from: ref('env.LABEL') }, origin: { type: 'url', from: ref('services.lamp.origin') },
          },
        }),
        fixed: { run: 'native', workload: {
          argv: [node, 'fixed.cjs'], endpoint: { port: ref('inputs.open'), scheme: 'https' },
          probe: { kind: 'argv', argv: [node, 'probe.cjs', 'synthetic-probe-marker', ref('inputs.label')], timeoutMs: 900 },
        } },
        tcp: { run: 'native', workload: {
          argv: [node, 'tcp.cjs'], endpoint: { port: 7070, bind: '::1' }, probe: { kind: 'tcp' },
        } },
        login: { run: 'fake', replacement: 'issuer', workload: {} },
        issuer: {
          run: 'native', workload: { env: { MODE: 'synthetic-mode-marker', UNSET: null } }, argv: [node, 'issuer.cjs'],
          outputs: { pass: { type: 'string', from: ref('fixture.pass'), sensitive: true } },
        },
        retired: { run: 'exclude', reason: 'Retired', workload: { image: 'example.invalid/old:1' } },
      },
      environment: [
        { services: 'issuer', keep: ['MODE'], generate: { UNSET: { id: 'unset', bytes: 8, encoding: 'hex' } } },
      ],
      routes: {
        app: {
          listener: 'ui', match: { kind: 'prefix', path: '/ws/' }, target: 'lamp', websocket: true, stripPrefix: true,
        },
        exact: { listener: 'plain', match: { kind: 'exact', path: '/one' }, target: 'tcp' },
        gone: { listener: 'plain', match: { kind: 'prefix', path: '/gone' }, reject: 410 },
      },
      checks: {
        anonymous: {
          url: ref('listeners.ui.origin') + '/auth', status: 401, bodyIncludes: 'synthetic-body-marker', method: 'GET',
          timeoutMs: 500,
        },
        direct: { url: ref('services.lamp.origin') },
        post: { url: ref('services.lamp.origin') + '/write', method: 'POST', mutating: true, authenticated: true },
        signedIn: {
          argv: [node, 'signed.cjs', 'synthetic-check-marker', ref('identities.wren.email')], authenticated: true,
          environment: {
            DIAL_PASS: ref('services.login.outputs.pass'), DIAL_ORIGIN: ref('listeners.ui.origin'),
            TOKEN: 'synthetic-check-env-marker', PASSWORD: ref('identities.wren.password'),
          },
        },
      },
    },
  },
  {
    name: 'jobs',
    files: { 'input/.keep': '', 'build.cjs': '' },
    overlay: {
      source: { kind: 'overlay' },
      inputs: {
        optional: { type: 'boolean', default: false }, maybe: { type: 'boolean' }, yes: { type: 'boolean', default: true },
      },
      jobs: {
        build: {
          argv: [node, 'build.cjs', 'synthetic-job-marker'], stage: 'build', inputs: ['input'], exclude: ['input/tmp'],
          outputs: ['output'], consumers: ['lamp'], timeoutMs: 5_000,
          environment: { MODE: 'synthetic-job-env-marker', WHO: ref('inputs.yes') },
        },
        after: { argv: [node, 'job.cjs', 'after'], stage: 'afterReady', needs: ['first'], cwd: 'input' },
        warning: { argv: [node, 'job.cjs', 'warning'], stage: 'beforeReady', onFailure: 'warn', enabledBy: 'maybe' },
        first: {
          argv: [node, 'job.cjs', 'first'], stage: 'beforeReady', needs: [{ target: 'skipped', required: false }],
          enabledBy: 'yes',
        },
        skipped: { argv: [node, 'job.cjs', 'skipped'], stage: 'beforeReady', enabledBy: 'optional' },
      },
      services: { lamp: web({ needs: ['first'] }) },
    },
  },
  {
    name: 'seed',
    compose: `services:
  kiln:
    image: postgres:16-alpine
    environment: {POSTGRES_DB: shale, PGDATA: /var/lib/postgresql/data/pgdata}
    volumes: [kiln-data:/var/lib/postgresql/data]
    healthcheck: {test: pg_isready, interval: 2s}
  cache:
    image: redis:alpine
    entrypoint: [redis-server]
    command: --save ''
    env_file: [unread.txt, discard.txt]
    depends_on: [kiln]
  app:
    build: {context: app}
    ports: ['8080', '127.0.0.1:9000:9001/udp']
    environment: {CACHE_HOST: cache, TOKEN: synthetic-source-marker, LEVEL: 3}
    depends_on: {kiln: {condition: service_healthy}, cache: {condition: service_started}}
  replay:
    image: example.invalid/replay:1
    profiles: [replay]
  idle: {image: 'example.invalid/idle:1'}
volumes:
  kiln-data:
`,
    files: { 'app/Dockerfile': '', 'side/Dockerfile.dev': '' },
    overlay: {
      services: {
        cache: { envFiles: { 'unread.txt': { keys: ['API_TOKEN'] }, 'discard.txt': { replace: true } } },
        app: { addEnv: {
          DATABASE_URL: 'postgres://wren@' + ref('services.kiln.host') + '/shale', EXTRA: 'synthetic-add-marker',
        } },
        side: { run: 'container', workload: {
          build: { context: 'side', dockerfile: 'side/Dockerfile.dev' }, argv: ['serve', 'synthetic-argv-marker'],
          endpoint: { port: 8000, scheme: 'http' }, storage: [{ source: 'scratch', target: '/scratch', readOnly: true }],
          needs: ['kiln'], profiles: ['replay'], probe: { kind: 'http', url: ref('services.side.origin') + '/ok' },
        } },
        replay: { run: 'fake', replacement: 'side' },
      },
      environment: [
        { services: 'cache', bind: { API_TOKEN: 'synthetic-binding-marker' } },
        { services: 'app', drop: ['TOKEN'] },
        { services: 'kiln', keep: ['POSTGRES_DB', 'PGDATA'] },
      ],
      profiles: { full: { sourceProfiles: ['replay'], include: ['side'], omit: ['idle'] } },
      jobs: {
        populate: { stage: 'beforeReady', timeoutMs: 90_000, seed: {
          database: 'kiln', user: 'wren', name: 'shale', schemas: ['public', 'audit'], seed: 7, rows: 3,
          tables: {
            'public.users': { app: true }, 'public.orders': { rows: 5 }, 'audit.log': { skip: 'synthetic-skip-marker' },
          },
        } },
        minimal: { stage: 'afterReady', seed: { database: 'kiln', user: 'wren', name: 'shale' }, needs: ['kiln'] },
      },
    },
  },
];
scenarios.push({ ...scenarios.at(-1), name: 'seed-full', profile: 'full' });

// Returns compilePlan options for a scenario after writing any inline tree below `base`.
async function prepare(scenario: Scenario, base: string) {
  const { name, fixture, compose, overlay, config, files = {}, profile } = scenario;
  const tree = fixture ? join(fixtures, fixture) : join(base, name);
  const write = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  if (!fixture) {
    await mkdir(tree, { recursive: true });
    if (compose) await write(join(tree, 'compose.yaml'), compose);
    if (overlay) await write(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion, ...overlay }));
    for (const [path, text] of Object.entries(files)) await write(join(tree, path), text);
  }
  const options: PlanRequest = { tree, profile };
  if (config) {
    options.config = join(base, `${name}.json`);
    await write(options.config, JSON.stringify({ apiVersion, ...config }));
  }
  return options;
}

async function compileAll(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-plan-schema-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const plans: [Scenario, Plan][] = [];
  for (const scenario of scenarios) plans.push([scenario, await compilePlan(await prepare(scenario, base))]);
  return plans;
}

// The literal text at every position the walk reports.
function literals(plan: Plan) {
  const found: string[] = [];
  walkPlan(plan, {
    value(value) {
      if (value.kind === 'literal') found.push(String(value.value));
      if (value.kind === 'template') found.push(...value.parts.filter((part) => typeof part === 'string'));
    },
    raw: (data) => void found.push(String(data)),
  });
  return found;
}

void test('the published schema accepts every compiled plan and both reports', async (t) => {
  const seen = { kinds: new Set(), runs: new Set(), tls: new Set(), statuses: new Set() };
  for (const [{ name }, plan] of await compileAll(t)) {
    accepts('any', plan, name);
    accepts('compiled', plan, name);
    rejects('report', plan, 'not');
    for (const explain of [false, true]) {
      const report = planReport(plan, explain);
      accepts('any', report, `${name} report`);
      accepts('report', report, `${name} report`);
      rejects('compiled', report, 'required');
      assert.equal(Object.hasOwn(report, 'inventory'), explain);
    }
    walkPlan(plan, {
      value: ({ kind }) => void seen.kinds.add(kind),
      workload: ({ run }) => seen.runs.add(run),
      listener: ({ tls }) => seen.tls.add(tls === 'off' ? 'off' : Object.keys(tls).sort().join()),
      job: ({ status, seed }) => seen.statuses.add(seed ? 'seed' : status),
    });
  }
  // The scenarios must keep reaching each form, or the schema test proves less than it claims.
  assert.deepEqual([...seen.kinds].sort(), ['generated', 'literal', 'reference', 'template']);
  assert.deepEqual([...seen.runs].sort(), ['container', 'exclude', 'fake', 'native', 'seed']);
  assert.deepEqual([...seen.tls].sort(), ['ca,cert,key', 'off', 'provider']);
  assert.deepEqual([...seen.statuses].sort(), ['conditional', 'planned', 'seed', 'skipped']);
});

void test('the schema rejects unknown fields and malformed values', async (t) => {
  const plans = new Map((await compileAll(t)).map(([{ name }, plan]) => [name, plan]));
  const [kiln, gateway] = [plans.get('kiln'), plans.get('gateway')];
  assert.ok(kiln && gateway);
  const change = (plan: object, path: (string | number)[], key: string, value?: Data) => {
    const copy = json(plan);
    const target = objectField(copy, ...path);
    if (value === undefined) delete target[key];
    else target[key] = value;
    return objectField(copy);
  };
  rejects('any', change(kiln, [], 'arbitrary', true));
  rejects('any', change(kiln, ['workloads', 0], 'arbitrary', true));
  rejects('any', change(kiln, ['workloads', 0, 'environment', 0], 'arbitrary', true));
  rejects('any', change(kiln, ['workloads', 0, 'environment', 0, 'value'], 'arbitrary', true), 'oneOf');
  rejects('any', change(kiln, ['workloads', 0, 'environment', 0, 'value'], 'kind', 'secret'), 'oneOf');
  rejects('any', change(kiln, ['capabilities'], 'arbitrary', []));
  rejects('any', change(gateway, ['instance', 'listeners', 0], 'arbitrary', true));
  rejects('any', change(gateway, ['checks', 0], 'arbitrary', true));
  rejects('any', change(kiln, [], 'workloads'), 'required');
  rejects('any', change(kiln, [], 'version', 2), 'const');
  const report = planReport(kiln, true);
  rejects('any', change(report, [], 'arbitrary', true));
  rejects('any', change(report, ['workloads', 0], 'arbitrary', true));
});

void test('a plain walk changes nothing and visits each part once in plan order', async (t) => {
  for (const [{ name }, plan] of await compileAll(t)) {
    const order: string[] = [];
    const note = (kind: string) => (item: string | { id: string }) => void order.push(`${kind}:${typeof item === "string" ? item : item.id}`);
    const copy = walkPlan(plan, {
      workload: note('workload'), input: (_input, id) => void order.push(`input:${id}`), listener: note('listener'),
      route: note('route'), check: note('check'), job: note('job'), identity: note('identity'),
    });
    assert.equal(JSON.stringify(copy), JSON.stringify(plan), name);
    assert.notEqual(copy, plan);
    assert.deepEqual(order, [
      ...plan.workloads.map(({ id }) => `workload:${id}`), ...Object.keys(plan.inputs).map((id) => `input:${id}`),
      ...plan.instance.listeners.map(({ id }) => `listener:${id}`), ...plan.routes.map(({ id }) => `route:${id}`),
      ...plan.checks.map(({ id }) => `check:${id}`), ...plan.jobs.map(({ id }) => `job:${id}`),
      ...(plan.identities ?? []).map((id) => `identity:${id}`),
    ], name);
  }
});

void test('the report redacts every position the walk knows, and the walk knows every secret in the overlays', async (t) => {
  let planted = 0;
  for (const [scenario, plan] of await compileAll(t)) {
    const { name } = scenario;
    const known = literals(plan);
    const report = JSON.stringify(planReport(plan, true));
    for (const marker of markers(scenario)) {
      planted += 1;
      assert.ok(known.some((text) => text.includes(marker)), `${name}: the walk misses ${marker}`);
      assert.ok(!report.includes(marker), `${name}: the report shows ${marker}`);
    }
    assert.ok(!JSON.stringify(planReport(plan, false)).includes('synthetic-'), name);

    // Plant a marker at every literal position the walk reports. None may survive redaction.
    let count = 0;
    const plant = () => `planted-${count++}-marker`;
    const loaded = walkPlan(plan, {
      value(value) {
        if (value.kind === 'literal') return { ...value, value: plant() };
        if (value.kind === 'template') {
          return { ...value, parts: value.parts.map((part) => typeof part === 'string' ? plant() : part) };
        }
        return undefined;
      },
      raw: plant,
    });
    assert.ok(count > 0, name);
    assert.equal(new Set(JSON.stringify(loaded).match(/planted-\d+-marker/g)).size, count, name);
    assert.ok(!JSON.stringify(planReport(loaded, true)).includes('planted-'), name);
  }
  assert.ok(planted >= 20, `only ${planted} markers were planted`);
});
