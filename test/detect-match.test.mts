import assert from 'node:assert/strict';
import test from 'node:test';
import type { Machine } from '../src/detect/machine.ts';
import type { Merged } from '../src/detect/merge.ts';
import type { Match } from '../src/detect/proposal.ts';
import { argvOf, matchNeeds } from '../src/detect/match.ts';
import { defaultLimits } from '../src/detect/scan.ts';

const source = { detector: 'package-manifests', file: 'package.json', line: 2 };
type Input = Pick<Merged, 'kind'> & Partial<Merged>;
const ready: Machine = {
  version: 1, managers: {}, runtimes: {}, images: [],
  engines: [{ port: 'runtime', instance: 'local', status: 'ready', capabilities: ['mount'] }],
};
function match(inputs: Input[], machine: Partial<Machine> = {}): Match {
  const facts = inputs.map((input): Merged => ({ tier: 'declared', evidence: [source], overridden: [], ...input }));
  return matchNeeds({
    facts, version: 1, tree: { root: '/fixture', kind: 'directory' }, decisions: [],
    warnings: [], skipped: {}, limits: { ...defaultLimits, hit: [] },
  }, { ...ready, ...machine }, {
    match: image => image.startsWith('postgres') ? {
      image: 'postgres', generated: [{ key: 'POSTGRES_PASSWORD' }, { key: 'APP_KEY' }],
    } : undefined,
  });
}
const app = (workload: string, command: string): Input[] => [
  { kind: 'workload', workload, path: workload }, { kind: 'start-command', workload, command },
];
const pg: Input = { kind: 'service-need', service: 'postgres' };
const web: Input = { kind: 'workload', workload: 'web', image: 'web' };
const version: Input = { kind: 'runtime-version', runtime: 'node', version: '24' };
const codes = (result: Match) => result.decisions.map(row => row.code);

void test('only simple argv is proposed and ambiguous or missing commands require decisions', () => {
  assert.deepEqual(argvOf(' npm\trun dev --port=3001 '), ['npm', 'run', 'dev', '--port=3001']);
  for (const text of [undefined, '  ', 'a && b', 'node $FILE', 'echo "x"']) assert.equal(argvOf(text), undefined);
  const result = match([
    { kind: 'workload' }, { kind: 'workload', workload: 'bad name' },
    { ...web, conflicts: ['image'] }, ...app('shell', 'echo $X'), ...app('custom', 'tool run'),
    { kind: 'framework' }, { kind: 'seed-job' }, { kind: 'environment-key' },
  ]);
  assert.deepEqual(codes(result), ['DETECT_COMMAND', 'DETECT_COMMAND']);
  assert.match(result.decisions[0]?.message ?? '', /No start/);
  assert.match(result.decisions[1]?.message ?? '', /shell/);
  assert.deepEqual(result.items.map(item => [item.id, item.review]), [['custom', true]]);
});

void test('service selection keeps deterministic version ties, newest defaults and explicit ports', () => {
  for (const images of [['postgres:15', 'postgres:17'], ['postgres:17', 'postgres:15']]) {
    const result = match([
      { ...pg, version: '16' }, { kind: 'port', workload: 'postgres', port: 5433 },
      { kind: 'service-need', service: 'custom', image: 'custom' },
    ], { images: [...images, 'postgres:latest', 'custom:2', 'custom:10'] });
    assert.deepEqual(result.items.map(item => item.kind === 'service' && [item.image, item.port?.target]),
      [['postgres:15', 5433], ['custom:10', undefined]]);
    assert.deepEqual(codes(result), ['DETECT_VERSION_NEAREST', 'DETECT_VERSION_NEAREST']);
  }
  const result = match([
    { kind: 'service-need' }, { ...pg, conflicts: ['version'] }, { ...pg, service: 'bad id' },
    { ...pg, service: 's3' }, { ...pg, service: 'unknown' }, web,
  ]);
  assert.deepEqual(codes(result), ['DETECT_EXTERNAL_API', 'DETECT_IMAGE_NOT_LOCAL', 'DETECT_IMAGE_NOT_LOCAL']);
  assert.deepEqual(result.items.map(item => item.id), ['web']);
});

void test('engine absence aggregates services and apps while preserving available provider evidence', () => {
  for (const engines of [[], [{ port: 'runtime', type: 'podman', status: 'missing', code: 'OFFLINE' }]] satisfies Machine['engines'][]) {
    const result = match([pg, web, { ...web, workload: 'postgres' }], { engines });
    assert.deepEqual(codes(result), ['PROVIDER_UNBOUND']);
    const decision = result.decisions[0];
    assert.ok(decision && 'items' in decision);
    assert.deepEqual(decision.items, ['postgres', 'web']);
    assert.equal(decision.reason, engines[0]?.code);
    assert.match(result.decisions[0]?.message ?? '', engines.length ? /podman/ : /docker/);
  }
});

void test('runtime image fallback requires mount support and preserves version and port evidence', () => {
  const inputs: Input[] = [...app('api', 'custom start'), version];
  const images = ['node:24'];
  const runtimes = { node: { version: '20.1.0', path: '/fixture/node' } };
  const missing = match(inputs, { engines: [], images, runtimes });
  assert.deepEqual(codes(missing), ['DETECT_RUNTIME_VERSION']);
  assert.deepEqual(codes(match(inputs)), ['DETECT_RUNTIME_MISSING']);
  assert.deepEqual(codes(match([...app('api', 'node main'), { ...version, conflicts: ['version'] }], { images })),
    ['DETECT_RUNTIME_MISSING']);
  for (const target of [3000, 5173, 8080]) {
    const facts = inputs.slice();
    if (target !== 3000) facts.push({ kind: 'framework', framework: 'vite' });
    if (target === 8080) facts.push({ kind: 'port', workload: 'api', port: target });
    const result = match(facts, { images, runtimes: target === 8080 ? runtimes : {} });
    assert.deepEqual(codes(result), ['DETECT_MOUNT']);
    const item = result.items[0];
    assert.ok(item?.kind === 'app');
    assert.deepEqual(item.mount, { path: 'api', target: '/workspace' });
    assert.equal(item.port?.target, target);
    assert.equal(item.review, true);
    assert.deepEqual(item.runtime?.source, { file: source.file, line: source.line });
  }
});

void test('jobs chain per native owner and leave ambiguous or conflicting commands unresolved', () => {
  const result = match([
    ...app('api', 'custom'), ...app('web', 'custom'), pg,
    { kind: 'migration-job', job: 'api-migrate', command: 'migrate' },
    { kind: 'seed-job', job: 'api-seed', command: 'seed' },
    { kind: 'seed-job', job: 'seed', command: 'seed', conflicts: ['command'] },
    { kind: 'seed-job', job: 'other', command: 'seed' },
  ], { images: ['postgres:latest'] });
  assert.deepEqual(codes(result), ['DETECT_JOB', 'DETECT_JOB']);
  assert.deepEqual(result.items.flatMap(item => item.kind === 'service' ? [] : [[item.id, item.needs]]),
    [['api', ['api-seed']], ['web', ['postgres']], ['api-migrate', ['postgres']], ['api-seed', ['api-migrate', 'postgres']]]);
});

void test('service keys record evidence without binding secrets or duplicating environment entries', () => {
  const key: Input = { kind: 'environment-key', key: 'PG_URL' };
  const result = match([
    web, pg, key, key, { ...key, key: 'APP_KEY' }, { ...key, key: 'POSTGRES_PASSWORD', workload: 'postgres' },
    { ...key, key: 'OTHER', workload: 'postgres' }, { ...key, key: 'DB_URI', workload: 'absent' },
  ], { images: ['postgres:latest', 'web:latest'] });
  assert.deepEqual(codes(result), ['DETECT_ENVIRONMENT', 'DETECT_ENVIRONMENT']);
  assert.deepEqual(result.environment.map(row => [row.key, row.workloads]), [['PG_URL', ['web']]]);
  const service = result.items.find(item => item.kind === 'service');
  assert.deepEqual(service?.generated.map(entry => [entry.name, entry.evidence?.[0]?.file]),
    [['pg-password', source.file], ['postgres-app-key', source.file]]);
  const ambiguous = match([web, pg, { ...pg, service: 'mysql' }, { ...key, key: 'DATABASE_URL' }],
    { images: ['postgres:latest', 'mysql:latest', 'web:latest'] });
  assert.deepEqual(codes(ambiguous), ['DETECT_ENVIRONMENT']);
  assert.match(ambiguous.decisions[0]?.message ?? '', /postgres or mysql/);
});
