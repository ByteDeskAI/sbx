import test from 'node:test';
import assert from 'node:assert/strict';
import { eachFile, parseJson, parseToml, type Warning } from '../src/detect/text.ts';
import { type Detector, type Input } from '../src/detect/port.ts';
import { devContainersDetector } from '../src/detect/detectors/dev-containers.ts';
import { migrationsDetector } from '../src/detect/detectors/migrations.ts';
import { dockerfileDetector } from '../src/detect/detectors/dockerfile.ts';
import { ciDetectors } from '../src/detect/detectors/ci-services.ts';
import { frameworkDetector } from '../src/detect/detectors/framework-settings.ts';
import { kubernetesDetector } from '../src/detect/detectors/kubernetes.ts';
import { manifestDetector } from '../src/detect/detectors/package-manifests.ts';
import { taskRunnersDetector } from '../src/detect/detectors/task-runners.ts';
import { runtimeVersionsDetector } from '../src/detect/detectors/runtime-versions.ts';
import { monorepoDetector } from '../src/detect/detectors/monorepo-tools.ts';
import { appArgv, draftOverlay, proposalTable } from '../src/detect/draft.ts';
import type { App, Job, Match } from '../src/detect/proposal.ts';
import { versionInterval, versionsAgree } from '../src/detect/versions.ts';

async function inspect(detector: Detector, path: string, text: string, options: Partial<Input> = {}) {
  const warnings: Warning[] = [];
  const facts = await detector.detect({ files: [{ path, text }], present: [], app: undefined,
    serviceOf: image => image === 'postgres' ? { service: 'postgres', image, recipe: true, version: undefined } : undefined,
    warn: warning => warnings.push(warning), ...options });
  return { facts, warnings };
}

void test('dev containers distinguish paths, commands, service ports and version evidence', async () => {
  const read = (value: object, path = '.devcontainer.json') => inspect(devContainersDetector, path, JSON.stringify(value));
  const { facts } = await read({ service: 'api', image: 'node:22', forwardPorts: [1, 'db:65535', 0, 'auto', 65536],
    features: { 'ghcr.io/example/python:1': '3.12', 'unknown': {}, '': false },
    dockerComposeFile: ['.', '..', '../outside', '/absolute', '$ROOT/file', './sub/../compose.yaml'],
    postCreateCommand: ['npm', 'ci'] });
  assert.deepEqual(facts.filter(f => f.kind === 'port').map(f => [f.workload, f.port]), [['api', 1], ['db', 65535]]);
  assert.deepEqual(facts.filter(f => f.kind === 'compose-file').map(f => f.path), ['compose.yaml']);
  assert.equal(facts.find(f => f.kind === 'setup-command')?.command, 'npm ci');
  assert.ok(facts.some(f => f.runtime === 'python'));
  for (const properties of [{ build: { dockerfile: 'Dockerfile' } }, { dockerFile: 'Dockerfile' }]) {
    const result = await read({ ...properties, dockerComposeFile: '../compose.yml' }, '.devcontainer/devcontainer.json');
    assert.equal(result.facts[0]?.build, 'Dockerfile');
    assert.equal(result.facts[1]?.path, 'compose.yml');
  }
  assert.deepEqual((await read({ image: '$DYNAMIC' })).facts, []);
  assert.equal((await read([])).warnings[0]?.code, 'DETECT_INVALID_FILE');
});

void test('detectors tolerate unrelated names and report malformed sources without values', async () => {
  for (const detector of [frameworkDetector, migrationsDetector, manifestDetector, runtimeVersionsDetector,
    taskRunnersDetector, monorepoDetector]) assert.deepEqual((await inspect(detector, 'unrelated.txt', 'unused')).facts, []);
  const broken: [Detector, string, string][] = [
    [dockerfileDetector, 'Dockerfile', 'RUN true'], [dockerfileDetector, 'Dockerfile', 'FROM'],
    [migrationsDetector, 'ormconfig.json', '[]'], [taskRunnersDetector, 'Taskfile.yml', 'version: 3'],
    [taskRunnersDetector, 'Taskfile.yml', 'tasks: invalid'],
  ];
  for (const [detector, path, text] of broken) assert.equal((await inspect(detector, path, text)).warnings[0]?.code, 'DETECT_INVALID_FILE', text);
  const warnings: Warning[] = [];
  assert.deepEqual(await eachFile([{ path: 'a', text: '' }], w => warnings.push(w), () => { throw Error('private'); }), []);
  assert.doesNotMatch(JSON.stringify(warnings), /private/);
  assert.equal(warnings[0]?.line, 1);
  const file = { path: 'a', text: '{"quote":"a\\"b"} /* comment' };
  assert.deepEqual(parseJson(file, { comments: true }), { quote: 'a"b' });
  assert.throws(() => parseToml({ ...file, text: 'name = """open' }), { code: 'DETECT_INVALID_FILE' });
  assert.equal(parseToml({ ...file, text: 'name = """one"""' }).length, 1);
});

void test('partial framework and migration settings do not manufacture ports or services', async () => {
  const projects = { a: null, b: {}, c: { architect: {} }, d: { architect: { serve: {} } } };
  const angular = await inspect(frameworkDetector, 'angular.json', JSON.stringify({ projects }));
  assert.ok(angular.facts.some(f => f.port === 4200 && f.tier === 'inferred'));
  const blank: [Detector, string, string][] = [
    [frameworkDetector, 'config/application.rb', '# empty'], [migrationsDetector, 'prisma/schema.prisma', 'datasource a {\n}'],
    [migrationsDetector, 'drizzle.config.js', 'export default {}'], [migrationsDetector, 'ormconfig.json', '{}'],
    [migrationsDetector, 'flyway.conf', 'other=ignored'], [frameworkDetector, 'other/next.config.js', ''],
  ];
  for (const [detector, path, text] of blank) {
    const result = await inspect(detector, path, text, { app: path.startsWith('other') ? 'app' : undefined });
    assert.ok(result.facts.every(f => f.kind === 'migration-job'), path);
  }
  const result = await inspect(frameworkDetector, 'src/main/resources/application.properties', 'blank\nserver.port=8081');
  assert.ok(result.facts.some(f => f.port === 8081));
  const settings = await inspect(frameworkDetector, 'Properties/launchSettings.json', '{"profiles":{"app":{}}}');
  assert.ok(settings.facts.every(f => !f.port));
  const poetry = await inspect(manifestDetector, 'pyproject.toml', '[tool.poetry.dependencies]\npython = "^3.10"\ndjango = "5"');
  assert.ok(poetry.facts.some(f => f.runtime === 'python'));
  const versions = await inspect(runtimeVersionsDetector, 'mise.toml', '[tools]\nnode=[]\npython={ prefix = 1 }');
  assert.equal(versions.facts.length, 2);
  assert.ok(versions.facts.every(f => f.version === undefined));
  assert.equal((await inspect(runtimeVersionsDetector, '.tool-versions', '# note\nnodejs 20')).facts.length, 1);
});

void test('CI and Kubernetes inputs only contribute concrete service ports and images', async () => {
  const [actions, gitlab] = ciDetectors;
  assert.ok(actions && gitlab);
  const result = await inspect(actions, 'ci.yml', `jobs:
  app:
    services:
      data:
        image: postgres
        ports: [wrong, 5432]
      other:
        image: unknown
      missing: {}
    steps:
      - run: echo
      - uses: pnpm/action-setup@v4
        with:
          version: "9"`);
  assert.ok(result.facts.some(f => f.manager === 'pnpm'));
  assert.equal(result.facts.filter(f => f.kind === 'service-need').length, 1);
  const image = await inspect(gitlab, '.gitlab-ci.yml', 'image:\n  name: node:20');
  assert.ok(image.facts.some(f => f.runtime === 'node'));
  const pod = await inspect(kubernetesDetector, 'pod.yaml', `apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  template:
    spec:
      containers:
        - name: web
          image: node:20
          args: [node, 42]
          ports:
            - containerPort: 70000
            - containerPort: 4001
---
apiVersion: v1
kind: Service
metadata: {name: db}
spec:
  ports:
    - port: 5000
    - port: 0`);
  assert.ok(pod.facts.some(f => f.port === 4001));
  assert.ok(!pod.facts.some(f => f.port === 70000));
});

void test('runtime intervals and draft output preserve command and binding constraints', () => {
  assert.equal(versionInterval(undefined), undefined);
  assert.equal(versionsAgree('>20', '20.1'), false);
  assert.ok(versionsAgree('<=20', '20.1'));
  assert.ok(versionsAgree('^0.0.0', '0.0.0'));
  assert.equal(versionsAgree('<22 <20', '21'), false);
  const app: App = { kind: 'app', path: '.', id: 'web', item: 'web', evidence: [], also: [], tier: 'configured',
    review: false, machine: [], why: 'fixture', runner: 'native', rule: 'start' };
  const server = { port: 3000, hostFlag: [], portFlag: '--port' };
  const match: Match = { items: [app], environment: [], decisions: [] };
  assert.throws(() => appArgv(app), /Missing command/);
  assert.throws(() => appArgv({ ...app, runner: 'container', server, argv: [] }), /Missing port/);
  assert.throws(() => proposalTable(match), /Missing native command/);
  app.argv = ['node', 'main'];
  app.needs = ['db'];
  const job: Job = { ...app, kind: 'job', id: 'seed', owner: 'web', path: 'scripts', stage: 'beforeReady', argv: ['seed'], needs: ['db'] };
  assert.match(draftOverlay({ ...match, items: [app, job] }), /cwd: .*scripts/);
  assert.match(JSON.stringify(proposalTable({ ...match, items: [job] })), /needs db/);
  app.runtime = { name: 'node' };
  assert.throws(() => draftOverlay(match), /Missing runtime/);
  app.unmet = true;
  assert.match(JSON.stringify(proposalTable(match)), /not installed/);
  app.runner = 'container';
  app.rule = 'runtime-image';
  app.image = 'node:22';
  app.port = { target: 3000 };
  assert.match(draftOverlay(match), /PORT/);
  match.environment.push({ key: 'DB', service: 'missing', rule: 'env-connection', workloads: ['web'], tier: 'configured',
    review: false, evidence: [], why: 'test' });
  assert.throws(() => draftOverlay(match), /Missing service address/);
  assert.doesNotMatch(draftOverlay({ ...match, items: [] }), /services:/);
});

void test('detectors retain partial instructions and ignore unresolved build and task options', async () => {
  const { compilePattern, isIgnored, parseIgnore } = await import('../src/detect/ignore.ts');
  assert.equal(compilePattern('!/'), null);
  const rules = parseIgnore('a**b\ncache/**');
  assert.equal(isIgnored(rules, 'a_b', false), true);
  assert.equal(isIgnored(rules, 'a/b', false), false);
  assert.equal(isIgnored(rules, 'cache/x/y', false), true);
  const trailing = String.fromCharCode(92);
  for (const source of ['# only comments', 'ARG VERSION=1', trailing]) {
    const result = await inspect(dockerfileDetector, 'Dockerfile', source);
    assert.equal(result.warnings[0]?.code, 'DETECT_INVALID_FILE');
  }
  const partial = await inspect(dockerfileDetector, 'Dockerfile', 'FROM $IMAGE\nWORKDIR $UNKNOWN\nEXPOSE 8080 ' + trailing);
  assert.ok(partial.facts.some(item => item.port === 8080));
  assert.ok(!partial.facts.some(item => item.image || item.workdir));
  const setup = await inspect(devContainersDetector, '.devcontainer.json',
    JSON.stringify({ postCreateCommand: { tools: ['npm', 'ci'], empty: [] } }));
  assert.ok(setup.facts.some(item => item.command === 'npm ci'));
  const task = await inspect(taskRunnersDetector, 'package.json', '{"scripts":{"migrate":"start"}}');
  assert.ok(task.facts.some(item => item.command === 'npm run migrate'));
  assert.deepEqual((await inspect(taskRunnersDetector, 'noxfile.py', 'def test(): pass')).facts, []);
});
