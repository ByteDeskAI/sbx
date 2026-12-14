import type { TestContext } from 'node:test';
import { DiscoveryError } from '../src/errors.ts';
import { field, json, objectField, present, textField } from './json.mts';
import type { Command } from '../src/frontends/contracts.ts';
type Setup = Awaited<ReturnType<typeof setup>>;
type Tool = typeof types[number];
type Refusal = [string, string, number, string?];
type Confinement = [string, (env: Setup) => string, string];
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import planSchema from '../schema/plan-v1.json' with { type: 'json' };
import { commands, dispatch } from '../src/commands/index.ts';
import { runTool } from '../src/frontends/host.ts';
import { frontendFor, frontends } from '../src/frontends/index.ts';
import { renderReport } from '../src/frontends/report.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(project, 'bin', 'sbx.ts');
const fixtures = join(project, 'test', 'fixtures', 'frontends');
const types = ['cue', 'jsonnet', 'pkl'] as const;
// Real evaluators are optional. Each is an absolute path, and its cases skip when it is unset.
const real = { cue: process.env['SBX_TEST_CUE'], jsonnet: process.env['SBX_TEST_JSONNET'], pkl: process.env['SBX_TEST_PKL'] };
const secret = 'planted-parent-secret-marker';
const overlay = { apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' } };

// A stand-in evaluator. It reads the file named last on its command line as JSON and does what
// `fake` says, so one script covers every way an evaluator can misbehave.
const evaluator = `#!${process.execPath}
const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const last = process.argv.at(-1);
if (last === 'version' || last === '--version') {
  console.log('stand-in evaluator v1.2.3');
} else {
  const spec = last.startsWith('/') ? JSON.parse(readFileSync(last, 'utf8')) : { fake: last, pid: process.argv.at(-2) };
  if (spec.fake === 'seen') {
    console.log(JSON.stringify({ env: process.env, entries: readdirSync('.'), args: process.argv.slice(2) }));
  } else if (spec.fake === 'text') {
    console.log('services: not json');
  } else if (spec.fake === 'big') {
    process.stdout.write('"' + 'x'.repeat(600 * 1024) + '"');
  } else if (spec.fake === 'exit') {
    process.stderr.write('\\x1b[31mline 3: ' + 'boom '.repeat(4000));
    process.exitCode = 3;
  } else if (spec.fake === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    writeFileSync(spec.pid, String(child.pid));
    setInterval(() => {}, 1000);
  } else {
    console.log(JSON.stringify(spec.config));
  }
}
`;

// Each case gets its own machine home, tree and evaluator. `XDG_CONFIG_HOME` points sbx at that home.
async function setup(t: TestContext, { fixture, tools = types }: { fixture?: string; tools?: readonly Tool[] } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sbx-frontends-')));
  const configHome = join(directory, 'xdg'), tree = join(directory, 'tree');
  const bin = join(directory, 'bin'), grantStore = join(directory, 'grants');
  const before = { XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'], SBX_PLANTED_SECRET: process.env['SBX_PLANTED_SECRET'] };
  Object.assign(process.env, { XDG_CONFIG_HOME: configHome, SBX_PLANTED_SECRET: secret });
  t.after(async () => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([mkdir(join(configHome, 'sbx'), { recursive: true }), mkdir(bin), mkdir(grantStore, { mode: 0o700 })]);
  if (fixture) await cp(join(fixtures, fixture), tree, { recursive: true }); else await mkdir(tree);
  const fake = join(bin, 'evaluator');
  await writeFile(fake, evaluator, { mode: 0o755 });
  const write = async (path: string, text: string | object) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof text === 'string' ? text : JSON.stringify(text));
  };
  const env = {
    directory, tree, fake, authority: { grantStore, launcher, executableDirs: [] },
    file: (name: string, text: string | object) => write(join(tree, name), text),
    machine: (paths: Record<string, string>) => write(join(configHome, 'sbx', 'config.yaml'), {
      apiVersion: 'sbx.config/v1alpha1', tools: Object.fromEntries(Object.entries(paths).map(([type, path]) => [type, { path }])),
    }),
  };
  await env.machine(Object.fromEntries(tools.map((type) => [type, fake])));
  return env;
}

const coded = (code: string, file?: string) => (error: unknown) => {
  assert.ok(error instanceof DiscoveryError);
  assert.equal(error.code, code, error.stack);
  if (file !== undefined) assert.equal(error.location?.file, file);
  assert.ok(!JSON.stringify([error.message, error.location]).includes(secret));
  return true;
};

// The four fixtures differ only in where a value was written, so those fields are left out.
function comparable(plan: object) {
  const data = json(JSON.stringify(plan, (key, value: unknown) =>
    (['location', 'overlay', 'frontend', 'tree'].includes(key) ? undefined : value)));
  delete objectField(data, 'inventory', 'source')['path'];
  return data;
}

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = await dispatch(commands, argv, { launcher, out: (line) => out.push(line), err: (line) => err.push(line) });
  const [result, failure] = [out, err].map(([line]) => (line === undefined ? undefined : json(line)));
  return { exitCode, result, error: failure === undefined ? undefined : { code: textField(failure, 'error', 'code') } };
}

void test('the registry holds the three frontends and chooses one by file extension', () => {
  assert.deepEqual(frontends.types(), types);
  for (const type of types) {
    const frontend = frontends.get(type);
    assert.equal(typeof frontend.render, 'function');
    assert.equal(frontendFor(`/tree/.sbx/sandbox${frontend.extensions[0]}`), frontend);
  }
  for (const name of ['sandbox.yaml', 'sandbox.json', 'sandbox.libsonnet', 'cue', 'sandbox.CUE']) assert.equal(frontendFor(name), undefined);
});

void test('the host bounds time, output and stderr, kills the process group and passes no environment', async (t) => {
  const env = await setup(t);
  const run = (fake: string, options: Partial<Command> = {}) => runTool({
    type: 'cue', tool: process.execPath, args: [env.fake, join(env.directory, 'pid'), fake], cwd: env.directory,
    maxBytes: 64 * 1024, location: { file: 'x.cue', line: 1, column: 1 }, ...options,
  });

  const seen = json(await run('seen', { env: { ONLY: 'this' } }));
  assert.deepEqual(Object.keys(objectField(seen, 'env')).filter((name) => name !== '__CF_USER_TEXT_ENCODING'), ['ONLY']);
  assert.ok(!JSON.stringify(seen).includes(secret));

  await assert.rejects(run('big'), coded('FRONTEND_OUTPUT', 'x.cue'));
  await assert.rejects(run('exit'), (error: unknown) => {
    assert.ok(error instanceof DiscoveryError);
    coded('FRONTEND_FAILED', 'x.cue')(error);
    assert.ok('exitCode' in error);
    assert.equal(error.exitCode, 3);
    assert.match(error.message, /exit code 3\.\nline 3: boom/);
    assert.ok(!error.message.includes('\x1b') && error.message.length < 4300, 'stderr is bounded and has no escape codes');
    return true;
  });
  await assert.rejects(runTool({ type: 'cue', tool: join(env.directory, 'absent'), args: [], cwd: env.directory, maxBytes: 1 }),
    coded('FRONTEND_UNAVAILABLE'));

  const started = Date.now();
  await assert.rejects(run('hang', { timeoutMs: 3_000 }), coded('FRONTEND_TIMEOUT', 'x.cue'));
  assert.ok(Date.now() - started < 15_000);
  // The evaluator started a child of its own. Killing the group ends that child too.
  const pid = Number(await readFile(join(env.directory, 'pid'), 'utf8'));
  await assert.rejects(async () => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, { code: 'ESRCH' });

  const stop = new AbortController();
  const aborted = run('hang', { signal: stop.signal });
  setTimeout(() => stop.abort(new Error('stopped by the caller')), 200);
  await assert.rejects(aborted, /stopped by the caller/);
});

void test('a frontend file is rendered with a clean environment and then read like a YAML overlay', async (t) => {
  const env = await setup(t);
  await env.file('.sbx/sandbox.cue', { fake: 'seen' });
  const { version, source, config } = await renderReport({ tree: env.tree });
  assert.equal(version, 1);
  assert.deepEqual(Object.keys(source), ['file', 'frontend', 'tool']);
  assert.ok(source.tool);
  assert.deepEqual([source.file, source.frontend, source.tool.path, source.tool.version],
    ['.sbx/sandbox.cue', 'cue', env.fake, '1.2.3']);
  assert.match(source.tool.sha256, /^[0-9a-f]{64}$/);
  // Only what the frontend sets reaches the evaluator: no PATH, no HOME of the user, nothing planted.
  assert.deepEqual(Object.keys(objectField(config, 'env')).filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort(), ['CUE_REGISTRY', 'HOME']);
  assert.equal(field(config, 'env', 'CUE_REGISTRY'), 'none');
  assert.ok(textField(config, 'env', 'HOME').includes('sbx-frontend-') && !JSON.stringify(config).includes(secret));
  assert.deepEqual(field(config, 'entries'), [], 'the working directory is empty');
  assert.deepEqual(field(config, 'args'), ['export', '--out', 'json', join(env.tree, '.sbx/sandbox.cue')]);
  await assert.rejects(readFile(textField(config, 'env', 'HOME')), { code: 'ENOENT' });

  // The same output goes through the same schema as YAML, and errors name the source file and a JSON pointer.
  await assert.rejects(compilePlan({ tree: env.tree }), (error: unknown) => {
    assert.ok(error instanceof DiscoveryError);
    coded('INVALID_OVERLAY', '.sbx/sandbox.cue')(error);
    assert.deepEqual(error.location, { file: '.sbx/sandbox.cue', line: 1, column: 1, path: '/env' });
    return true;
  });
  const ghost = { run: 'container', image: 'example.invalid/ghost:1' };
  await env.file('.sbx/sandbox.cue', { config: { ...overlay, services: { ghost } } });
  await assert.rejects(compilePlan({ tree: env.tree }), (error: unknown) => error instanceof DiscoveryError && error.code === 'STALE_SELECTOR' &&
    error.location?.path === '/services/ghost');

  await env.file('.sbx/sandbox.cue', { config: overlay });
  const plan = await compilePlan({ tree: env.tree });
  assert.equal(plan.overlay, '.sbx/sandbox.cue');
  assert.ok(plan.frontend);
  assert.deepEqual(Object.keys(plan.frontend), ['type', 'file', 'sourceSha256', 'renderedSha256', 'tool']);
  assert.deepEqual(plan.frontend.tool, { path: env.fake, sha256: source.tool.sha256 });
  const valid = new Ajv({ strict: true, strictRequired: false, strictTypes: false }).compile(planSchema);
  assert.ok(valid(JSON.parse(JSON.stringify(plan))));
  // Rendering twice gives the same bytes, so the same digest.
  assert.deepEqual((await compilePlan({ tree: env.tree })).frontend, plan.frontend);

  const printed = await cli('config', 'render', '--tree', env.tree, '--config', '.sbx/sandbox.cue');
  assert.equal(printed.exitCode, 0);
  assert.deepEqual(field(present(printed.result), 'config'), overlay);
  assert.equal((await cli('config', 'render', 'extra', '--tree', env.tree)).error?.code, 'INVALID_ARGUMENT');
  assert.equal((await cli('config', 'render', '--profile', 'x', '--tree', env.tree)).error?.code, 'INVALID_ARGUMENT');
  assert.equal((await cli('config', 'explain', '--config', 'x', '--tree', env.tree)).error?.code, 'INVALID_ARGUMENT');
});

void test('config render prints a YAML overlay as parsed, and an absent overlay as empty', async (t) => {
  const env = await setup(t, { tools: [] });
  assert.deepEqual(await renderReport({ tree: env.tree }), {
    version: 1, source: { file: null, frontend: null, tool: null }, config: {},
  });
  await env.file('sandbox.yaml', 'apiVersion: sandbox/v1alpha1\nsource: {kind: overlay}\n');
  assert.deepEqual(await renderReport({ tree: env.tree }), {
    version: 1, source: { file: 'sandbox.yaml', frontend: null, tool: null }, config: overlay,
  });
  const plan = await compilePlan({ tree: env.tree });
  assert.ok(!Object.hasOwn(plan, 'frontend'), 'a YAML plan is unchanged');
  assert.deepEqual(plan.workloads, []);
});

void test('evaluator failures are coded: bad output, non-zero exit, and no evaluator', async (t) => {
  const env = await setup(t);
  const fails = async (spec: object, code: string) => {
    await env.file('.sbx/sandbox.jsonnet', spec);
    await assert.rejects(compilePlan({ tree: env.tree }), coded(code, '.sbx/sandbox.jsonnet'));
  };
  await fails({ fake: 'text' }, 'FRONTEND_OUTPUT');
  await fails({ fake: 'big' }, 'FRONTEND_OUTPUT');
  await fails({ fake: 'exit' }, 'FRONTEND_FAILED');
  await fails({ config: [[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]] },
    'FRONTEND_OUTPUT');
  await fails({ config: 'text' }, 'INVALID_OVERLAY');

  const failed = await cli('validate', '--tree', env.tree, '--config', '.sbx/sandbox.jsonnet');
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.error?.code, 'INVALID_OVERLAY');

  // Machine settings name only cue now. The path is never searched for.
  await env.machine({ cue: env.fake });
  await env.file('.sbx/sandbox.jsonnet', { config: overlay });
  await assert.rejects(compilePlan({ tree: env.tree }), (error: unknown) => {
    assert.ok(error instanceof DiscoveryError);
    coded('FRONTEND_UNAVAILABLE', '.sbx/sandbox.jsonnet')(error);
    assert.match(error.message, /tools\.jsonnet\.path/);
    return true;
  });
  await env.machine({ jsonnet: join(env.directory, 'absent') });
  await assert.rejects(compilePlan({ tree: env.tree }), coded('FRONTEND_UNAVAILABLE'));
  // An evaluator inside the tree is the repo's own program.
  await cp(env.fake, join(env.tree, 'evaluator'));
  await env.machine({ jsonnet: join(env.tree, 'evaluator') });
  await assert.rejects(compilePlan({ tree: env.tree }), coded('FRONTEND_UNAVAILABLE'));
});

void test('a repo cannot say where the evaluator is', async (t) => {
  const env = await setup(t, { tools: [] });
  await env.file('.sbx/sandbox.cue', { config: overlay });
  await env.file('.sbx/config.yaml', { apiVersion: 'sbx.config/v1alpha1', tools: { cue: { path: env.fake } } });
  await assert.rejects(compilePlan({ tree: env.tree }), coded('SETTINGS_SCOPE', '.sbx/config.yaml'));
  const refused = await cli('config', 'render', '--tree', env.tree);
  assert.deepEqual([refused.exitCode, refused.error?.code], [2, 'SETTINGS_SCOPE']);
  await rm(join(env.tree, '.sbx/config.yaml'));
  await assert.rejects(compilePlan({ tree: env.tree }), coded('FRONTEND_UNAVAILABLE'));
  await assert.rejects(env.machine({ cue: 'cue' }).then(() => compilePlan({ tree: env.tree })), coded('INVALID_SETTINGS'));
});

void test('a frontend file that is a link, outside the tree, oversize or ambiguous is refused before any evaluator runs', async (t) => {
  const env = await setup(t);
  const outside = join(env.directory, 'outside.cue');
  await writeFile(outside, JSON.stringify({ config: overlay }));
  await assert.rejects(compilePlan({ tree: env.tree, config: outside }), coded('PATH_OUTSIDE_TREE', outside));
  await mkdir(join(env.tree, '.sbx'));
  await symlink(outside, join(env.tree, '.sbx/sandbox.cue'));
  await assert.rejects(compilePlan({ tree: env.tree }), coded('PATH_OUTSIDE_TREE', '.sbx/sandbox.cue'));
  await env.file('real.cue', { config: overlay });
  await symlink(join(env.tree, 'real.cue'), join(env.tree, 'link.cue'));
  await assert.rejects(compilePlan({ tree: env.tree, config: 'link.cue' }), coded('INVALID_FILE', 'link.cue'));
  await assert.rejects(compilePlan({ tree: env.tree, config: 'absent.pkl' }), coded('PATH_NOT_FOUND', 'absent.pkl'));
  await env.file('large.pkl', '//' + ' '.repeat(512 * 1024));
  await assert.rejects(compilePlan({ tree: env.tree, config: 'large.pkl' }), coded('FILE_LIMIT', 'large.pkl'));

  await rm(join(env.tree, '.sbx/sandbox.cue'));
  await env.file('.sbx/sandbox.cue', { config: overlay });
  await env.file('.sbx/sandbox.pkl', { config: overlay });
  await assert.rejects(compilePlan({ tree: env.tree }), coded('CONFIG_AMBIGUOUS', '.sbx/sandbox.pkl'));
  assert.equal((await compilePlan({ tree: env.tree, config: '.sbx/sandbox.pkl' })).frontend?.type, 'pkl');
  await env.file('sandbox.yaml', overlay);
  await assert.rejects(compilePlan({ tree: env.tree }), coded('CONFIG_AMBIGUOUS', '.sbx/sandbox.cue'));
});

void test('a grant pins the evaluator, the source and the rendered JSON', async (t) => {
  const env = await setup(t);
  const options = { tree: env.tree };
  await env.file('.sbx/sandbox.cue', { config: overlay });
  const review = await reviewTrust(options, env.authority);
  const frontend = objectField(json(JSON.stringify(present(review.frontend))));
  const { type, ...scope } = frontend;
  assert.equal(type, 'cue');
  assert.equal(frontend['file'], '.sbx/sandbox.cue');
  assert.equal(textField(frontend, 'tool', 'path'), env.fake);
  const row = review.capabilities.find(({ kind }) => kind === 'frontend');
  assert.deepEqual(row, { kind: 'frontend', id: 'cue', scope });
  await enrollTrust(options, env.authority, review.reviewId);
  assert.equal((await checkTrust(options, env.authority)).approved, true);

  // The source changed but renders the same JSON: still a new review.
  await env.file('.sbx/sandbox.cue', JSON.stringify({ config: overlay }) + '\n');
  await assert.rejects(checkTrust(options, env.authority), coded('TRUST_FRONTEND', '.sbx/sandbox.cue'));
  await env.file('.sbx/sandbox.cue', { config: overlay });
  assert.equal((await checkTrust(options, env.authority)).approved, true);

  // The evaluator's bytes changed. It is hashed again before each use.
  await writeFile(env.fake, evaluator + '// changed\n');
  await assert.rejects(checkTrust(options, env.authority), coded('TRUST_FRONTEND'));
  assert.notEqual((await reviewTrust(options, env.authority)).reviewId, review.reviewId);
  await writeFile(env.fake, evaluator);
  assert.equal((await checkTrust(options, env.authority)).approved, true);

  // The same file through a different evaluator path is a different grant.
  const other = join(env.directory, 'bin', 'other');
  await cp(env.fake, other);
  await env.machine({ cue: other });
  await assert.rejects(checkTrust(options, env.authority), coded('TRUST_FRONTEND'));

  // A YAML overlay with the same data carries no frontend row.
  await rm(join(env.tree, '.sbx'), { recursive: true });
  await env.file('sandbox.yaml', overlay);
  const plain = await reviewTrust(options, env.authority);
  assert.ok(!Object.hasOwn(plain, 'frontend') && !plain.capabilities.some(({ kind }) => kind === 'frontend'));
  // Its capabilities are the ones already approved, and no evaluator runs for it.
  assert.equal((await checkTrust(options, env.authority)).approved, true);
});

// The scan runs before the evaluator, so these cases need no real tool.
const refused: Record<Tool, Record<string, Refusal[]>> = {
  cue: {
    'sandbox.cue': [
      ['a tag', 'package x\nuser: string @tag(user,var=username)\n', 2],
      ['an embedded file', '@extern(embed)\npackage x\ndata: _ @embed(file=secret.json)\n', 1],
      ['a registry module', 'package x\nimport "github.com/cue-labs/examplemod@v0"\nv: examplemod\n', 2],
      ['a package that is no module of the tree',
        'package x\n\nimport (\n\t"strings"\n\tp "example.test/other/pkg"\n)\nv: p.v\n', 5],
      ['an import in a form the scan cannot read', 'package x\nimport #"example.test/other"#\n', 2],
      ['an attribute the scan cannot read', '@if("a)")\npackage x\nimport "example.test/other"\n', 1],
    ],
  },
  jsonnet: {
    'sandbox.jsonnet': [
      ['an absolute path', '{ a: importstr "/etc/hosts" }', 1],
      ['a path above the tree', "{\n  a: importstr '../../outside.txt',\n}", 2],
      ['a network address', "{ a: import 'https://example.test/lib.jsonnet' }", 1],
      ['binary import', '{ a: importbin "sandbox.jsonnet" }', 1],
      ['a link', '{ a: import "link.libsonnet" }', 1],
      ['an import after a string that looks like a comment', 'local s = "//";\nlocal t = @"\\";\n{ a: importstr "/etc/hosts" }', 3],
      ['an import after a text block', '{\n  a: |||\n    import "x"\n  |||,\n  b: importstr "/etc/hosts",\n}', 5],
      ['an escaped path', '{ a: import "\\u002fetc/hosts" }', 1],
      ['a computed path', '{ a: import "lib" + ".libsonnet" }', 1],
    ],
  },
  pkl: {
    'sandbox.pkl': [
      ['the platform module', 'import "pkl:platform"\nos = platform.current.operatingSystem.name\n', 1],
      ['the platform module in an imported module', 'import "lib/facts.pkl"\nos = facts.os\n', 1, 'lib/facts.pkl'],
    ],
  },
};

void test('the static scan refuses constructs that would leave the tree', async (t) => {
  for (const [type, files] of Object.entries(refused)) {
    for (const [name, cases] of Object.entries(files)) {
      for (const [label, source, line, file = name] of cases) {
        const env = await setup(t);
        await writeFile(join(env.directory, 'outside.txt'), secret);
        await symlink(join(env.directory, 'outside.txt'), join(env.tree, 'link.libsonnet'));
        await env.file('lib/facts.pkl', 'os = import("pkl:platform").current.operatingSystem.name\n');
        await env.file('cue.mod/module.cue', 'module: "orchard.test/sandbox"\nlanguage: version: "v0.9.0"\n');
        await env.file(name, source);
        await assert.rejects(compilePlan({ tree: env.tree, config: name }), (error: unknown) => {
          assert.ok(error instanceof DiscoveryError);
          coded('FRONTEND_ESCAPE', file)(error);
          assert.equal(error.location?.line, line, `${type}: ${label}`);
          return true;
        }, `${type}: ${label}`);
      }
    }
  }
});

void test('a CUE package reached through a link, or a vendored package directory, is refused', async (t) => {
  const env = await setup(t, { fixture: 'cue' });
  const outside = join(env.directory, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'leak.cue'), 'package lib\nleak: "outside"\n');
  await symlink(join(outside, 'leak.cue'), join(env.tree, 'lib', 'leak.cue'));
  await assert.rejects(compilePlan({ tree: env.tree }), coded('FRONTEND_ESCAPE', '.sbx/sandbox.cue'));
  await rm(join(env.tree, 'lib'), { recursive: true });
  await symlink(outside, join(env.tree, 'lib'));
  await assert.rejects(compilePlan({ tree: env.tree }), coded('FRONTEND_ESCAPE', '.sbx/sandbox.cue'));
  await rm(join(env.tree, 'lib'));
  await mkdir(join(env.tree, 'cue.mod', 'pkg'));
  await assert.rejects(compilePlan({ tree: env.tree }), coded('FRONTEND_ESCAPE', 'cue.mod/module.cue'));
});

// From here on the cases run the real evaluators.
const withTool = (type: Tool) => ({ skip: real[type] ? false : `set SBX_TEST_${type.toUpperCase()} to the ${type} binary` });

void test('the YAML fixture compiles', async (t) => {
  const env = await setup(t, { fixture: 'yaml', tools: [] });
  const plan = await compilePlan({ tree: env.tree });
  assert.deepEqual(plan.workloads.map(({ id, run }) => [id, run]), [['press', 'native'], ['scale', 'native']]);
});

for (const type of types) {
  void test(`the ${type} fixture renders to the same plan as the YAML fixture, byte for byte each time`, withTool(type), async (t) => {
    const yaml = await setup(t, { fixture: 'yaml', tools: [] });
    const expected = await compilePlan({ tree: yaml.tree });
    const env = await setup(t, { fixture: type, tools: [] });
    await env.machine({ [type]: present(real[type]) });
    const plan = await compilePlan({ tree: env.tree });
    assert.deepEqual(comparable(plan), comparable(expected));
    assert.ok(plan.frontend);
    assert.equal(plan.frontend.type, type);
    assert.equal(plan.frontend.tool.path, await realpath(present(real[type])));

    const { renderConfig } = await import('../src/frontends/index.ts');
    const render = () => renderConfig({ root: env.tree, path: join(env.tree, present(plan.overlay)), maxBytes: 512 * 1024 });
    const [first, second] = [await render(), await render()];
    assert.equal(first.text, second.text);
    assert.equal(first.source.renderedSha256, plan.frontend.renderedSha256);

    const report = await renderReport({ tree: env.tree });
    assert.deepEqual(report.config, (await renderReport({ tree: yaml.tree })).config);
    assert.match(present(report.source.tool?.version), /^\d+\.\d+\.\d+/);
  });
}

// What each evaluator is asked to do, and how sbx refuses it. FRONTEND_FAILED means the evaluator
// itself refused, under the flags and environment sbx gave it. FRONTEND_ESCAPE means the scan did.
const outsideFile = (env: Setup) => join(env.directory, 'outside.txt');
const confinement: Record<Tool, Confinement[]> = {
  cue: [
    ['an environment variable',
      () => 'import "tool/os"\nv: (os.Getenv & {SBX_PLANTED_SECRET: string}).SBX_PLANTED_SECRET\n', 'FRONTEND_FAILED'],
    ['an injected system variable', () => 'user: string @tag(user,var=username)\n', 'FRONTEND_ESCAPE'],
    ['the clock', () => 'now: string @tag(now,var=now)\n', 'FRONTEND_ESCAPE'],
    ['a random number', () => 'r: int @tag(r,var=rand,type=int)\n', 'FRONTEND_ESCAPE'],
    ['a file outside the tree', () => '@extern(embed)\npackage x\nv: _ @embed(file=../outside.txt,type=text)\n', 'FRONTEND_ESCAPE'],
    ['a network module', () => 'import "github.com/cue-labs/examplemod@v0"\nv: examplemod\n', 'FRONTEND_ESCAPE'],
    ['a program', () => 'import "tool/exec"\nv: (exec.Run & {cmd: ["id"], stdout: string}).stdout\n', 'FRONTEND_FAILED'],
    ['a file through the CLI tool package',
      (env) => `import "tool/file"\nv: (file.Read & {filename: "${outsideFile(env)}"}).contents\n`, 'FRONTEND_FAILED'],
    ['the network through the CLI tool package',
      () => 'import "tool/http"\nv: (http.Get & {url: "http://127.0.0.1:9/"}).response.body\n', 'FRONTEND_FAILED'],
  ],
  jsonnet: [
    ['an environment variable', () => "{ v: std.extVar('SBX_PLANTED_SECRET') }", 'FRONTEND_FAILED'],
    ['a file outside the tree', (env) => `{ v: importstr '${outsideFile(env)}' }`, 'FRONTEND_ESCAPE'],
    ['a file above the tree', () => "{ v: importstr '../outside.txt' }", 'FRONTEND_ESCAPE'],
    ['a network import', () => "{ v: import 'https://example.test/lib.libsonnet' }", 'FRONTEND_ESCAPE'],
    ['a program', () => "{ v: std.native('exec')('id') }", 'FRONTEND_FAILED'],
  ],
  pkl: [
    ['an environment variable', () => 'v = read("env:SBX_PLANTED_SECRET")\n', 'FRONTEND_FAILED'],
    ['an optional environment variable', () => 'v = read?("env:SBX_PLANTED_SECRET") ?? "unset"\n', 'FRONTEND_FAILED'],
    ['a system property', () => 'v = read("prop:user.home")\n', 'FRONTEND_FAILED'],
    ['a file outside the tree', (env) => `v = read("file://${outsideFile(env)}").text\n`, 'FRONTEND_FAILED'],
    ['a file above the tree', () => 'v = read("../outside.txt").text\n', 'FRONTEND_FAILED'],
    ['a file behind a link', () => 'v = read("link.txt").text\n', 'FRONTEND_FAILED'],
    ['a module outside the tree', (env) => `v = import("${join(env.directory, 'outside.pkl')}").v\n`, 'FRONTEND_FAILED'],
    ['a network import', () => 'v = import("https://example.test/lib.pkl").v\n', 'FRONTEND_FAILED'],
    ['a package download',
      () => 'v = import("package://pkg.pkl-lang.org/pkl-pantry/pkl.toml@1.0.0#/toml.pkl").Renderer\n', 'FRONTEND_FAILED'],
    ['the machine facts', () => 'v = import("pkl:platform").current.operatingSystem.name\n', 'FRONTEND_ESCAPE'],
    ['another output format', () => 'v = 1\noutput { renderer = new YamlRenderer {} }\n', 'FRONTEND_OUTPUT'],
  ],
};

for (const type of types) {
  const title = `${type} evaluation cannot read the environment, the clock, the network or files outside the tree`;
  void test(title, withTool(type), async (t) => {
    const extension = frontends.get(type).extensions[0];
    for (const [label, source, code] of confinement[type]) {
      const env = await setup(t, { tools: [] });
      await env.machine({ [type]: present(real[type]) });
      await writeFile(outsideFile(env), secret);
      await writeFile(join(env.directory, 'outside.pkl'), `v = "${secret}"\n`);
      await symlink(outsideFile(env), join(env.tree, 'link.txt'));
      await env.file(`sandbox${extension}`, source(env));
      const result = await cli('config', 'render', '--tree', env.tree, '--config', `sandbox${extension}`);
      assert.equal(result.error?.code, code, `${type}: ${label}: ${JSON.stringify(result)}`);
      assert.equal(result.exitCode, 2);
      assert.ok(!JSON.stringify(result).includes(secret), `${type}: ${label} leaked`);
    }
    // A read inside the tree still works, so the refusals above are not a broken setup.
    const env = await setup(t, { tools: [] });
    await env.machine({ [type]: present(real[type]) });
    await env.file('note.txt', 'inside');
    await env.file(`sandbox${extension}`, {
      cue: 'import "strings"\nv: strings.ToUpper("inside")\n',
      jsonnet: "{ v: importstr 'note.txt' }",
      pkl: 'v = read("note.txt").text\n',
    }[type]);
    const { config } = await renderReport({ tree: env.tree, config: `sandbox${extension}` });
    assert.equal(textField(present(config), 'v').toLowerCase(), 'inside');
  });
}
