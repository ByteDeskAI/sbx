import type { Draft } from '../src/detect/facts.ts';
import type { Input } from '../src/detect/port.ts';
import type { Content } from '../src/detect/text.ts';
import type { Report, Request } from '../src/detect/contracts.ts';
import type { Kind, Fields, Tier } from '../src/detect/facts.ts';
import { json, field, present, textField, listField } from './json.mts';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commands, dispatch } from '../src/commands/index.ts';
import { fact, isFact, isReport, kinds, redact, tiers } from '../src/detect/facts.ts';
import { isIgnored, matcher, parseIgnore } from '../src/detect/ignore.ts';
import { createDetectorRegistry, defaultLimits, detect, detectors, mergeFacts } from '../src/detect/index.ts';
import { secretReason, templateKeys } from '../src/detect/scan.ts';
import { parseToml } from '../src/detect/text.ts';
import { readInventory } from '../src/inventory.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const fixtures = join(project, 'test', 'fixtures', 'detect');

async function temporary(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sbx-detect-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// Builds a tree from `{ path: text }`. Dotenv files and .gitignore files can't live under
// test/fixtures, because this repository's own Git rules would apply to them.
async function treeOf(t: TestContext, files: Record<string, string | Buffer>, base?: string) {
  const tree = await temporary(t);
  if (base) await cp(join(fixtures, base), tree, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(tree, path)), { recursive: true });
    await writeFile(join(tree, path), text);
  }
  return tree;
}

async function run(...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await dispatch(commands, argv, { launcher: bin, out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
  return { exitCode, stdout, error: stderr.length ? {code: textField(json(present(stderr[0])), 'error', 'code')} : undefined };
}

const findFact = (report: Pick<Report, 'facts'>, kind: Kind, subject: Fields) => report.facts.find((item) => item.kind === kind &&
  Object.entries(subject).every(([name, value]) => Object.entries(item).some(([key, fieldValue]) => name === key && fieldValue === value)));
const pick = (...args: Parameters<typeof findFact>) => present(findFact(...args));
const at = (detector: string, file: string, line: number, quote?: string) => ({ detector, file, line, ...(quote ? { quote } : {}) });
const raw = <K extends Kind>(kind: K, fields: Parameters<typeof fact<K>>[1], tier: Tier, detector: string, file: string, line = 1) => ({ ...fact(kind, fields, { path: file }, line), tier, detector });

void test('the worked example gives the facts in the design table from a repo with no Compose file', async (t) => {
  const tree = await treeOf(t, {
    '.env.example': 'DATABASE_URL=invented-template-value\nREDIS_URL=\nSTRIPE_SECRET_KEY=\n',
  }, 'worked');
  const report = await detect({ tree });
  assert.equal(report.version, 1);
  assert.deepEqual(report.tree, { root: tree, kind: 'directory' });
  assert.deepEqual(report.decisions, []);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.limits, { ...defaultLimits, hit: [] });
  // The env template is read only with --env-templates.
  assert.deepEqual(report.skipped, { 'env-template': 1 });

  // web: configured, package.json line 6.
  assert.deepEqual(pick(report, 'start-command', { workload: 'web' }), {
    kind: 'start-command', workload: 'web', command: 'npm run dev', tier: 'configured',
    evidence: [at('package-manifests', 'package.json', 6, '"dev": "next dev"')], overridden: [],
  });
  assert.deepEqual(pick(report, 'workload', { workload: 'web' }), {
    kind: 'workload', workload: 'web', path: '.', tier: 'configured', evidence: [at('package-manifests', 'package.json', 6)], overridden: [],
  });
  // postgres: declared, ci.yml line 14. It agrees with `pg`.
  assert.deepEqual(pick(report, 'service-need', { service: 'postgres' }), {
    kind: 'service-need', service: 'postgres', version: '16', image: 'postgres:16', tier: 'declared',
    evidence: [at('github-actions-services', '.github/workflows/ci.yml', 14, 'image: postgres:16')],
    overridden: [
      { tier: 'configured', detector: 'migrations', agrees: true,
        source: { file: 'prisma/schema.prisma', line: 2, quote: 'provider = "postgresql"' } },
      { tier: 'inferred', detector: 'lockfile-hints', source: { file: 'package-lock.json', line: 15, quote: 'pg' }, agrees: true },
      { tier: 'inferred', detector: 'package-manifests', agrees: true,
        source: { file: 'package.json', line: 13, quote: '"pg" in dependencies' } },
    ],
  });
  // redis: declared, ci.yml line 20. It agrees with `ioredis`.
  const redis = pick(report, 'service-need', { service: 'redis' });
  assert.deepEqual([redis.version, redis.image, redis.tier, redis.evidence], [
    '7', 'redis:7', 'declared', [at('github-actions-services', '.github/workflows/ci.yml', 20, 'image: redis:7')],
  ]);
  assert.deepEqual(redis.overridden.map(({ source, agrees }) => [source.file, source.quote, agrees]), [
    ['package-lock.json', 'ioredis', true], ['package.json', '"ioredis" in dependencies', true],
  ]);

  assert.deepEqual(report.facts.map(({ kind, tier, evidence, overridden, review, ...subject }) => [kind, tier, subject]), [
    ['workload', 'configured', { workload: 'web', path: '.' }],
    ['start-command', 'configured', { workload: 'web', command: 'npm run dev' }],
    ['test-command', 'configured', { workload: 'web', command: 'npm run test' }],
    ['build-command', 'configured', { workload: 'web', command: 'npm run build' }],
    ['port', 'declared', { workload: 'postgres', port: 5432 }],
    ['port', 'declared', { workload: 'redis', port: 6379 }],
    ['runtime-version', 'configured', { runtime: 'node', version: '20' }],
    ['service-need', 'declared', { service: 'postgres', version: '16', image: 'postgres:16' }],
    ['service-need', 'declared', { service: 'redis', version: '7', image: 'redis:7' }],
    ['environment-key', 'declared', { key: 'POSTGRES_PASSWORD', workload: 'postgres' }],
    ['migration-job', 'configured', { job: 'migrate', command: 'npx prisma migrate deploy' }],
    ['package-manager', 'inferred', { ecosystem: 'node', manager: 'npm' }],
    ['framework', 'configured', { framework: 'next' }],
    ['framework', 'configured', { framework: 'prisma' }],
  ]);
  // migrate: configured, from the prisma/migrations folder.
  assert.deepEqual(pick(report, 'migration-job', { job: 'migrate' }).evidence, [at('migrations', 'prisma/migrations/0001_init/migration.sql', 1)]);
  // Node 20: .nvmrc and the CI setup step agree, so they share one result.
  assert.deepEqual(pick(report, 'runtime-version', { runtime: 'node' }).evidence.map(({ file, line, quote }) => [file, line, quote]), [
    ['.github/workflows/ci.yml', 10, 'node-version: 20'], ['.nvmrc', 1, '20'], ['package.json', 1, undefined],
  ]);
  // An inferred fact is marked for review. A key is a name only.
  assert.equal(pick(report, 'package-manager', { ecosystem: 'node' }).review, true);
  assert.equal(pick(report, 'service-need', { service: 'postgres' }).review, undefined);
  assert.doesNotMatch(JSON.stringify(report), /invented/);
  assert.ok(isReport(report));

  const printed = await run('detect', '--tree', tree);
  assert.equal(printed.exitCode, 0);
  assert.deepEqual(json(present(printed.stdout[0])), report);

  // With --env-templates the table is complete: each key of .env.example is an inferred fact.
  const full = await detect({ tree, envTemplates: true });
  assert.deepEqual(full.skipped, {});
  const key = (name: string, line: number) => ({
    kind: 'environment-key', key: name, workload: 'web', tier: 'inferred', review: true,
    evidence: [at('env-templates', '.env.example', line, name)], overridden: [],
  });
  assert.deepEqual(full.facts.filter(({ kind, tier }) => kind === 'environment-key' && tier === 'inferred'),
    [key('DATABASE_URL', 1), key('REDIS_URL', 2), key('STRIPE_SECRET_KEY', 3)]);
  assert.deepEqual(full.facts.filter(({ kind, tier }) => kind !== 'environment-key' || tier !== 'inferred'), report.facts);
  assert.deepEqual([full.decisions, full.warnings], [[], []]);
  assert.doesNotMatch(JSON.stringify(full), /invented/);
  const opted = await run('detect', '--tree', tree, '--env-templates');
  assert.equal(opted.exitCode, 0);
  assert.deepEqual(json(present(opted.stdout[0])), full);
});

void test('a higher tier wins and keeps the lower facts, with their evidence, as overridden', () => {
  const facts = [
    raw('service-need', { service: 'postgres' }, 'inferred', 'lockfile-hints', 'package-lock.json', 9),
    raw('service-need', { service: 'postgres', version: '15' }, 'configured', 'package-manifests', 'schema.prisma', 2),
    raw('service-need', { service: 'postgres', version: '16', image: 'postgres:16' }, 'declared', 'compose', 'compose.yaml', 3),
    raw('service-need', { service: 'postgres', version: '16' }, 'declared', 'github-actions-services', 'ci.yml', 14),
    raw('start-command', { workload: 'web', command: 'bin/guess' }, 'suggested', 'docs', 'README.md', 30),
  ];
  const { facts: [command, postgres], decisions } = mergeFacts(facts);
  assert.deepEqual(decisions, []);
  // Two declared facts agree, so they share one result and both stay as evidence.
  assert.deepEqual(postgres, {
    kind: 'service-need', service: 'postgres', version: '16', image: 'postgres:16', tier: 'declared',
    evidence: [at('github-actions-services', 'ci.yml', 14), at('compose', 'compose.yaml', 3)],
    overridden: [
      { tier: 'configured', detector: 'package-manifests', source: { file: 'schema.prisma', line: 2 }, agrees: false, version: '15' },
      { tier: 'inferred', detector: 'lockfile-hints', source: { file: 'package-lock.json', line: 9 }, agrees: true },
    ],
  });
  assert.ok(command);
  assert.deepEqual([command.tier, command.review, command.command], ['suggested', true, 'bin/guess']);
  for (const [index, tier] of tiers.slice(0, 3).entries()) {
    const kept = mergeFacts(facts.filter((item) => item.kind === 'service-need' && tiers.indexOf(item.tier) >= index)).facts[0];
    assert.ok(kept);
    assert.deepEqual([kept.tier, kept.overridden.length], [tier, 2 - index]);
  }
  // The result depends on the set of facts, never on their order.
  assert.deepEqual(mergeFacts([...facts].reverse()), mergeFacts(facts));
  assert.deepEqual(mergeFacts([3, 0, 4, 2, 1].map(i => present(facts[i]))), mergeFacts(facts));
});

void test('a same-tier disagreement becomes a DETECT_CONFLICT decision and never a silent choice', async (t) => {
  const service = (image: string) => `jobs:\n  test:\n    services:\n      db:\n        image: ${image}\n`;
  const tree = await treeOf(t, {
    '.github/workflows/a.yml': service('postgres:15'),
    '.github/workflows/b.yaml': service('postgres:16'),
    '.github/workflows/c.yml': service('docker.io/library/postgres:16'),
    'package.json': JSON.stringify({ dependencies: { pg: '8' } }),
  });
  const report = await detect({ tree });
  const candidate = (file: string, image: string) => at('github-actions-services', `.github/workflows/${file}`, 5, `image: ${image}`);
  assert.deepEqual(report.decisions, [{
    code: 'DETECT_CONFLICT', kind: 'service-need', service: 'postgres', tier: 'declared', fields: ['version', 'image'],
    message: 'Two declared sources disagree about the version and image of service-need "postgres". Choose one.',
    candidates: [
      { version: '15', image: 'postgres:15', evidence: [candidate('a.yml', 'postgres:15')] },
      { version: '16', image: 'docker.io/library/postgres:16', evidence: [candidate('c.yml', 'docker.io/library/postgres:16')] },
      { version: '16', image: 'postgres:16', evidence: [candidate('b.yaml', 'postgres:16')] },
    ],
  }]);
  // The fact stays, with the disputed fields open and every source listed.
  const fact = pick(report, 'service-need', { service: 'postgres' });
  assert.deepEqual([fact.tier, fact.conflicts, fact.version, fact.image], ['declared', ['version', 'image'], undefined, undefined]);
  assert.equal(fact.evidence.length, 3);
  assert.deepEqual(fact.overridden.map(({ tier, agrees }) => [tier, agrees]), [['inferred', true]]);

  // A decision is a result. The whole report is printed and the command exits 1.
  const printed = await run('detect', '--tree', tree);
  assert.equal(printed.exitCode, 1);
  assert.equal(printed.error, undefined);
  assert.deepEqual(json(present(printed.stdout[0])), report);

  // Facts that differ only in one field leave only that field open.
  const { facts: [merged], decisions: [decision] } = mergeFacts([
    raw('service-need', { service: 'redis', version: '7', image: 'redis:7' }, 'declared', 'compose', 'compose.yaml'),
    raw('service-need', { service: 'redis', version: '7', image: 'redis:7-alpine' }, 'declared', 'dev-containers', 'x.json'),
    raw('service-need', { service: 'redis' }, 'declared', 'procfile', 'Procfile'),
  ]);
  assert.ok(merged && decision);
  assert.deepEqual([merged.version, merged.conflicts, decision.fields], ['7', ['image'], ['image']]);
  assert.deepEqual(decision.candidates.map(({ image }) => image), ['redis:7', 'redis:7-alpine']);
});

void test('each detector reads its files and reports facts at its own tier', async () => {
  const report = await detect({ tree: join(fixtures, 'polyglot') });
  assert.deepEqual(report.decisions, []);
  assert.deepEqual(report.warnings, []);
  const rows = report.facts.map(({ kind, tier, evidence, overridden, review, conflicts, ...subject }) => [
    kind, tier, subject, evidence.map(({ detector, file, line }) => `${detector} ${file}:${line}`),
    overridden.map(({ detector, source, agrees }) => `${detector} ${source.file}:${source.line} ${agrees}`),
  ]);
  const has = (...row: unknown[]) => assert.ok(rows.some((candidate) => {
    try { assert.deepEqual(candidate, [...row, ...[[], []].slice(row.length - 3)]); return true; } catch { return false; }
  }), JSON.stringify(row));

  // Dev containers: image, features, ports, the linked Compose file, a setup command, key names.
  const image = 'mcr.microsoft.com/devcontainers/javascript-node:1-20-bookworm';
  has('workload', 'declared', { workload: 'web', image, path: '.' },
    ['dev-containers .devcontainer/devcontainer.json:4', 'procfile Procfile:2']);
  has('runtime-version', 'declared', { runtime: 'node', version: '20' }, ['dev-containers .devcontainer/devcontainer.json:4']);
  has('runtime-version', 'declared', { runtime: 'python', version: '3.12' }, ['dev-containers .devcontainer/devcontainer.json:6'], [
    'gitlab-ci-services .gitlab-ci.yml:1 true', 'package-manifests services/ledger/pyproject.toml:3 true',
    'package-manifests services/ledger/requirements.txt:1 true',
  ]);
  has('port', 'declared', { workload: 'web', port: 4310 }, ['dev-containers .devcontainer/devcontainer.json:9']);
  has('port', 'declared', { workload: 'cache', port: 6379 }, ['dev-containers .devcontainer/devcontainer.json:9', 'compose compose.yaml:4']);
  has('compose-file', 'declared', { path: 'compose.yaml' }, ['dev-containers .devcontainer/devcontainer.json:10']);
  has('setup-command', 'declared', { workload: 'web', command: 'SETUP_TOKEN=[redacted] npm install' },
    ['dev-containers .devcontainer/devcontainer.json:11']);
  has('environment-key', 'declared', { key: 'LEDGER_URL', workload: 'web' }, ['dev-containers .devcontainer/devcontainer.json:13']);

  // Compose, through the reader that inventory uses.
  has('workload', 'declared', { workload: 'cache', image: 'redis:7' }, ['compose compose.yaml:2']);
  has('workload', 'declared', { workload: 'ledger', build: './services/ledger' }, ['compose compose.yaml:7']);
  has('start-command', 'declared', { workload: 'ledger', command: 'python -m ledger' }, ['compose compose.yaml:7']);
  has('environment-key', 'declared', { key: 'CACHE_MODE', workload: 'cache' }, ['compose compose.yaml:6']);

  // CI service containers. The recipe registry names the service.
  has('service-need', 'declared', { service: 'redis', version: '7', image: 'redis:7' },
    ['gitlab-ci-services .gitlab-ci.yml:5', 'compose compose.yaml:2'], [
      'package-manifests services/atlas/Gemfile:5 true', 'lockfile-hints services/courier/go.sum:2 true',
      'package-manifests services/ledger/requirements.txt:3 true', 'package-manifests services/quill/Cargo.toml:7 true',
    ]);
  has('service-need', 'declared', { service: 'mysql', version: '8.4', image: 'mysql:8.4' }, ['gitlab-ci-services .gitlab-ci.yml:8'],
    ['lockfile-hints services/ledger/poetry.lock:6 true']);
  has('environment-key', 'declared', { key: 'LEDGER_TOKEN' }, ['gitlab-ci-services .gitlab-ci.yml:3']);

  // Procfile: process types, and a port for web.
  has('start-command', 'declared', { workload: 'web', command: 'LEDGER_KEY=[redacted] gunicorn ledger.wsgi' }, ['procfile Procfile:2']);
  has('start-command', 'declared', { workload: 'worker', command: 'python -m ledger.worker' }, ['procfile Procfile:3']);
  has('port', 'declared', { workload: 'web', env: 'PORT' }, ['procfile Procfile:2']);

  // Package manifests: runtimes, frameworks and package managers are configured.
  has('runtime-version', 'configured', { runtime: 'go', version: '1.22' }, ['package-manifests services/courier/go.mod:3']);
  has('runtime-version', 'configured', { runtime: 'ruby', version: '3.3.1' }, ['package-manifests services/atlas/Gemfile:2']);
  has('runtime-version', 'configured', { runtime: 'rust', version: '1.78' }, ['package-manifests services/quill/Cargo.toml:3']);
  for (const [framework, source] of [['axum', 'services/quill/Cargo.toml:6'], ['django', 'services/ledger/pyproject.toml:5'],
    ['flask', 'services/ledger/requirements.txt:2'], ['gin', 'services/courier/go.mod:6'], ['rails', 'services/atlas/Gemfile:3']]) {
    has('framework', 'configured', { framework }, [`package-manifests ${source}`]);
  }
  has('package-manager', 'configured', { ecosystem: 'python', manager: 'poetry' }, ['package-manifests services/ledger/pyproject.toml:9'],
    ['lockfile-hints services/ledger/poetry.lock:1 true']);

  // Client libraries in manifests and lockfiles are inferred service needs.
  has('service-need', 'inferred', { service: 'postgres' }, [
    'package-manifests services/atlas/Gemfile:4', 'lockfile-hints services/atlas/Gemfile.lock:5',
    'package-manifests services/courier/go.mod:7', 'lockfile-hints services/courier/go.sum:1',
    'package-manifests services/ledger/pyproject.toml:6', 'package-manifests services/quill/Cargo.toml:9',
  ]);
  has('service-need', 'inferred', { service: 'kafka' },
    ['package-manifests services/courier/go.mod:10', 'lockfile-hints services/quill/Cargo.lock:2']);
  has('service-need', 'inferred', { service: 'mongo' }, ['lockfile-hints services/atlas/Gemfile.lock:4']);
  const lockfiles = [['go', 'go', 'courier/go.sum'], ['ruby', 'bundler', 'atlas/Gemfile.lock'], ['rust', 'cargo', 'quill/Cargo.lock']];
  for (const [ecosystem, manager, file] of lockfiles) {
    has('package-manager', 'inferred', { ecosystem, manager }, [`lockfile-hints services/${file}:1`]);
  }
  assert.equal(rows.length, 34);
  assert.ok(report.facts.filter(({ tier }) => tier === 'inferred').every(({ review }) => review === true));
  assert.doesNotMatch(JSON.stringify(report), /invented/);
});

void test('Node manifests and lockfiles give scripts, engines, the package manager and client libraries', async (t) => {
  const tree = await treeOf(t, {
    'package.json': JSON.stringify({
      packageManager: 'pnpm@9.1.0+sha512.invented', engines: { node: '>=20' },
      scripts: { start: 'API_TOKEN=invented-script-value express-serve', test: 'echo "Error: no test specified" && exit 1' },
      dependencies: { express: '4', mysql2: '3', '@aws-sdk/client-s3': '3' },
    }, null, 2),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\npackages:\n  '@aws-sdk/client-s3@3.600.0':\n    resolution: {}\n  /kafkajs/2.2.4:\n    dev: false\n",
    'yarn.lock': '"mongoose@^8.0.0", "mongoose@^8.1":\n  version "8.4.0"\namqplib@^0.10:\n  version "0.10.4"\n',
    'bun.lock': '{\n  "packages": {\n    "memjs": ["memjs@1.3.2", {}],\n  }\n}\n',
    'bun.lockb': '\u0000\u0001binary',
  });
  const report = await detect({ tree });
  const manager = pick(report, 'package-manager', { ecosystem: 'node' });
  assert.deepEqual([manager.manager, manager.version, manager.tier, manager.conflicts], ['pnpm', '9.1.0', 'configured', undefined]);
  // Lockfiles disagree with each other, but a configured fact outranks them all.
  assert.deepEqual(manager.overridden.map(({ source, manager: name, agrees }) => [source.file, name, agrees]), [
    ['bun.lock', 'bun', false], ['bun.lockb', 'bun', false], ['pnpm-lock.yaml', 'pnpm', true], ['yarn.lock', 'yarn', false],
  ]);
  assert.deepEqual(report.decisions, []);
  const start = pick(report, 'start-command', { workload: 'web' });
  assert.deepEqual([start.command, present(start.evidence[0]).quote], ['pnpm run start', '"start": "API_TOKEN=[redacted] express-serve"']);
  assert.equal(findFact(report, 'test-command', { workload: 'web' }), undefined);
  // A range is not a version, so the runtime is reported without one.
  const node = pick(report, 'runtime-version', { runtime: 'node' });
  assert.deepEqual([node.version, present(node.evidence[0]).quote], [undefined, '"node": ">=20"']);
  assert.deepEqual(report.facts.filter(({ kind }) => kind === 'service-need').map(({ service, tier, evidence }) =>
    [service, tier, evidence.map(({ file, line }) => `${file}:${line}`)]), [
    ['kafka', 'inferred', ['pnpm-lock.yaml:5']], ['memcached', 'inferred', ['bun.lock:3']], ['mongo', 'inferred', ['yarn.lock:1']],
    ['mysql', 'inferred', ['package.json:12']], ['rabbitmq', 'inferred', ['yarn.lock:3']],
    ['s3', 'inferred', ['package.json:13', 'pnpm-lock.yaml:3']],
  ]);
  assert.doesNotMatch(JSON.stringify(report), /invented/);
});

void test('a broken file yields a located warning and the other files still count', async (t) => {
  const tree = await treeOf(t, {
    'package.json': '{\n  "scripts": {\n    "dev": "next dev",,\n  }\n}\n',
    'services/api/package.json': '["not", "an", "object"]',
    'services/jobs/package.json': JSON.stringify({ scripts: 'none', dependencies: ['pg'], engines: 7, packageManager: 3 }),
    '.devcontainer/devcontainer.json': '{ "image": "node:20", // unterminated\n',
    '.github/workflows/ci.yml': 'jobs:\n  test:\n    services:\n      db: { image: postgres:16\n',
    '.github/workflows/odd.yml': 'jobs: [1, 2]\n',
    '.github/workflows/tagged.yml': 'jobs:\n  test:\n    services:\n      db:\n        image: !secret postgres:16\n',
    '.gitlab-ci.yml': 'services: {a: 1\n',
    '.sbx/recipes/broken.yaml': 'apiVersion: recipe/v0\n',
    'compose.yaml': 'services:\n  web:\n    command: [serve]\n',
    'pyproject.toml': '[project]\ndependencies = [\n  "django",\n',
    'Cargo.toml': '[package]\nthis is not toml\n',
    Procfile: 'web: bin/serve\nnot a process line\n: empty\nworker: bin/work\n',
    'poetry.lock': '\u0000\u0001\u0002 not a lockfile',
    'go.mod': 'garbage\n',
    Gemfile: 'eval(File.read("secrets.rb"))\n',
    'requirements.txt': '!!!\n',
  });
  const report = await detect({ tree });
  assert.deepEqual(report.warnings.map(({ code, detector, file, line }) => [file, line, detector, code]), [
    ['.devcontainer/devcontainer.json', 2, 'dev-containers', 'DETECT_INVALID_FILE'],
    ['.github/workflows/ci.yml', 5, 'github-actions-services', 'INVALID_YAML'],
    ['.github/workflows/tagged.yml', 5, 'github-actions-services', 'INVALID_YAML'],
    ['.gitlab-ci.yml', 2, 'gitlab-ci-services', 'INVALID_YAML'],
    // A broken repo recipe falls back to the built-in recipes.
    ['.sbx/recipes/broken.yaml', 1, undefined, 'RECIPE_INVALID'],
    ['Cargo.toml', 2, 'package-manifests', 'DETECT_INVALID_FILE'],
    ['Procfile', 2, 'procfile', 'DETECT_INVALID_FILE'],
    ['Procfile', 3, 'procfile', 'DETECT_INVALID_FILE'],
    ['compose.yaml', 2, 'compose', 'INVALID_COMPOSE'],
    ['package.json', 3, 'package-manifests', 'DETECT_INVALID_FILE'],
    ['pyproject.toml', 2, 'package-manifests', 'DETECT_INVALID_FILE'],
    ['services/api/package.json', 1, 'package-manifests', 'DETECT_INVALID_FILE'],
  ]);
  // A warning never quotes a value from the file it is about.
  assert.ok(report.warnings.every(({ message }) => !/next dev|postgres|serve|django/.test(message)));
  assert.deepEqual(report.facts.filter(({ kind }) => kind === 'start-command').map(({ workload, command }) => [workload, command]), [
    ['web', 'bin/serve'], ['worker', 'bin/work'],
  ]);
  assert.deepEqual(pick(report, 'package-manager', { ecosystem: 'python' }).manager, 'poetry');
  assert.deepEqual(report.facts.filter(({ kind }) => kind === 'runtime-version').map(({ runtime, version }) => [runtime, version]), [
    ['go', undefined], ['node', undefined], ['python', undefined], ['ruby', undefined],
  ]);
  assert.equal((await run('detect', '--tree', tree)).exitCode, 0);
});

void test('the TOML subset reads tables, strings and string arrays and rejects the rest with a line', () => {
  const text = '# c\n[a.b]\nname = "v" # c\nlist = ["x,y", \'z\']\nmany = [\n  "one",\n  "two", # c\n]\nflag = true\n[[c]]\n"k" = \'w\'\n';
  const plain = ({ table, key, value, raw: rest }: ReturnType<typeof parseToml>[number]) => [table, key, Array.isArray(value) ? value.map((item) => item.value) : value ?? rest];
  assert.deepEqual(parseToml({ path: 'x.toml', text }).map(plain), [
    ['a.b', undefined, undefined], ['a.b', 'name', 'v'], ['a.b', 'list', ['x,y', 'z']], ['a.b', 'many', ['one', 'two']],
    ['a.b', 'flag', 'true'], ['c', undefined, undefined], ['c', 'k', 'w'],
  ]);
  for (const [text, line] of [['a = "open\n', 1], ['[t]\nb =\n', 2], ['x = [\n"a",\n', 1], ['plain words\n', 1]] as const) {
    assert.throws(() => parseToml({ path: 'x.toml', text }), { code: 'DETECT_INVALID_FILE', location: { file: 'x.toml', line, column: 1 } });
  }
});

void test('scan limits are reported as DETECT_LIMIT and the report is still printed', async (t) => {
  const tree = await treeOf(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'next dev' }, dependencies: { next: '1', pg: '1', ioredis: '1' } }),
    'package-lock.json': `{\n  "packages": {\n    "node_modules/pg": {},\n${'    "node_modules/filler": {},\n'.repeat(40)}    "node_modules/kafkajs": {}\n  }\n}\n`,
    'a/b/c/Procfile': 'web: bin/deep\n',
    Procfile: 'web: bin/serve\n',
  });
  const hits = async (limits: NonNullable<Request['limits']>) => (await detect({ tree, limits })).limits.hit.map(({ code, limit, file }) => [code, limit, file]);
  assert.deepEqual(await hits({}), []);
  assert.deepEqual(await hits({ maxEntries: 2 }), [['DETECT_LIMIT', 'maxEntries', undefined]]);
  assert.deepEqual(await hits({ maxFacts: 3 }), [['DETECT_LIMIT', 'maxFacts', undefined]]);
  assert.deepEqual(await hits({ maxFileBytes: 16 }), [['DETECT_LIMIT', 'maxFileBytes', 'package.json']]);
  assert.deepEqual(await hits({ maxTotalBytes: 40 }), [['DETECT_LIMIT', 'maxTotalBytes', undefined]]);
  assert.deepEqual(await hits({ maxDepth: 2 }), [['DETECT_LIMIT', 'maxDepth', undefined]]);
  assert.deepEqual(await hits({ maxMilliseconds: 0 }), [['DETECT_LIMIT', 'maxMilliseconds', undefined]]);

  const deep = await detect({ tree, limits: { maxDepth: 2 } });
  assert.deepEqual(deep.skipped, { depth: 1 });
  assert.equal(findFact(deep, 'start-command', { workload: 'a-b-c-web' }), undefined);
  assert.equal((await detect({ tree, limits: { maxFacts: 3 } })).facts.reduce((count, item) => count + item.evidence.length, 0), 3);
  const large = await detect({ tree, limits: { maxFileBytes: 16 } });
  assert.deepEqual(large.skipped, { 'too-large': 1 });
  assert.equal(findFact(large, 'framework', { framework: 'next' }), undefined);

  // A lockfile is read up to a fixed prefix and never skipped for its size.
  const prefix = await detect({ tree, limits: { maxPrefixBytes: 120 } });
  assert.deepEqual(prefix.limits.hit, []);
  const services = (report: Report) => report.facts.filter(({ kind }) => kind === 'service-need')
    .flatMap(({ service, evidence, overridden }) => [...evidence, ...overridden.map(({ source }) => source)]
      .filter(({ file }) => file === 'package-lock.json').map(() => service));
  assert.deepEqual(services(prefix), ['postgres']);
  assert.deepEqual(services(await detect({ tree })), ['kafka', 'postgres']);

  // A .gitignore too large to read whole stops the scan, because its rules decide what is safe to open.
  await writeFile(join(tree, '.gitignore'), '# filler\n'.repeat(8000));
  const stopped = await detect({ tree });
  assert.deepEqual(stopped.limits.hit.map(({ limit, file }) => [limit, file]), [['maxFileBytes', '.gitignore']]);
  assert.deepEqual(stopped.facts, []);
  const printed = await run('detect', '--tree', tree);
  assert.equal(printed.exitCode, 1);
  assert.deepEqual(field(json(present(printed.stdout[0])), 'limits', 'hit', 0, 'code'), 'DETECT_LIMIT');
});

void test('the gitignore subset covers nested files, negation, folder patterns and double stars', () => {
  const rules = [
    ...parseIgnore('# comment\n\n*.log\n!keep.log\n/rooted.txt\nout/\ndocs/**/draft.md\n**/cache\nlogs/**\nfoo/*.tmp\n\\#literal\n\\!bang\nsp\\ \nq?.txt\n[ab].cfg\n[!c].ini\n'),
    ...parseIgnore('*.gen\n!keep.gen\n/local.txt\n!important.log\n', 'pkg/api'),
  ];
  const ignored = (path: string, directory = false) => isIgnored(rules, path, directory);
  for (const path of ['a.log', 'deep/er/b.log', 'rooted.txt', 'docs/draft.md', 'docs/a/b/draft.md', 'logs/x', 'logs/a/b', 'foo/a.tmp',
    '#literal', '!bang', 'sp ', 'q1.txt', 'a.cfg', 'x/b.cfg', 'd.ini', 'pkg/api/x.gen', 'pkg/api/sub/y.gen', 'pkg/api/local.txt', 'pkg/api/a.log']) {
    assert.equal(ignored(path), true, path);
  }
  for (const path of ['keep.log', 'sub/keep.log', 'sub/rooted.txt', 'out', 'draft.md', 'foo/sub/a.tmp', 'a.tmp', 'q12.txt', 'c.cfg', 'c.ini',
    'x.gen', 'pkg/x.gen', 'pkg/api/keep.gen', 'pkg/api/sub/local.txt', 'local.txt', 'pkg/api/important.log', 'logs']) {
    assert.equal(ignored(path), false, path);
  }
  for (const path of ['out', 'src/out', 'cache', 'a/b/cache']) assert.equal(ignored(path, true), true, path);
  assert.equal(ignored('a/b/cache'), true);

  const wanted = matcher(['/compose.yaml', 'package.json', '/.github/workflows/*.yml']);
  assert.deepEqual(['compose.yaml', 'x/compose.yaml', 'package.json', 'a/b/package.json', '.github/workflows/ci.yml',
    '.github/workflows/sub/ci.yml', 'x/.github/workflows/ci.yml'].map(wanted), [true, false, true, true, true, false, false]);

  for (const name of ['.env', '.env.local', '.ENV.production', 'server.pem', 'tls.key', 'id_rsa', 'id_ed25519.pub', '.npmrc', '.netrc',
    'credentials', 'credentials.json', 'secrets.yaml', 'prod.tfvars', 'terraform.tfstate', '.pgpass', 'store.p12']) {
    assert.equal(secretReason(name), 'secret', name);
  }
  for (const name of ['.env.example', '.env.sample', '.env.template']) assert.equal(secretReason(name), 'env-template', name);
  for (const name of ['package.json', 'environment.ts', 'keyboard.js', 'Procfile', 'compose.yaml']) assert.equal(secretReason(name), null, name);
});

const guardSource = (forbidden: string[]) => `import fs from 'node:fs';
import child from 'node:child_process';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
const forbidden = ${JSON.stringify(forbidden)};
const touches = (path) => forbidden.some((entry) => String(path) === entry || String(path).startsWith(entry + '/'));
for (const owner of [fs, fs.promises]) {
  for (const method of ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream', 'realpath', 'realpathSync', 'lstat', 'lstatSync',
    'stat', 'statSync', 'access', 'accessSync', 'readdir', 'readdirSync', 'opendir', 'opendirSync', 'readlink', 'readlinkSync']) {
    const original = owner[method];
    if (!original) continue;
    owner[method] = function (path, ...args) {
      if (touches(path)) throw new Error('Secret tripwire touched: ' + path);
      return original.call(this, path, ...args);
    };
  }
}
function denyNetwork() { throw new Error('Network tripwire touched'); }
function denyChild() { throw new Error('Child process tripwire touched'); }
net.Socket.prototype.connect = denyNetwork;
net.Server.prototype.listen = denyNetwork;
tls.connect = denyNetwork;
dgram.createSocket = denyNetwork;
globalThis.fetch = denyNetwork;
for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[method] = denyChild;
syncBuiltinESMExports();
`;

void test('secret, ignored and linked files are never opened, and nothing spawns or uses the network', async (t) => {
  const sandbox = await temporary(t);
  const outside = join(sandbox, 'outside');
  await mkdir(outside);
  const marker = 'INVENTED_TOKEN=untouched\n';
  await writeFile(join(outside, 'tripwire.txt'), marker);
  await writeFile(join(outside, 'package.json'), JSON.stringify({ scripts: { dev: 'outside-tripwire' }, dependencies: { kafkajs: '2' } }));
  await writeFile(join(outside, 'Procfile'), 'web: outside-tripwire\n');
  const secret = '{"scripts":{"dev":"secret-tripwire"},"dependencies":{"mongodb":"6"}}';
  const tree = await treeOf(t, {
    '.gitignore': '# local files\n/generated/\n*.local.json\nprivate/**\n!private/keep\nProcfile.dev\n',
    'services/api/.gitignore': '/package.json\n',
    'package.json': JSON.stringify({ scripts: { dev: 'next dev', postinstall: 'node tripwire.js' }, dependencies: { pg: '8' } }),
    'tripwire.js': 'throw new Error("repo code ran");\n',
    'services/api/package.json': secret,
    'generated/package.json': secret,
    'private/package.json': secret,
    'node_modules/pg/package.json': secret,
    'vendor/bundle/Gemfile': 'gem "mongoid"\n',
    '.git/HEAD': '0000000000000000000000000000000000000000\n',
    'Procfile.dev': 'web: secret-tripwire\n',
    '.env': marker, '.env.production': marker, '.env.example': 'INVENTED_TOKEN=template-tripwire\n',
    '.npmrc': '//registry.invalid/:_authToken=invented\n', '.netrc': 'machine registry.invalid password invented\n',
    'deploy/server.pem': 'invented', 'deploy/tls.key': 'invented', 'deploy/id_rsa': 'invented', 'deploy/credentials.json': '{}',
    '.aws/credentials': 'invented', 'secrets/package.json': secret,
  });
  // Links are never followed, whether they point outside the tree or at a secret inside it.
  await symlink(join(outside, 'package.json'), join(tree, 'services', 'package.json'));
  await symlink(outside, join(tree, 'linked'));
  await symlink(join(outside, 'Procfile'), join(tree, 'Procfile'));
  await symlink(join(tree, '.env'), join(tree, 'pyproject.toml'));

  const forbidden = [outside, ...['.env', '.env.production', '.env.example', '.npmrc', '.netrc', 'deploy/server.pem', 'deploy/tls.key',
    'deploy/id_rsa', 'deploy/credentials.json', '.aws', 'secrets', 'generated', 'private/package.json', 'node_modules', 'vendor', 'Procfile.dev',
    'services/api/package.json', 'tripwire.js', 'pyproject.toml', 'Procfile', 'linked', 'services/package.json', '.git/objects',
  ].map((path) => join(tree, path))];
  const guard = join(sandbox, 'guard.mjs');
  await writeFile(guard, guardSource(forbidden));
  const result = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${project}`, `--allow-fs-read=${tree}`, `--allow-fs-read=${guard}`, '--import', guard,
    bin, 'detect', '--tree', tree,
  ], { cwd: tree, encoding: 'utf8', env: { INVENTED_TOKEN: 'ambient-tripwire' }, timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const report = json(result.stdout);
  assert.deepEqual(field(report, 'skipped'), { 'env-template': 1, folder: 3, gitignored: 4, secret: 10, symlink: 4 });
  assert.deepEqual(listField(report, 'facts').map(item => [field(item, 'kind'), [...new Set(listField(item, 'evidence').map(entry => field(entry, 'file')))]]), [
    ['workload', ['package.json']], ['start-command', ['package.json']], ['runtime-version', ['package.json']],
    ['service-need', ['package.json']],
  ]);
  assert.doesNotMatch(result.stdout, /tripwire|untouched|mongo|kafka|invented/i);
  assert.equal(await readFile(join(outside, 'tripwire.txt'), 'utf8'), marker);

  // The same run in this process gives the same report, so the guard changed nothing.
  assert.deepEqual(await detect({ tree }), report);
  // The guard itself works: it stops a read of a forbidden file.
  const probe = spawnSync(process.execPath, ['--import', guard, '-e', `require('node:fs').readFileSync(${JSON.stringify(join(tree, '.env'))})`],
    { encoding: 'utf8', timeout: 30_000 });
  assert.match(probe.stderr, /Secret tripwire touched/);
});

void test('env templates are read only with --env-templates, and then only their key names', async (t) => {
  const sandbox = await temporary(t);
  const secret = 'template-value-tripwire-51c0de';
  const tree = await treeOf(t, {
    '.env.example': `# old key ${secret}\nDATABASE_URL=postgres://u:${secret}@h/db\nexport STRIPE_SECRET_KEY = "${secret}"\n\n` +
      `PEM="-----BEGIN ${secret}\n${secret}=\nEND"\nnot a key line ${secret}\nDATABASE_URL=${secret}\nEMPTY=\r\n`,
    'api/.env.sample': `API_KEY=${secret}\n`, 'api/.env.template': `B=${secret}\n`, 'api/.env.dist': `C=${secret}\n`,
    'api/.env.defaults': `D=${secret}\n`,
    '.env': `REAL=${secret}\n`, '.env.local': `LOCAL=${secret}\n`, 'api/.env.production': `PROD=${secret}\n`,
    '.gitignore': '/ignored/\n', 'ignored/.env.example': `IGNORED=${secret}\n`,
    // Files that matter by name only stay unopened too.
    'next.config.js': `throw new Error("${secret}")\n`, 'prisma/migrations/0001_init/migration.sql': secret, 'prisma/seed.ts': secret,
  });
  await symlink(join(tree, '.env'), join(tree, 'api', '.env.example'));

  // Without the flag no template is opened. The tripwire test above proves the same with a guard.
  const off = await detect({ tree });
  assert.deepEqual(off.skipped, { 'env-template': 5, gitignored: 1, secret: 3, symlink: 1 });
  assert.deepEqual(off.facts.filter(({ kind }) => kind === 'environment-key'), []);
  assert.equal(JSON.stringify(off).includes('env-templates'), false);

  const on = await detect({ tree, envTemplates: true });
  // .env.defaults is left alone, and so is every real dotenv file.
  assert.deepEqual(on.skipped, { 'env-template': 1, gitignored: 1, secret: 3, symlink: 1 });
  assert.deepEqual(on.facts.filter(({ kind }) => kind === 'environment-key').map(({ key, workload, tier, review, evidence, overridden }) =>
    [key, workload, tier, review, evidence, overridden]), [
    ['API_KEY', 'api', 'inferred', true, [at('env-templates', 'api/.env.sample', 1, 'API_KEY')], []],
    ['B', 'api', 'inferred', true, [at('env-templates', 'api/.env.template', 1, 'B')], []],
    ['C', 'api', 'inferred', true, [at('env-templates', 'api/.env.dist', 1, 'C')], []],
    ['DATABASE_URL', 'web', 'inferred', true, [at('env-templates', '.env.example', 2, 'DATABASE_URL')], []],
    ['EMPTY', 'web', 'inferred', true, [at('env-templates', '.env.example', 10, 'EMPTY')], []],
    // A quoted value can span lines. Its other lines are not keys.
    ['PEM', 'web', 'inferred', true, [at('env-templates', '.env.example', 5, 'PEM')], []],
    ['STRIPE_SECRET_KEY', 'web', 'inferred', true, [at('env-templates', '.env.example', 3, 'STRIPE_SECRET_KEY')], []],
  ]);
  assert.deepEqual(on.warnings, [
    { code: 'DETECT_INVALID_FILE', message: 'Expected a KEY=value line.', detector: 'env-templates', file: '.env.example', line: 8 },
  ]);
  assert.ok(isReport(on));
  for (const report of [off, on]) assert.equal(JSON.stringify(report).includes('inventedTemplateSecret'), false);

  // The values are dropped in the core, before a detector is called.
  assert.equal(templateKeys(`A=${secret}\n# ${secret}\n\nexport B="x\n${secret}=y\nz"\n${secret} loose\nC='${secret}'\r\n`),
    'A=\n\n\nB=\n\n\n?\nC=\n');
  const seen: string[][] = [];
  const registry = createDetectorRegistry();
  const reader = { tier: 'suggested' as const, files: ['.env', '.env.*'], detect: ({ files }: Input) => { seen.push(...files.map(({ path, text }) => [path, text])); return []; } };
  registry.register({ ...reader, type: 'plain' });
  registry.register({ ...reader, type: 'opted', templates: true });
  await detect({ tree, envTemplates: true }, registry);
  // Only a detector marked for templates gets one, and never a real dotenv file.
  assert.deepEqual(seen, [
    ['.env.example', '\nDATABASE_URL=\nSTRIPE_SECRET_KEY=\n\nPEM=\n\n\n?\nDATABASE_URL=\nEMPTY=\n'], ['api/.env.dist', 'C=\n'],
    ['api/.env.sample', 'API_KEY=\n'], ['api/.env.template', 'B=\n'],
  ]);

  // The command line gives the same report, with real dotenv files and name-only files guarded.
  const forbidden = ['.env', '.env.local', 'api/.env.production', 'api/.env.defaults', 'api/.env.example', 'ignored', 'next.config.js',
    'prisma/migrations/0001_init/migration.sql', 'prisma/seed.ts'].map((path) => join(tree, path));
  const guard = join(sandbox, 'guard.mjs');
  await writeFile(guard, guardSource(forbidden));
  const result = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${project}`, `--allow-fs-read=${tree}`, `--allow-fs-read=${guard}`, '--import', guard,
    bin, 'detect', '--tree', tree, '--env-templates',
  ], { cwd: tree, encoding: 'utf8', env: {}, timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.deepEqual(json(result.stdout), on);
  assert.equal(result.stdout.includes('inventedTemplateSecret'), false);
  assert.deepEqual(on.facts.filter(({ kind }) => kind === 'migration-job').map(({ command }) => command), ['npx prisma migrate deploy']);
});

void test('an app outside the tree is refused, and a link to a folder is not walked', async (t) => {
  const sandbox = await temporary(t);
  const tree = join(sandbox, 'tree');
  await mkdir(join(sandbox, 'outside'));
  await mkdir(join(tree, 'apps', 'real'), { recursive: true });
  await writeFile(join(sandbox, 'outside', 'package.json'), JSON.stringify({ scripts: { dev: 'outside' } }));
  await symlink(join(sandbox, 'outside'), join(tree, 'apps', 'escape'));
  for (const app of ['../outside', 'apps/escape', join(sandbox, 'outside')]) {
    assert.deepEqual((await run('detect', '--tree', tree, '--app', app))?.error?.code, 'PATH_OUTSIDE_TREE', app);
  }
  const missing = await run('detect', '--tree', tree, '--app', 'apps/absent');
  assert.deepEqual([missing.exitCode, missing?.error?.code, missing.stdout], [2, 'PATH_NOT_FOUND', []]);
  assert.equal((await run('detect', '--tree', join(sandbox, 'absent')))?.error?.code, 'TREE_NOT_FOUND');
  const report = await detect({ tree });
  assert.deepEqual([report.facts, report.skipped], [[], { symlink: 1 }]);
});

void test('several app folders become a decision, and --app selects one', async (t) => {
  const manifest = (script: string, dependency: string) => JSON.stringify({ scripts: { dev: script }, dependencies: { [dependency]: '1' } });
  const tree = await treeOf(t, {
    'package.json': JSON.stringify({ packageManager: 'pnpm@9.1.0', devDependencies: { turbo: '2' } }),
    'pnpm-lock.yaml': "packages:\n  ioredis@5.4.1:\n    resolution: {}\n",
    'apps/shop/package.json': manifest('next dev', 'pg'),
    'apps/admin/package.json': manifest('vite', 'mysql2'),
    'apps/admin/Procfile': 'worker: bin/work\n',
  });
  const whole = await detect({ tree });
  const source = (detector: string, file: string, line = 1) => ({ detector, file, line });
  assert.deepEqual(whole.decisions, [{
    code: 'DETECT_CONFLICT', kind: 'app', message: 'Several folders hold an app. Choose one with --app <directory>.',
    candidates: [
      { path: 'apps/admin', workloads: ['apps-admin', 'apps-admin-worker'],
        evidence: [source('procfile', 'apps/admin/Procfile'), source('package-manifests', 'apps/admin/package.json')] },
      { path: 'apps/shop', workloads: ['apps-shop'], evidence: [source('package-manifests', 'apps/shop/package.json')] },
    ],
  }]);
  assert.deepEqual(whole.facts.filter(({ kind }) => kind === 'start-command').map(({ workload, command }) => [workload, command]), [
    ['apps-admin', 'npm run dev'], ['apps-admin-worker', 'bin/work'], ['apps-shop', 'npm run dev'],
  ]);
  assert.equal((await run('detect', '--tree', tree)).exitCode, 1);

  const shop = await detect({ tree, app: 'apps/shop' });
  assert.deepEqual([shop.app, shop.decisions, shop.skipped], ['apps/shop', [], { 'other-app': 2 }]);
  assert.deepEqual(shop.facts.map(({ kind, tier, evidence, overridden, review, ...subject }) => [kind, subject]), [
    ['workload', { workload: 'web', path: 'apps/shop' }],
    ['start-command', { workload: 'web', command: 'npm run dev' }],
    ['runtime-version', { runtime: 'node' }],
    ['service-need', { service: 'postgres' }],
    ['service-need', { service: 'redis' }],
    ['package-manager', { ecosystem: 'node', manager: 'pnpm', version: '9.1.0' }],
  ]);
  const printed = await run('detect', '--tree', tree, '--app', './apps/shop/');
  assert.equal(printed.exitCode, 0);
  assert.deepEqual(json(present(printed.stdout[0])), shop);
});

void test('the registry checks each detector and every fact a detector returns', async (t) => {
  const tree = await treeOf(t, { 'notes.txt': 'port 4310\n', 'other.txt': 'x\n', '.env': 'INVENTED=1\n' });
  const registry = createDetectorRegistry();
  // Exercise the unchecked JavaScript boundary with malformed definitions and results.
  const registerFixture = (definition: object): void => {
    Reflect.apply(registry.register, registry, [definition]);
  };
  const good = { type: 'notes', tier: 'suggested', files: ['/notes.txt'], detect: () => [] };
  for (const broken of [{ ...good, tier: 'certain' }, { ...good, tier: undefined }, { ...good, files: [] }, { ...good, files: [7] },
    { ...good, tiers: ['declared', 'guessed'] }]) {
    assert.throws(() => registerFixture(broken), { code: 'PROVIDER_INVALID' });
  }
  assert.throws(() => registerFixture({ ...good, detect: undefined }), { code: 'PROVIDER_INVALID' });

  const seen: Content[] = [];
  registerFixture({
    ...good,
    detect({ files }: Input) {
      seen.push(...files);
      const file = present(files[0]);
      return [
        fact('port', { workload: 'web', port: 4310 }, file, 1, 'port 4310'),
        { ...fact('port', { workload: 'web', port: 4311 }, file), tier: 'declared' }, // A tier it never declared.
        fact('port', { workload: 'web', port: 4312 }, { path: 'other.txt' }), // A file it was not given.
        fact('port', { workload: 'web', port: 4313 }, { path: '.env' }),
        fact('port', { workload: 'web' }, file), // No port.
        { ...fact('environment-key', { key: 'TOKEN' }, file), value: 'invented-value' }, // A value has no field.
        { ...fact('workload', { workload: 'web' }, file), kind: 'rumour' },
        null,
      ];
    },
  });
  registerFixture({
    type: 'env-reader', tier: 'suggested', files: ['.env', '.env.*', '*.txt'],
    detect: ({ files }: Input) => { seen.push(...files); return 'nothing'; },
  });
  registry.register({ type: 'thrower', tier: 'inferred', files: ['*.txt'], detect() { throw new Error('invented-detail'); } });
  const report = await detect({ tree }, registry);
  // The core hands a detector its own matches only, and never a secret file, whatever it asks for.
  assert.deepEqual(seen, [
    { path: 'notes.txt', text: 'port 4310\n', truncated: false }, { path: 'other.txt', text: 'x\n', truncated: false },
    { path: 'notes.txt', text: 'port 4310\n', truncated: false },
  ]);
  assert.deepEqual(report.facts, [{
    kind: 'port', workload: 'web', port: 4310, tier: 'suggested', review: true,
    evidence: [{ detector: 'notes', file: 'notes.txt', line: 1, quote: 'port 4310' }], overridden: [],
  }]);
  assert.deepEqual(report.warnings, [
    { code: 'DETECTOR_FAILED', message: 'The detector failed and gave no facts.', detector: 'thrower' },
    { code: 'DETECTOR_RESPONSE', message: '1 facts were malformed and left out.', detector: 'env-reader' },
    { code: 'DETECTOR_RESPONSE', message: '7 facts were malformed and left out.', detector: 'notes' },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /invented/);

  assert.deepEqual(detectors.types().map((type) => [type, ...detectors.get(type).tiers]), [
    ['compose', 'declared'], ['dev-containers', 'declared'], ['dockerfile', 'declared'], ['env-templates', 'inferred'],
    ['framework-settings', 'configured', 'inferred'], ['github-actions-services', 'declared', 'configured'],
    ['gitlab-ci-services', 'declared', 'configured'], ['kubernetes', 'declared'], ['lockfile-hints', 'inferred'],
    ['migrations', 'configured'], ['monorepo-tools', 'configured'], ['package-manifests', 'configured', 'inferred'],
    ['procfile', 'declared'], ['runtime-versions', 'configured'], ['task-runners', 'suggested'],
  ]);
});

void test('facts match the schema, carry no environment values and come out the same every time', async (t) => {
  assert.deepEqual(tiers, ['declared', 'configured', 'inferred', 'suggested']);
  const file = { path: 'compose.yaml' };
  const complete = (item: Draft) => ({ ...item, tier: 'declared', detector: 'compose' });
  const isKind = (key: string): key is Kind => Object.hasOwn(kinds, key);
  for (const kind of Object.keys(kinds)) {
    assert.ok(isKind(kind));
    const subject = Object.fromEntries(kinds[kind].subject.map((name) => [name, name === 'port' ? 4310 : 'x']));
    assert.ok(isFact(complete(fact(kind, subject, file))), kind);
    assert.equal(isFact(complete(fact(kind, {}, file))), false, kind);
  }
  const key = complete(fact('environment-key', { key: 'TOKEN' }, file, 3));
  for (const extra of [{ value: 'x' }, { default: 'x' }, { tier: 'certain' }, { detector: 'Not A Name' }, { source: { file: 'a' } },
    { source: { file: 'a', line: 0 } }, { source: { file: 'a', line: 1, quote: 'x'.repeat(161) } }]) {
    assert.equal(isFact({ ...key, ...extra }), false, JSON.stringify(extra));
  }
  assert.equal(redact('DB_URL=postgres://u:p@h/db serve --port=4310 TOKEN="a b" https://user:pass@host.invalid/x'),
    'DB_URL=[redacted] serve --port=4310 TOKEN=[redacted] https://[redacted]@host.invalid/x');
  assert.equal(fact('start-command', { workload: 'web', command: 'x' }, file, 1, 'y'.repeat(400)).source.quote?.length, 120);

  // Compose values and expressions stay in the file. Only key names become facts.
  const observatory = join(project, 'test', 'fixtures', 'observatory');
  const inventory = await readInventory({ tree: observatory });
  const report = await detect({ tree: observatory });
  const keys = inventory.workloads.flatMap(({ id, environment }) => environment.map(({ key }) => `${id} ${key}`)).sort();
  assert.deepEqual(report.facts.filter(({ kind }) => kind === 'environment-key').map(({ workload, key }) => `${workload} ${key}`).sort(), keys);
  assert.deepEqual(report.facts.filter(({ kind }) => kind === 'workload').map(({ workload }) => workload), ['archive', 'collector', 'replay']);
  assert.ok(report.facts.every(({ tier, evidence }) => tier === 'declared' && evidence.every(({ detector }) => detector === 'compose')));
  const text = JSON.stringify(report);
  for (const value of inventory.workloads.flatMap(({ environment }) => environment.map(({ value }) => value))
    .filter((value): value is string => typeof value === 'string' && value.length > 3)) {
    assert.equal(text.includes(JSON.stringify(value)), false, value);
  }

  for (const name of ['worked', 'polyglot']) {
    const copy = await treeOf(t, {}, name);
    const first = await detect({ tree: join(fixtures, name) });
    const second = await detect({ tree: join(fixtures, name) });
    const third = await detect({ tree: copy });
    assert.ok(isReport(first), name);
    assert.equal(JSON.stringify(second), JSON.stringify(first));
    // Nothing in the result depends on where the tree is.
    assert.equal(JSON.stringify({ ...third, tree: null }), JSON.stringify({ ...first, tree: null }));
    assert.equal(isReport({ ...first, extra: true }), false);
  }
});

void test('detectors cannot change the files a later reader sees or invent a citation', async (t) => {
  const tree = await treeOf(t, { 'notes.txt': 'original' });
  const registry = createDetectorRegistry();
  const files = ['notes.txt'];
  registry.register({
    type: 'first', tier: 'configured', files,
    detect({ files: [file] }) {
      assert.ok(file);
      file.path = 'invented.txt';
      file.text = 'altered';
      return [fact('framework', { framework: 'invented' }, file)];
    },
  });
  const observed: Content[] = [];
  registry.register({
    type: 'second', tier: 'configured', files,
    detect({ files: [file] }) { observed.push(present(file)); return []; },
  });
  files[0] = 'other.txt';
  const report = await detect({ tree }, registry);
  assert.deepEqual(observed, [{ path: 'notes.txt', text: 'original', truncated: false }]);
  assert.deepEqual(report.facts, []);
  assert.equal(present(report.warnings[0]).code, 'DETECTOR_RESPONSE');
});
