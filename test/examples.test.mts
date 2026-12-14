import type { TestContext } from 'node:test';
import type { Machine } from '../src/detect/machine.ts';
import type { Data } from '../src/compose/yaml.ts';
import { field, listField, objectField, textField, json, present } from './json.mts';
type ExampleMachine = Awaited<ReturnType<typeof machine>>;
type Row = ReturnType<typeof objectField>;
interface Reply {code:number; out:Data; error:Data; stderr:string}
function items(value: Data,...keys: (string|number)[]): Row[] {
  return listField(value,...keys).map(row => objectField(row));
}
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import planSchema from '../schema/plan-v1.json' with { type: 'json' };
import { proposeOverlay } from '../src/detect/propose.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(project, 'bin', 'sbx.ts');
const examples = join(project, 'examples');
const names = (await readdir(examples, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  .map(({ name }) => name).sort();
const validPlan = new Ajv({ allErrors: true, strict: true, strictRequired: false, strictTypes: false }).compile(planSchema);
// Real evaluators are optional, as in frontends.test.js. Each is an absolute path, and its cases skip when it is unset.
const real = { cue: process.env['SBX_TEST_CUE'], jsonnet: process.env['SBX_TEST_JSONNET'], pkl: process.env['SBX_TEST_PKL'] };

/**
 * One isolated machine: a copy of the examples, an empty home and settings directory, and private stores.
 * Every command runs as a child process that sees only these, so nothing is written to the repo or the real home.
 */
async function machine(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-examples-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const at = (name: string) => join(base, name);
  for (const name of ['home', 'xdg']) await mkdir(at(name));
  for (const name of ['grants', 'runs', 'plugins']) await mkdir(at(name), { mode: 0o700 });
  await cp(examples, at('examples'), { recursive: true });
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: at('home'), XDG_CONFIG_HOME: at('xdg') };
  const stores = { plugin: ['--plugin-store', at('plugins')], grant: ['--grant-store', at('grants')], run: ['--run-store', at('runs')] };
  const sbx = (...argv: string[]) => new Promise<Reply>((resolve) => {
    execFile(process.execPath, [launcher, ...argv], { env, cwd: base, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const parse = (text: string): Data => { try { return json(text); } catch { return null; } };
      const diagnostic = parse(stderr);
      const failure = diagnostic && typeof diagnostic === 'object' && !Array.isArray(diagnostic) ? diagnostic['error'] : undefined;
      resolve({code: error ? Number(error.code) : 0, out:parse(stdout),error:failure ?? null,stderr});
    });
  });
  // `validate` and `plan` must both succeed, and the printed plan must match the published schema.
  const compiles = async (tree: string, ...args: string[]) => {
    for (const command of ['validate', 'plan']) {
      const result = await sbx(command, '--tree', tree, ...stores.plugin, ...args);
      assert.equal(result.code, 0, `${command} ${relative(base, tree)} ${args.join(' ')}: ${result.stderr}`);
      assert.equal(field(result.out,'valid'), true);
      assert.ok(validPlan(result.out), `${command} ${relative(base, tree)}: ${JSON.stringify(validPlan.errors?.slice(0, 3))}`);
      if (command === 'plan') return result.out;
    }
    assert.fail('Missing plan');
  };
  const settings = async (text: string) => {
    await mkdir(join(env.XDG_CONFIG_HOME, 'sbx'), { recursive: true });
    await writeFile(join(env.XDG_CONFIG_HOME, 'sbx', 'config.yaml'), text);
  };
  const review = async (tree: string, ...args: string[]) => {
    const execDir = dirname(await realpath(process.execPath));
    const result = await sbx('trust', 'review', '--tree', tree, ...stores.grant, ...stores.plugin, '--exec-dir', execDir, ...args);
    assert.equal(result.code, 0, result.stderr);
    return result.out;
  };
  return { base, at, env, stores, sbx, compiles, settings, review, tree: (name: string, ...rest: string[]) => join(base, 'examples', name, ...rest) };
}

const example = (text: string, body: (machine: ExampleMachine, t: TestContext) => Promise<void>): void => {
  void test(text,async t => body(await machine(t),t));
};
const decisions = (workload: Row) => Object.fromEntries(items(workload,'environment').map(row => [textField(row,'key'),field(row,'action')]));
const workload = (plan: Data, id: string) => present(items(plan,'workloads').find(entry => entry['id'] === id));
const rows = (reviewed: Data, kind: string) => items(reviewed,'capabilities').filter(row => row['kind'] === kind);
async function filesOf(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

void test('every example has a README, the index lists exactly the examples, and no file is large or secret-like', async () => {
  assert.equal(names.length, 10);
  names.forEach((name, index) => assert.match(name, new RegExp(`^${String(index + 1).padStart(2, '0')}-[a-z0-9-]+$`)));
  const index = await readFile(join(examples, 'README.md'), 'utf8');
  assert.deepEqual([...index.matchAll(/^\| \[([^\]]+)\]\(([^)]+)\) \|/gm)].map(([, label, link]) => [label, link]),
    names.map((name) => [name, name]));
  assert.match(await readFile(join(project, 'README.md'), 'utf8'), /\]\(examples\/README\.md\)/);
  // Shapes that push protection and scanners treat as live credentials. An example holds none, not even a fake one.
  const secrets = [
    /sk_(?:live|test)_[0-9A-Za-z]{8,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bgh[pousr]_[0-9A-Za-z]{20,}/, /\bgithub_pat_\w{20,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bxox[abprs]-[0-9A-Za-z-]{10,}/, /\bAIza[0-9A-Za-z_-]{30,}/,
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/,
  ];
  for (const name of names) {
    assert.ok((await stat(join(examples, name, 'README.md'))).isFile(), `${name} has no README.md`);
  }
  for (const file of await filesOf(examples)) {
    const path = relative(examples, file);
    assert.doesNotMatch(path, /(?:^|\/)node_modules\/|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/, path);
    const bytes = await readFile(file);
    assert.ok(bytes.length <= 64 * 1024, `${path} is over 64 KiB`);
    assert.ok(!bytes.includes(0), `${path} is binary`);
    for (const pattern of secrets) assert.doesNotMatch(bytes.toString('utf8'), pattern, path);
  }
});

example('01: a Compose app plans with no overlay, and a recipe generates the database password', async (m) => {
  const tree = m.tree('01-compose-postgres-redis');
  assert.deepEqual(await readdir(tree), ['README.md', 'compose.yaml']);
  const inventory = await m.sbx('inventory', '--tree', tree);
  assert.equal(inventory.code, 0, inventory.stderr);
  assert.deepEqual([field(inventory.out,'source'), items(inventory.out,'workloads').map(({ id, image }) => [id, image])],
    [{ kind: 'compose', path: 'compose.yaml' }, [['web', 'node:24-alpine'], ['db', 'postgres:16'], ['cache', 'redis:7']]]);
  const plan = await m.compiles(tree);
  assert.deepEqual([field(plan,'defaults'), field(plan,'overlay')], ['compose-local', null]);
  assert.deepEqual(items(plan,'workloads').map(({ id, run }) => [id, run]), [['web', 'container'], ['db', 'container'], ['cache', 'container']]);
  assert.deepEqual(decisions(workload(plan, 'web')), { DB_HOST: 'keep', CACHE_HOST: 'keep', POOL_SIZE: 'keep', LOG_REQUESTS: 'keep' });
  assert.deepEqual(items(workload(plan, 'web'),'ports').map(({ target, bind, published }) => [target, bind, published]), [[3000, '127.0.0.1', 'auto']]);
  const [password] = items(workload(plan, 'db'),'environment');
  assert.ok(password);
  assert.deepEqual([field(password,'key'), field(password,'action'), field(password,'origin'), field(password,'value','id')],
    ['POSTGRES_PASSWORD', 'generate', { kind: 'recipe' }, 'recipe:db:POSTGRES_PASSWORD']);
  const recipes = await m.sbx('recipes', '--tree', tree);
  assert.equal(recipes.code, 0, recipes.stderr);
  assert.deepEqual(items(recipes.out,'matches').map(({ workload: id, recipe, source }) => [id, recipe, source]),
    [['web', null, undefined], ['db', 'postgres', 'builtin'], ['cache', 'redis', 'builtin']]);
});

example('02: an overlay alone declares a native workload with an endpoint, a probe and environment', async (m) => {
  const plan = await m.compiles(m.tree('02-overlay-native'));
  assert.deepEqual([field(plan,'defaults'), field(plan,'overlay')], ['explicit', 'sandbox.yaml']);
  const api = workload(plan, 'api');
  assert.equal(field(api,'run'), 'native');
  assert.deepEqual(decisions(api), { LOG_LEVEL: 'keep', GREETING: 'bind', PUBLIC_URL: 'bind' });
  assert.deepEqual(items(plan,'capabilities','native').map(({ id, endpoint }) => [id, field(present(endpoint),'bind'), field(present(endpoint),'port')]), [['api', '127.0.0.1', 'auto']]);
  assert.deepEqual(items(plan,'capabilities','probes').map(({ id, probe }) => [id, field(present(probe),'kind')]), [['api', 'http']]);
  assert.deepEqual(field(plan,'capabilities','containers'), []);
});

example('03: a seed job fills Postgres and an identity reaches a login job', async (m) => {
  const tree = m.tree('03-postgres-seeding');
  const plan = await m.compiles(tree);
  const [populate, login] = items(plan,'jobs');
  assert.deepEqual([field(present(populate),'id'), field(present(populate),'stage'), field(present(populate),'seed','seeder'), field(present(populate),'seed','database'), field(present(populate),'seed','seed'), field(present(populate),'seed','rows')],
    ['populate', 'beforeReady', 'postgres', 'db', 7, 20]);
  assert.deepEqual(Object.keys(objectField(present(populate),'seed','tables')), ['public.accounts', 'public.audit_log', 'public.orders']);
  assert.deepEqual([field(present(login),'id'), field(present(login),'stage')], ['create-login', 'afterReady']);
  const reviewed = await m.review(tree);
  assert.deepEqual(rows(reviewed, 'identity').map(({ id, scope }) => [id, scope]), [['lark', { domain: 'example.test' }]]);
  assert.deepEqual(rows(reviewed, 'seed').map(({ id, scope }) => [id, field(present(scope),'seeder'), field(present(scope),'user')]), [['populate', 'postgres', 'shop']]);
  assert.deepEqual(rows(reviewed, 'mount').map(({ id, scope }) => [id, field(present(scope),'host'), field(present(scope),'target'), field(present(scope),'readOnly')]),
    [['db', join(tree, 'db'), '/docker-entrypoint-initdb.d', true]]);
  assert.deepEqual(rows(reviewed, 'environment').filter(({ id }) => id === 'create-login').map(({ scope }) => field(present(scope),'key')),
    ['LOGIN', 'LOGIN_EMAIL', 'LOGIN_PASSWORD']);
  // No run was started, so there are no logins to show and the store stays empty.
  const logins = await m.sbx('logins', '--tree', tree, ...m.stores.run);
  assert.equal(logins.code, 2, logins.stderr);
  assert.match(textField(logins.error,'code'), /^RUN_/);
});

example('04: a listener routes to two workloads and declares HTTP and command checks', async (m) => {
  const tree = m.tree('04-gateway-routes-checks');
  const plan = await m.compiles(tree);
  assert.deepEqual(items(plan,'instance','listeners').map(({ id, bind, port, tls }) => [id, bind, port, tls]), [['front', '127.0.0.1', 'auto', 'off']]);
  assert.deepEqual(items(plan,'routes').map(({ id, match, target, reject }) => [id, field(present(match),'kind'), field(present(match),'path'), target ?? reject]),
    [['api', 'prefix', '/api', 'api'], ['docs', 'prefix', '/docs', 'docs'], ['admin', 'exact', '/admin', 403]]);
  assert.deepEqual(items(plan,'checks').map(({ id, url, argv }) => [id, url ? 'http' : 'argv', Array.isArray(argv) ? argv.length : undefined]),
    [['api-ready', 'http', undefined], ['docs-ready', 'http', undefined], ['admin-closed', 'http', undefined], ['same-run', 'argv', 2]]);
  const reviewed = await m.review(tree);
  assert.deepEqual(rows(reviewed, 'listener').map(({ id }) => id), ['front']);
  assert.deepEqual(rows(reviewed, 'route').map(({ id }) => id), ['api', 'docs', 'admin']);
  assert.deepEqual(rows(reviewed, 'check').map(({ id }) => id), ['api-ready', 'docs-ready', 'admin-closed', 'same-run']);
  assert.deepEqual(rows(reviewed, 'executable').filter(({ scope }) => field(present(scope),'phase') === 'check').map(({ id }) => id), ['same-run']);
  // `check` needs a live run. With none it fails cleanly.
  const check = await m.sbx('check', '--tree', tree, ...m.stores.run);
  assert.equal(check.code, 2, check.stderr);
  assert.match(textField(check.error,'code'), /^RUN_/);
});

const bound = async (m: ExampleMachine, tree: string, ...args: string[]) => {
  const listed = await m.sbx('providers', 'ls', '--tree', tree, ...args);
  assert.equal(listed.code, 0, listed.stderr);
  const { instance, type, source } = objectField(present(items(listed.out,'ports').find(({ port }) => port === 'runtime')),'bound');
  return [instance, type, field(present(source),'layer'), objectField(present(source))['within'] ?? null];
};

example('05: the plan compiles for Docker and for the Podman profiles, and settings bind the engine', async (m) => {
  const tree = m.tree('05-podman-profile');
  // With no machine settings a type means the built-in instance, and a name nobody defined is unbound.
  await m.compiles(tree);
  await m.compiles(tree, '--profile', 'podman');
  const unnamed = await m.sbx('validate', '--tree', tree, '--profile', 'rootless');
  assert.deepEqual([unnamed.code, textField(unnamed.error,'code'), field(unnamed.error,'location','file')], [2, 'PROVIDER_UNBOUND', '.sbx/config.yaml']);

  // The example sockets do not exist here. Nothing below opens one.
  await m.settings(await readFile(join(tree, 'machine-config.example.yaml'), 'utf8'));
  for (const profile of [[], ['--profile', 'podman'], ['--profile', 'rootless']]) {
    const plan = await m.compiles(tree, ...profile);
    assert.equal(field(plan,'profile','name'), profile[1] ?? null);
    assert.deepEqual(Object.keys(objectField(workload(plan,'cache'),'engineOptions')), ['docker', 'podman']);
  }
  assert.deepEqual(await bound(m, tree), ['docker-local', 'docker', 'shared', null]);
  assert.deepEqual(await bound(m, tree, '--profile', 'podman'), ['podman-local', 'podman', 'profile', 'shared']);
  assert.deepEqual(await bound(m, tree, '--profile', 'rootless'), ['podman-local', 'podman', 'profile', 'shared']);
  const explained = await m.sbx('config', 'explain', 'bindings.runtime', '--tree', tree, '--profile', 'podman');
  assert.equal(explained.code, 0, explained.stderr);
  assert.deepEqual(items(explained.out,'values').map(({ path, value, layer, overridden }) => [path, value, layer, overridden]), [
    ['bindings.runtime', 'docker-local', 'global', true], ['bindings.runtime.type', 'docker', 'shared', true],
    ['bindings.runtime.type', 'docker', 'builtin', true],
  ]);
  assert.equal(field(explained.out,'bindings','runtime','bound','instance'), 'podman-local');
  // The profile's own engine options are an allow-list: Podman has no platform option.
  const overlay = join(tree, 'sandbox.yaml');
  await writeFile(overlay, (await readFile(overlay, 'utf8')).replace('pidsLimit: 128', 'platform: linux/arm64'));
  const refused = await m.sbx('validate', '--tree', tree, '--profile', 'podman');
  assert.deepEqual([refused.code, textField(refused.error,'code')], [2, 'INVALID_ENGINE_OPTIONS']);
});

example('06: the plan compiles for Docker and for the kind profile without starting kubectl', async (m) => {
  const tree = m.tree('06-kubernetes-profile');
  await m.compiles(tree);
  const unset = await m.sbx('validate', '--tree', tree, '--profile', 'k8s');
  assert.deepEqual([unset.code, textField(unset.error,'code')], [2, 'PROVIDER_UNBOUND']);

  // A stand-in kubectl that records every start. Planning hashes the file and must never run it.
  const calls = m.at('kubectl-calls');
  const kubectl = m.at('kubectl');
  await writeFile(kubectl, `#!/bin/sh\necho called >> '${calls}'\nexit 1\n`);
  await chmod(kubectl, 0o755);
  const example = await readFile(join(tree, 'machine-config.example.yaml'), 'utf8');
  assert.ok(example.includes('/usr/local/bin/kubectl'));
  await m.settings(example);
  const missing = await m.sbx('validate', '--tree', tree, '--profile', 'k8s');
  assert.deepEqual([missing.code, textField(missing.error,'code')], [2, 'PROVIDER_EXECUTABLE']);
  await m.settings(example.replace('/usr/local/bin/kubectl', kubectl));

  await m.compiles(tree);
  const plan = await m.compiles(tree, '--profile', 'k8s');
  assert.equal(field(plan,'profile','name'), 'k8s');
  assert.deepEqual(Object.keys(objectField(workload(plan,'web'),'engineOptions')), ['docker', 'kubernetes']);
  assert.deepEqual(Object.keys(objectField(workload(plan,'cache'),'engineOptions','kubernetes','resources')), ['requests', 'limits']);
  assert.deepEqual(await bound(m, tree), ['docker-local', 'docker', 'shared', null]);
  assert.deepEqual(await bound(m, tree, '--profile', 'k8s'), ['kind-dev', 'kubernetes', 'profile', 'shared']);
  const explained = await m.sbx('config', 'explain', 'providers.kind-dev', '--tree', tree, '--profile', 'k8s');
  assert.equal(explained.code, 0, explained.stderr);
  assert.deepEqual(Object.fromEntries(items(explained.out,'values').map(({ path, value }) => [String(path).split('.').at(-1), value])),
    { context: 'kind-sbx', kubectl, namespacePrefix: 'sbx-', type: 'kubernetes' });
  const reviewed = await m.review(tree, '--profile', 'k8s');
  assert.deepEqual([field(reviewed,'providers','runtime','type'), field(reviewed,'providers','runtime','instance'), field(reviewed,'providers','runtime','executables','kubectl','path')],
    ['kubernetes', 'kind-dev', kubectl]);
  await assert.rejects(stat(calls), { code: 'ENOENT' });
});

// The machine the committed draft was made for: Docker ready, Node 20.11.1, both service images local.
const draftMachine: Machine = {
  version: 1, runtimes: { node: { path: '/opt/tools/bin/node', version: '20.11.1' } }, managers: {}, images: ['postgres:16', 'redis:7'],
  engines: [{ port: 'runtime', instance: 'docker', type: 'docker', status: 'ready', capabilities: ['containers', 'images', 'mount'] }],
};

example('07: detect reads the repo, and the committed draft is what init --detect proposes', async (m) => {
  const tree = m.tree('07-detected-nextjs-prisma');
  const detected = await m.sbx('detect', '--tree', tree, '--env-templates');
  assert.equal(detected.code, 0, detected.stderr);
  assert.deepEqual([field(detected.out,'decisions'), field(detected.out,'warnings')], [[], []]);
  const facts = (kind: string) => items(detected.out,'facts').filter((fact) => fact['kind'] === kind);
  assert.deepEqual(facts('service-need').map(({ service, version, image, tier }) => [service, version, image, tier]),
    [['postgres', '16', 'postgres:16', 'declared'], ['redis', '7', 'redis:7', 'declared']]);
  assert.deepEqual(facts('runtime-version').map(({ runtime, version }) => [runtime, version]), [['node', '20']]);
  assert.deepEqual(facts('start-command').map(({ command }) => command), ['npm run dev']);
  assert.deepEqual(facts('migration-job').map(({ job, command }) => [job, command]), [['migrate', 'npx prisma migrate deploy']]);
  assert.deepEqual(facts('framework').map(({ framework }) => framework), ['next', 'prisma']);
  assert.deepEqual(facts('environment-key').filter(({ tier }) => tier === 'inferred').map(({ key }) => key),
    ['DATABASE_URL', 'MAILER_API_KEY', 'REDIS_URL']);
  // Without the flag the env template is never opened.
  const plain = await m.sbx('detect', '--tree', tree);
  assert.equal(items(plain.out,'facts').some(({ key }) => key === 'MAILER_API_KEY'), false);

  const committed = await readFile(join(tree, '.sbx', 'sandbox.yaml'), 'utf8');
  const plan = await m.compiles(tree);
  assert.equal(field(plan,'overlay'), '.sbx/sandbox.yaml');
  assert.deepEqual(items(plan,'workloads').map(({ id, run }) => [id, run]), [['web', 'native'], ['postgres', 'container'], ['redis', 'container'], ['migrate', 'native']]);
  assert.deepEqual(items(plan,'jobs').map(({ id, stage }) => [id, stage]), [['migrate', 'beforeReady']]);
  const taken = await m.sbx('init', '--detect', '--env-templates', '--write', '--tree', tree);
  assert.deepEqual([taken.code, textField(taken.error,'code')], [2, 'CONFIG_EXISTS']);

  // The CLI has no way to stand in for the machine, so the draft itself is rebuilt in-process with a fixed one.
  await rm(join(tree, '.sbx'), { recursive: true });
  const proposal = await proposeOverlay({ tree, envTemplates: true, scan: async () => draftMachine });
  assert.equal(proposal.draft, committed);
  assert.deepEqual(proposal.decisions.map(row => [row.code, 'item' in row ? row.item : undefined]), [['DETECT_ENVIRONMENT', 'MAILER_API_KEY']]);
  // On this machine the comments and decisions differ, and the command still answers with a v1alpha2 proposal.
  const printed = await m.sbx('init', '--detect', '--env-templates', '--tree', tree);
  assert.ok([0, 1].includes(printed.code), printed.stderr);
  assert.deepEqual([field(printed.out,'version'), field(printed.out,'file'), field(printed.out,'overlay','apiVersion'), field(printed.out,'overlay','source')],
    [1, '.sbx/sandbox.yaml', 'sandbox/v1alpha2', { kind: 'detected' }]);
  assert.deepEqual(items(printed.out,'machine','engines').map(({ status }) => status), ['missing']);
  await assert.rejects(stat(join(tree, '.sbx')), { code: 'ENOENT' });
});

example('08: the rendered JSON plans without an evaluator, and a tree without one fails with FRONTEND_UNAVAILABLE', async (m) => {
  const root = m.tree('08-cue-and-jsonnet');
  const rendered = json(await readFile(join(root, 'rendered.json'), 'utf8'));
  for (const [type, file] of [['cue', 'sandbox.cue'], ['jsonnet', 'sandbox.jsonnet'], ['pkl', 'sandbox.pkl']] as const) {
    assert.deepEqual(await readdir(join(root, type, '.sbx')), [file]);
    const refused = await m.sbx('config', 'render', '--tree', join(root, type));
    assert.deepEqual([refused.code, textField(refused.error,'code'), field(refused.error,'location','file')], [2, 'FRONTEND_UNAVAILABLE', `.sbx/${file}`]);
  }
  // The same data as a JSON overlay takes the path every frontend ends on.
  const tree = m.at('rendered');
  await mkdir(tree);
  await writeFile(join(tree, 'sandbox.json'), JSON.stringify(rendered));
  const shown = await m.sbx('config', 'render', '--tree', tree, '--config', 'sandbox.json');
  assert.deepEqual([shown.code, field(shown.out,'source'), field(shown.out,'config')], [0, { file: 'sandbox.json', frontend: null, tool: null }, rendered]);
  const plan = await m.compiles(tree, '--config', 'sandbox.json');
  assert.deepEqual(items(plan,'workloads').map(({ id, run, image }) => [id, run, image]),
    [['sessions', 'container', 'redis:7'], ['queue', 'container', 'redis:7'], ['limits', 'container', 'redis:7']]);
  // The example settings file is valid machine settings, though its paths are not on this machine.
  await m.settings(await readFile(join(root, 'machine-config.example.yaml'), 'utf8'));
  const explained = await m.sbx('config', 'explain', 'tools', '--tree', join(root, 'cue'));
  assert.deepEqual([explained.code, items(explained.out,'values').map(({ path }) => path)], [0, ['tools.cue.path', 'tools.jsonnet.path', 'tools.pkl.path']]);
});

for (const type of ['cue','jsonnet','pkl'] as const) {
  void test(`08: the ${type} overlay renders to rendered.json and compiles`, { skip: !real[type] && `SBX_TEST_${type.toUpperCase()} is not set` }, async (t) => {
    const m = await machine(t);
    const root = m.tree('08-cue-and-jsonnet');
    await m.settings(`apiVersion: sbx.config/v1alpha1\ntools:\n  ${type}: {path: ${JSON.stringify(real[type])}}\n`);
    const shown = await m.sbx('config', 'render', '--tree', join(root, type));
    assert.equal(shown.code, 0, shown.stderr);
    assert.deepEqual([field(shown.out,'source','frontend'), field(shown.out,'source','tool','path')], [type, await realpath(present(real[type]))]);
    assert.deepEqual(field(shown.out,'config'), json(await readFile(join(root, 'rendered.json'), 'utf8')));
    const plan = await m.compiles(join(root, type));
    assert.equal(field(plan,'frontend','type'), type);
    // Jsonnet prints object keys in sorted order, so the order of workloads is the language's own.
    assert.deepEqual(items(plan,'workloads').map(({ id }) => id).sort(), ['limits', 'queue', 'sessions']);
  });
}

example('09: a repo recipe beats the built-in one, generates both passwords and names the mysql seeder', async (m) => {
  const tree = m.tree('09-repo-recipe-mysql-seeder');
  const recipes = await m.sbx('recipes', '--tree', tree);
  assert.equal(recipes.code, 0, recipes.stderr);
  assert.deepEqual(items(recipes.out,'recipes').filter(({ image }) => image === 'mysql').map(({ source, tags, generated, seeder, file }) =>
    [source, tags, generated, seeder, file]), [
    ['repo', ['8.4'], ['MYSQL_ROOT_PASSWORD', 'MYSQL_PASSWORD'], 'mysql', '.sbx/recipes/mysql-8.4.yaml'],
    ['builtin', undefined, ['MYSQL_ROOT_PASSWORD'], 'mysql', undefined],
  ]);
  assert.deepEqual(field(recipes.out,'matches'), [{ workload: 'db', image: 'mysql:8.4', recipe: 'mysql', source: 'repo' }]);
  const plan = await m.compiles(tree);
  const db = workload(plan, 'db');
  assert.deepEqual(decisions(db), { MYSQL_DATABASE: 'keep', MYSQL_USER: 'keep', MYSQL_ROOT_PASSWORD: 'generate', MYSQL_PASSWORD: 'generate' });
  assert.deepEqual(items(db,'environment').filter(({ action }) => action === 'generate').map(({ origin }) => field(present(origin),'kind')), ['recipe', 'recipe']);
  const [populate] = items(plan,'jobs');
  assert.deepEqual([field(present(populate),'id'), field(present(populate),'seed','seeder'), field(present(populate),'seed','schemas'), field(present(populate),'seed','user')], ['populate', 'mysql', ['depot'], 'depot']);
  // Another tag falls back to the built-in recipe, which generates the root password only.
  const compose = join(tree, 'compose.yaml');
  await writeFile(compose, (await readFile(compose, 'utf8')).replace('mysql:8.4', 'mysql:9.1'));
  const other = await m.compiles(tree);
  assert.deepEqual(decisions(workload(other, 'db')), { MYSQL_DATABASE: 'keep', MYSQL_USER: 'keep', MYSQL_ROOT_PASSWORD: 'generate' });
  assert.equal(field(other,'jobs',0,'seed','seeder'), 'mysql');
});

example('10: the reference reader is added, tested and then selected by the overlay', async (m) => {
  const tree = m.tree('10-procfile-reader-plugin');
  const plugin = ['--plugin-store', m.at('plugins')];
  const absent = await m.sbx('plan', '--tree', tree, ...plugin);
  assert.deepEqual([absent.code, textField(absent.error,'code')], [2, 'PLUGIN_NOT_INSTALLED']);
  const added = await m.sbx('plugin', 'add', join(project, 'plugins', 'procfile-reader'), ...plugin);
  assert.equal(added.code, 0, added.stderr);
  assert.deepEqual([field(added.out,'added','name'), field(added.out,'added','kind'), field(added.out,'added','directory')],
    ['procfile-reader', 'reader', join(m.at('plugins'), 'procfile-reader')]);
  const untested = await m.sbx('plan', '--tree', tree, ...plugin);
  assert.deepEqual([untested.code, textField(untested.error,'code')], [2, 'PLUGIN_UNTESTED']);
  const tested = await m.sbx('plugin', 'test', 'procfile-reader', ...plugin);
  assert.equal(tested.code, 0, tested.stderr);
  assert.equal(field(tested.out,'selectable'), true);
  assert.ok(items(tested.out,'checks').every(({ status }) => status === 'passed'));

  const plan = await m.compiles(tree);
  assert.deepEqual(items(plan,'workloads').map(({ id, run, active, location }) => [id, run, active, field(present(location),'file'), field(present(location),'line')]),
    [['web', 'native', true, 'Procfile', 1], ['worker', 'native', true, 'Procfile', 2], ['release', 'exclude', false, 'Procfile', 3]]);
  const reviewed = await m.review(tree);
  assert.deepEqual(rows(reviewed, 'plugin').map(({ id, scope }) => [id, field(present(scope),'kind'), field(present(scope),'version'), field(present(scope),'sha256')]),
    [['procfile-reader', 'reader', '0.1.0', field(added.out,'added','sha256')]]);
  // The plug-in went to the given store, and the isolated settings home holds none.
  await assert.rejects(stat(join(m.env.XDG_CONFIG_HOME, 'sbx', 'plugins')), { code: 'ENOENT' });
});

void test('login and gateway example commands fail closed when their required inputs are absent or stale', async t => {
  const { createServer } = await import('node:http');
  const { openLoopback } = await import('../src/run/gateway.ts');
  const runScript = (file: string, env: NodeJS.ProcessEnv) => new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    execFile(process.execPath, [join(examples, file)], {
      timeout: 15000, env: { NODE_OPTIONS: process.env['NODE_OPTIONS'], ...env },
    }, (error, stdout, stderr) => {
      if (stderr || error && error.code !== 1) return reject(error ?? new Error(stderr));
      resolve({ code: error ? 1 : 0, stdout });
    });
  });
  const login = '03-postgres-seeding/scripts/create-test-login.mts';
  const account = { LOGIN: 'guest', LOGIN_EMAIL: 'guest@example.invalid', LOGIN_PASSWORD: 'private-example' };
  for (const key of Object.keys(account)) {
    assert.deepEqual(await runScript(login, { ...account, [key]: '' }), { code: 1, stdout: '' });
  }
  assert.deepEqual(await runScript(login, account), { code: 0, stdout: 'would create guest <guest@example.invalid>\n' });
  let status = 200;
  const listener = await openLoopback(createServer((request, response) => {
    assert.equal(request.url, '/api/ready');
    response.writeHead(status, { 'x-sbx-run-id': 'active' }).end();
  }));
  t.after(() => listener.close());
  const check = (id: string, origin = 'http://127.0.0.1:' + listener.port) =>
    runScript('04-gateway-routes-checks/scripts/same-run.mts', { FRONT: origin, SBX_RUN_ID: id });
  assert.equal((await check('active')).code, 0);
  assert.equal((await check('previous')).code, 1);
  status = 503;
  assert.equal((await check('active')).code, 1);
  assert.equal((await check('active', 'invalid')).code, 1);
});
