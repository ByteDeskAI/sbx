import type { Attempt, Publication } from '../src/run/docker-contracts.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { checkRun } from '../src/run/checks.ts';
import { readRunLog } from '../src/run/logs.ts';
import { runWorkloads } from '../src/run/runtime.ts';
import type { TestContext } from 'node:test';
import type { Execute, ExecutionOutput } from '../src/seed/client.ts';
import type { Report } from '../src/seed/contracts.ts';
import { reviewData, readyData, readRecord, stopped, scope, type Active, type SeedRequest } from './seed-contracts.ts';
import { downRun } from '../src/run/supervisor.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';

import type { Table, Column, Seeder } from '../src/seed/contracts.ts';
import { capabilityData, counts, downData, logData, errorData, loginData, openJournal, type Login } from './seed-contracts.ts';
import { RunError } from '../src/run/errors.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const ref = (name: string) => '$' + '{identities.lark.' + name + '}';
const column = (name: string, type: string, fields: Partial<Column> = {}): Column => ({ name, type, notNull: true, ...fields });
const table = (name: string, columns: Column[], fields: Partial<Table> = {}): Table => ({ schema: 'public', name, columns, ...fields });
const unique = (...columns: string[]) => ({ columns });
const fk = (columns: string[], name: string, references: string[]) => ({ columns, schema: 'public', table: name, references });

void test('pure JSON generation satisfies supported types, defaults, unique and composite keys', async () => {
  const { generateRows } = await import('../src/seed/generate.ts');
  const model = structuredClone(table('reeds', [
    column('a', 'bool'), column('b', 'enum', { labels: ['oak', 'ash', 'elm'] }),
    column('badge', 'varchar', { length: 2 }), column('budget', 'numeric', { precision: 3, scale: 2 }),
    column('adjustment', 'numeric', { precision: 2, scale: -1 }),
    column('day', 'date'), column('when', 'timestamptz'), column('alias', 'text'),
    column('number', 'int8', { default: true }), column('version', 'int4', { identity: true }),
    column('projection', 'int4', { generated: true }), column('updated', 'timestamptz', { default: true }),
  ], { unique: [unique('a', 'b'), unique('badge'), unique('alias')] }));
  assert.deepEqual(JSON.parse(JSON.stringify(model)), model);
  const first = generateRows(model, 6, 91);
  assert.deepEqual(first, generateRows(model, 6, 91));
  assert.notDeepEqual(first, generateRows(model, 6, 92));
  assert.equal(new Set(first.map(({ a, b }) => JSON.stringify([a, b]))).size, 6);
  assert.equal(new Set(first.map(({ badge }) => badge)).size, 6);
  assert.equal(new Set(first.map(({ alias }) => alias)).size, 6);
  for (const row of first) {
    assert.ok(typeof row['b'] === 'string' && typeof row['badge'] === 'string' &&
      typeof row['day'] === 'string' && typeof row['when'] === 'string');
    assert.equal(typeof row['a'], 'boolean');
    assert.ok(['oak', 'ash', 'elm'].includes(row['b']));
    assert.ok(row['badge'].length <= 2);
    assert.match(String(row['budget']), /^-?\d\.\d{2}$/);
    assert.match(String(row['adjustment']), /^-?\d{0,2}0$/);
    assert.match(row['day'], /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Number.isFinite(Date.parse(row['when'])));
    for (const key of ['number', 'version', 'projection', 'updated']) assert.equal(Object.hasOwn(row, key), false);
  }
});

void test('pure generation orders foreign keys, reuses composite tuples and supports self references', async () => {
  const { generateRows, orderTables } = await import('../src/seed/generate.ts');
  const roots = table('zenith', [column('first', 'int4'), column('second', 'int4')], {
    unique: [unique('first', 'second')],
  });
  const limbs = table('bough', [column('id', 'int4'), column('branch', 'int4'),
    column('first', 'int4'), column('second', 'int4')], {
    unique: [unique('id')],
    foreignKeys: [fk(['first', 'second'], 'zenith', ['first', 'second']), fk(['branch'], 'bough', ['id'])],
  });
  assert.deepEqual(orderTables([limbs, roots, table('astral', [])]).map(({ name }) => name),
    ['astral', 'zenith', 'bough']);
  const rows = generateRows(limbs, 9, 37, [[[10, 20], [30, 40]], []]);
  for (const { branch, first, second } of rows) {
    assert.ok(rows.some(({ id }) => id === branch));
    assert.ok(first === 10 && second === 20 || first === 30 && second === 40);
  }
  const nullable = table('fern', [column('x', 'bool', { notNull: false }), column('y', 'bool', { notNull: false })],
    { foreignKeys: [fk(['x', 'y'], 'zenith', ['first', 'second'])] });
  assert.deepEqual(generateRows(nullable, 1, 1, [[]]), [{ x: null, y: null }]);
});

void test('numbers are positive, so ordinary range checks hold', async () => {
  const { generateRows } = await import('../src/seed/generate.ts');
  const numbers = table('abacus', [column('small', 'int2'), column('mid', 'int4'), column('big', 'int8'),
    column('exact', 'numeric', { precision: 8, scale: 2 }), column('tiny', 'numeric', { precision: 2, scale: 4 }),
    column('ratio', 'float8'), column('cash', 'money')], { unique: [unique('small'), unique('mid')] });
  const rows = generateRows(numbers, 1_000, 7);
  assert.equal(rows.length, 1_000);
  for (const row of rows) for (const [name, value] of Object.entries(row)) {
    assert.ok(Number(value) > 0, name + ' = ' + value);
  }
});

void test('a seed job fails when its schemas hold no table, and may run longer than a minute', async () => {
  const { seedDatabase } = await import('../src/seed/postgres.ts');
  const budgets: number[] = [];
  const empty: Execute = async (_argv, command) => {
    budgets.push(command.timeoutMs);
    return { code: 0, stdout: '[]', stderr: '' };
  };
  const run = (timeoutMs?: number) => seedDatabase({ ...baseSeed, schemas: ['public'], tables: {}, rows: 10 }, { seed: 1, tables: [] },
    empty, new AbortController().signal, timeoutMs);
  await assert.rejects(run(undefined), { code: 'SEED_NO_TABLES' });
  await assert.rejects(run(300_000), { code: 'SEED_NO_TABLES' });
  assert.ok(budgets[0] && budgets[1]);
  assert.ok(budgets[0] > 100_000 && budgets[0] <= 120_000, 'default budget ' + budgets[0]);
  assert.ok(budgets[1] > 200_000 && budgets[1] <= 300_000, 'configured budget ' + budgets[1]);
});

void test('SQL quotes catalog identifiers and values, including a line resembling a psql command', async () => {
  const { identifier, literal, buildInsert } = await import('../src/seed/postgres.ts');
  const hostile = 'é"hi\'\\\n\\! inert $$ $seed$';
  assert.equal(identifier(hostile), '"' + hostile.replaceAll('"', '""') + '"');
  assert.equal(literal(hostile), "E'" + hostile.replaceAll('\\', '\\\\').replaceAll("'", "''") + "'");
  const sql = buildInsert({ schema: hostile, name: 'chalk', kind: 'r', oid: 42, columns: [] }, [{ [hostile]: hostile }]);
  assert.ok(sql.includes(identifier(hostile) + '."chalk"'));
  assert.ok(sql.includes(literal(hostile)));
  assert.throws(() => literal('x\0y'));
});

const baseSeed = { database: 'kiln', user: 'wren', name: 'shale' };
const seedJob = (seed: { database: string; user: string; name: string; port?: number; seed?: number; rows?: number; tables?: object } = baseSeed, fields: object = {}) => ({ stage: 'beforeReady', seed, ...fields });
const database = { run: 'container', workload: { image: 'postgres:16-alpine' } };
const seedOverlay = (job = seedJob(), service: object = database) => ({
  services: { kiln: service }, jobs: { populate: job },
});

async function fixture<T extends object>(t: TestContext, data: T) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-seed-')));
  t.after(() => rm(base, { force: true, recursive: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = { launcher, grantStore: join(base, 'grants'), executableDirs: [dirname(process.execPath)] };
  await Promise.all([tree, store, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  const overlay = { apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, ...data };
  const save = () => writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay));
  await save();
  const approve = async () => {
    const review = reviewData(await reviewTrust({ tree }, authority));
    await enrollTrust({ tree }, authority, review.reviewId);
    return review;
  };
  return { tree, store, authority, overlay, save, approve };
}

void test('seed job is reviewable and a CLI seed number does not change approval', async (t) => {
  const f = await fixture(t, seedOverlay());
  const plan = capabilityData(await compilePlan(f));
  assert.equal(plan.capabilities.jobs[0].seed.database, 'kiln');
  const review = await f.approve();
  assert.equal(scope(review).database, 'kiln');
  const seeded = { ...f, seed: 77 };
  await checkTrust(seeded, f.authority);
  f.overlay.jobs.populate.seed.rows = 3;
  await f.save();
  await assert.rejects(checkTrust(f, f.authority), { code: 'TRUST_SEED' });
});

void test('seed jobs reject native or unknown targets, redirection names and incompatible job shapes', async (t) => {
  const native = { run: 'native', workload: {}, argv: [process.execPath, '-e', ''] };
  for (const [job, service, code] of [
    [seedJob(), native, 'INVALID_SEED_TARGET'],
    [seedJob({ ...baseSeed, database: 'unowned' }), database, 'INVALID_SEED_TARGET'],
    [seedJob({ ...baseSeed, name: 'host=outside.invalid dbname=shale' }), database, 'INVALID_OVERLAY'],
    [seedJob({ ...baseSeed, name: 'postgresql://outside.invalid/shale' }), database, 'INVALID_OVERLAY'],
    [seedJob({ ...baseSeed, user: '-wren' }), database, 'INVALID_OVERLAY'],
    [seedJob({ ...baseSeed, port: 5432 }), database, 'INVALID_OVERLAY'],
    [seedJob(baseSeed, { argv: [process.execPath] }), database, 'INVALID_OVERLAY'],
    [seedJob(baseSeed, { stage: 'build', inputs: ['.'], outputs: ['out'], consumers: ['kiln'] }), database, 'INVALID_OVERLAY'],
  ] as const) {
    const f = await fixture(t, seedOverlay(job, service));
    await assert.rejects(compilePlan(f), { code });
  }
});

function fakeEngine() {
  const objects = new Map<string, Active>();
  const executions: string[] = [];
  const model = ['filled', 'accounts', 'denied', 'stones', 'foreign_leaf', 'foreign_parent', 'ignored', 'trinkets']
    .map((name, i) => table(name, [column('token', 'int4')], { oid: i + 40, kind: 'r' }));
  assert.ok(model[4] && model[5] && model[7]);
  model[4].kind = 'f';
  Object.assign(model[5], { kind: 'p', foreignDescendant: true });
  model[7].foreignKeys = [fk(['token'], 'filled', ['token'])];
  const engine = {
    type: 'fake',
    logs: async () => '',
    state: async () => ({running:true, exitCode:0}),
    identify: async () => 'fake:owned',
    image: async () => ({ id: 'image', volumes: [] }),
    plan: async (requests: SeedRequest[]) => requests.map((request) => ({ ...request, sealed: ['argv', 'env', 'health'] })),
    create: async ({ marks: labels, ...request }: SeedRequest) => {
      const id = 'id-' + (objects.size + 1);
      objects.set(id, { id, labels, running: true, request });
      return { id };
    },
    inspect: async (_kind: string, id: string) => objects.get(id) ?? null,
    start: async (_id: string): Promise<Publication[]> => [],
    remove: async (_kind: string, id: string) => { objects.delete(id); },
    async exec(id: string, expected: { id: string; labels: object }, argv: string[], _command?: Attempt): Promise<ExecutionOutput> {
      const object = objects.get(id);
      assert.ok(object?.request.env);
      assert.equal(object.id, expected.id);
      assert.deepEqual(object.labels, expected.labels);
      assert.equal(object.request.env['PGHOST'], 'outside.invalid');
      assert.equal(object.request.env['PGHOSTADDR'], '203.0.113.77');
      assert.equal(object.request.env['PGSERVICE'], 'wrong');
      assert.deepEqual(argv.slice(0, 2), ['/usr/bin/env', '-i']);
      assert.ok(!argv.some((arg) => /outside\.invalid|wrong|203\.0\.113/.test(arg)));
      assert.ok(argv.includes('--host=/var/run/postgresql'));
      assert.ok(argv.includes('--no-password'));
      const sql = argv.at(-1);
      assert.ok(sql);
      executions.push(sql);
      const result = (data: object | boolean) => ({ code: 0, stdout: JSON.stringify(data), stderr: '' });
      if (sql.includes('WITH RECURSIVE') && sql.includes('pg_attribute')) return result(model);
      if (sql.includes('INSERT INTO')) {
        if (sql.includes('"denied"')) return {
          ...result({ status: 'refused', sqlstate: '23514', constraint: 'aster_guard' }),
          stderr: 'DETAIL: Failing row contains (invented-private-row).',
        };
        return result({ status: 'seeded', rows: 2 });
      }
      if (sql.includes('"filled"') && sql.includes('json_agg(k::json')) return result([['4815']]);
      return result(sql.includes('"filled"'));
    },
  };
  return { engine, executions, objects };
}

async function runFixture(f: Awaited<ReturnType<typeof fixture>>, extra: object = {}) {
  const ready = Promise.withResolvers<unknown>();
  const stop = new AbortController();
  const running: Promise<unknown> = runWorkloads(f, f.authority, { ...f, ...extra, signal: stop.signal, onReady: ready.resolve });
  try {
    const result = readyData(await Promise.race([ready.promise, running.then(() => assert.fail('Run stopped before readiness.'))]));
    return { result, stop: async () => { stop.abort(); return stopped(await running); } };
  } catch (error) {
    stop.abort();
    await running.catch(() => {});
    throw error;
  }
}

void test('seed job reports all table decisions, reuses existing keys and retains the report', async (t) => {
  const settings = { ...baseSeed, rows: 2, tables: { 'public.accounts': { app: true }, 'public.ignored': { skip: 'logs' } } };
  const addEnv = { PGHOST: 'outside.invalid', PGHOSTADDR: '203.0.113.77', PGSERVICE: 'wrong' };
  const f = await fixture(t, seedOverlay(seedJob(settings), { ...database, addEnv }));
  Object.assign(f, { seed: 70 });
  await f.approve();
  const { engine, executions, objects } = fakeEngine();
  const run = await runFixture(f, { engine });
  try {
    const entry = run.result.seeds?.['populate'];
    assert.ok(entry);
    assert.equal(entry.seed, 70);
    assert.deepEqual(entry.tables.map(({ table, status, reason, rows, sqlstate, constraint }) =>
      [table, status, reason ?? rows, sqlstate, constraint]), [
      ['accounts', 'app', undefined, undefined, undefined],
      ['denied', 'skipped', 'SEED_REFUSED', '23514', 'aster_guard'],
      ['filled', 'skipped', 'SEED_NOT_EMPTY', undefined, undefined],
      ['foreign_leaf', 'skipped', 'SEED_FOREIGN_TABLE', undefined, undefined],
      ['foreign_parent', 'skipped', 'SEED_FOREIGN_TABLE', undefined, undefined],
      ['ignored', 'skipped', 'SEED_CONFIG_SKIP', undefined, undefined],
      ['stones', 'seeded', 2, undefined, undefined],
      ['trinkets', 'seeded', 2, undefined, undefined],
    ]);
    assert.ok(!executions.some((sql) => /INSERT INTO[^;]*"(filled|accounts|foreign_leaf|foreign_parent|ignored)"/.test(sql)));
    assert.ok(executions.some((sql) => sql.includes('INSERT INTO "public"."trinkets"') && sql.includes("'4815'")));
    assert.ok(!JSON.stringify(run.result).includes('invented-private-row'));
    assert.ok(!(logData(await readRunLog({ ...f, id: run.result.id })).text).includes('invented-private-row'));
  } finally {
    const { record } = await run.stop();
    assert.deepEqual(record.summary?.seeds, run.result.seeds);
    assert.equal(objects.size, 0);
  }
});

void test('an explicit refused table fails or warns according to the job policy and a missing override is an error', async (t) => {
  for (const [tableName, code, policy] of [
    ['denied', 'SEED_TABLE_FAILED', 'fail'],
    ['denied', 'SEED_TABLE_FAILED', 'warn'],
    ['missing', 'SEED_TABLE_UNKNOWN', 'fail'],
  ]) {
    const addEnv = { PGHOST: 'outside.invalid', PGHOSTADDR: '203.0.113.77', PGSERVICE: 'wrong' };
    const f = await fixture(t, seedOverlay(seedJob({ ...baseSeed, rows: 2, tables: {
      ['public.' + tableName]: { rows: 2 },
    } }, { onFailure: policy }), { ...database, addEnv }));
    await f.approve();
    const { engine, objects } = fakeEngine();
    if (policy === 'warn') {
      const run = await runFixture(f, { engine });
      try {
        assert.equal(run.result.jobs?.['populate']?.status, 'warned');
        assert.equal(run.result.jobs?.['populate']?.reason, code);
      } finally { await run.stop(); }
    } else {
      let failure: string | undefined;
      await assert.rejects(runFixture(f, { engine }), (error) => {
        assert.ok(error instanceof RunError && 'runId' in error && typeof error.runId === 'string');
        failure = error.runId;
        return error.code === code && error.step === 'populate' && !String(error).includes('invented-private-row');
      });
      assert.ok(failure);
      const record = await readRecord(f.store, failure);
      assert.equal(record.summary?.seeds?.['populate']?.seed, 1);
      assert.ok(!JSON.stringify(record).includes('invented-private-row'));
    }
    assert.equal(objects.size, 0);
  }
});

void test('disabled seed jobs satisfy dependencies and the seed client classifies login errors', async (t) => {
  const { seedDatabase } = await import('../src/seed/postgres.ts');
  const signal = new AbortController().signal;
  for (const [code, stderr, expected] of [
    [127, 'env: psql: not found', 'SEED_PSQL_UNAVAILABLE'],
    [2, 'psql: connection to server failed: fe_sendauth: no password supplied', 'SEED_PASSWORD_REQUIRED'],
  ] as const) {
    await assert.rejects(seedDatabase({ ...baseSeed, schemas: ['public'], tables: {}, rows: 10 }, { seed: 1, tables: [] },
      async () => ({ code, stderr, stdout: '' }), signal), { code: expected });
  }
  const f = await fixture(t, {
    ...seedOverlay(seedJob(baseSeed, { enabledBy: 'populate' })),
    inputs: { populate: { type: 'boolean', default: false } },
  });
  Object.assign(f.overlay.jobs, { consumer: { stage: 'afterReady', argv: [process.execPath, '-e', ''], needs: ['populate'] } });
  await f.save();
  const review = await f.approve();
  assert.ok(review.capabilities.some(({ kind, id }) => kind === 'seed' && id === 'populate'));
  const { engine, executions } = fakeEngine();
  const run = await runFixture(f, { engine });
  try {
    assert.deepEqual(executions, []);
    assert.equal(run.result.jobs?.['populate']?.status, 'skipped');
    assert.equal(run.result.jobs?.['consumer']?.status, 'succeeded');
  } finally { await run.stop(); }
});

// A seed whose database stops answering after the catalog, beside an app container behind the gateway.
async function heldSeed(t: TestContext) {
  const upstream = createServer((_request, response) => response.end('from the container'));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  const f = await fixture(t, {
    instance: { listeners: { ui: {} } },
    routes: { app: { listener: 'ui', match: { kind: 'prefix', path: '/' }, target: 'web' } },
    services: {
      kiln: database,
      web: { run: 'container', workload: { image: 'busybox:1.37' }, endpoint: { port: 8093, scheme: 'http' } },
    },
    jobs: {
      note: { stage: 'beforeReady', environment: { UI: '$' + '{listeners.ui.origin}' },
        argv: [process.execPath, '-e', "require('node:fs').writeFileSync('origin', process.env.UI)"] },
      populate: seedJob(baseSeed, { stage: 'afterReady', needs: ['note'] }),
    },
  });
  await f.approve();
  const { engine, objects } = fakeEngine();
  const published = (id: string) => objects.get(id)?.request?.endpoints ?? [];
  engine.start = async (id) => published(id).map(({ target }) => ({ target, protocol: 'tcp', host: '127.0.0.1', port }));
  engine.inspect = async (_kind: string, id: string) => {
    const object = objects.get(id);
    return object ? { ...object, ports: published(id).map(({ target }) =>
      ({ PrivatePort: target, PublicPort: port, IP: '127.0.0.1', Type: 'tcp' })) } : null;
  };
  const reached = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let calls = 0;
  engine.exec = async (_id, _expected, _argv, options) => {
    const signal = options?.signal;
    assert.ok(signal);
    const reply = (data: object | boolean) => ({ code: 0, stdout: JSON.stringify(data), stderr: '' });
    if (calls++ === 0) return reply([table('stones', [column('token', 'int4')], { oid: 40, kind: 'r' })]);
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    reached.resolve();
    try { return await Promise.race([aborted.promise, answer.promise.then(() => reply(true))]); }
    finally { signal.removeEventListener('abort', abort); }
  };
  return { f, engine, objects, reached: reached.promise, release: answer.resolve };
}

void test('a running seed command does not hold up requests to a container route', { timeout: 30_000 }, async (t) => {
  const { f, engine, reached, release } = await heldSeed(t);
  const running = runFixture(f, { engine });
  let session;
  try {
    await Promise.race([reached, running.then(() => assert.fail('The seed never reached its command.'))]);
    const origin = await readFile(join(f.tree, 'origin'), 'utf8');
    const response = await fetch(origin + '/', { signal: AbortSignal.timeout(5_000) });
    assert.equal(await response.text(), 'from the container');
  } finally {
    release();
    session = await running;
    await session.stop();
  }
});

void test('down during a seed command removes everything', { timeout: 30_000 }, async (t) => {
  const { f, engine, objects, reached } = await heldSeed(t);
  const stop = new AbortController();
  const running: Promise<unknown> = runWorkloads(f, f.authority, { ...f, engine, signal: stop.signal,
    onReady: () => assert.fail('The seed command should still be running.') });
  void running.catch(() => {});
  t.after(() => stop.abort());
  await reached;
  const { issues } = downData(await downRun({ store: f.store, tree: f.tree, engine }));
  assert.deepEqual(issues, []);
  await running;
  assert.equal(objects.size, 0);
});

interface Filter { (chunk: Buffer): void; flush(): void }
function writable(value: unknown): value is Filter {
  return typeof value === 'function' && 'flush' in value && typeof value.flush === 'function';
}

void test('identity log redaction handles passwords split between chunks', async () => {
  const { redactLogStream } = await import('../src/run/logs.ts');
  const chunks: Buffer[] = [];
  const write: unknown = redactLogStream((chunk: Buffer) => chunks.push(chunk), ['invented-iris-password']);
  assert.ok(writable(write));
  write(Buffer.from('source: invented-iris-'));
  write(Buffer.from('password\nnext'));
  write.flush();
  assert.equal(Buffer.concat(chunks).toString(), 'source: [redacted]\nnext');
});

void test('identities are stable except for the password, scoped and removed with the run', async (t) => {
  const getPassword = 'if (!process.env.PASS || process.env.MAIL !== "lark@example.test" || process.env.WHO !== "lark") process.exit(3); console.log(process.env.PASS);';
  const environment = { PASS: ref('password'), MAIL: ref('email'), WHO: ref('username') };
  const f = await fixture(t, {
    identities: { lark: {} },
    jobs: { login: { stage: 'beforeReady', argv: [process.execPath, '-e', getPassword], environment } },
    checks: { login: { argv: [process.execPath, '-e', getPassword], environment, authenticated: true } },
  });
  const review = await f.approve();
  const cli = (command: string, ...args: string[]): Promise<unknown> => promisify(execFile)(process.execPath, [
    launcher, command, ...args, '--tree', f.tree, '--run-store', f.store,
  ], { timeout: 5_000, env: { TMPDIR: dirname(f.tree), HOME: dirname(f.tree) } }).then(({ stdout }): unknown => JSON.parse(stdout));
  const identities: Login[] = [];
  for (let i = 0; i < 2; i++) {
    const run = await runFixture(f);
    const id = run.result.id;
    let login;
    try {
      const selected = loginData(await cli('logins', ...(i ? [id] : [])));
      assert.equal(selected.id, id);
      login = selected.identities.lark;
      assert.equal(login.email, 'lark@example.test');
      assert.equal(login.username, 'lark');
      assert.ok(login.password.length >= 32);
      identities.push(login);
      assert.equal((await checkRun({ ...f, id })).checks[0]?.status, 'passed');
      const journal = await readFile(join(f.store, id + '.json'), 'utf8');
      const logs = logData(await readRunLog({ ...f, id })).text;
      const listing = await cli('ls');
      const plan: unknown = planReport(await compilePlan(f), true);
      for (const result of [journal, logs, listing, plan, review, run.result]) {
        assert.ok(!JSON.stringify(result).includes(login.password));
      }
      const { workPath } = await openJournal(f.store);
      assert.equal((await stat(join(workPath(id), 'identities.json'))).mode & 0o777, 0o600);
    } finally { await run.stop(); }
    await assert.rejects(cli('logins', id), (error) =>
      error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' &&
      !error.stderr.includes(login.password) && errorData(JSON.parse(error.stderr)).error.code === 'RUN_LOGINS_UNAVAILABLE');
    await assert.rejects(stat(join(f.store, id + '.work')), { code: 'ENOENT' });
  }
  assert.notEqual(identities[0]?.password, identities[1]?.password);
});

void test('Postgres accepts migrated rows, keeps an app login, and repeats rows across two runs', {
  skip: process.env['SBX_TEST_DOCKER'] !== '1', timeout: 90_000,
}, async (t) => {
  const { dockerBackend } = await import('../src/run/docker.ts');
  const { marks } = await import('../src/run/store.ts');
  const { seedDatabase } = await import('../src/seed/postgres.ts');
  const socket = process.env['SBX_TEST_DOCKER_SOCKET'] ?? '/var/run/docker.sock';
  const preflight = dockerBackend(socket);
  let image;
  try {
    await preflight.identify();
    image = await preflight.image('postgres:16-alpine');
    assert.match(image.id, /^sha256:[0-9a-f]{64}$/);
  } finally { preflight.close(); }
  const migration = `
    CREATE TYPE tint AS ENUM ('sage', 'ochre', 'slate');
    CREATE DOMAIN short_label AS varchar(12) NOT NULL;
    CREATE TABLE guild (a bool, b tint, label short_label, PRIMARY KEY (a,b));
    CREATE UNIQUE INDEX guild_label ON guild (label) INCLUDE (a);
    CREATE TABLE folio (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      a bool NOT NULL, b tint NOT NULL, tag varchar(8) UNIQUE,
      cost numeric(5,2) NOT NULL CHECK (cost > 0), born date NOT NULL, at_time timestamptz DEFAULT now(),
      total numeric GENERATED ALWAYS AS (cost + 1) STORED, FOREIGN KEY(a,b) REFERENCES guild(a,b)
    );
    CREATE TABLE ledger (entry integer);
    CREATE FUNCTION note_folio() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN INSERT INTO ledger VALUES (NEW.id); RETURN NEW; END $body$;
    CREATE TRIGGER noted AFTER INSERT ON folio FOR EACH ROW EXECUTE FUNCTION note_folio();
    CREATE TABLE frond (id integer PRIMARY KEY, parent integer NOT NULL REFERENCES frond(id));
    CREATE TABLE preface (id integer PRIMARY KEY);
    INSERT INTO preface VALUES (415);
    CREATE TABLE appendix (id integer PRIMARY KEY, bookmark integer NOT NULL REFERENCES preface(id));
    CREATE TABLE blocked (x integer CHECK (x IS NULL));
    CREATE TABLE docket (stamp integer) PARTITION BY RANGE (stamp);
    CREATE TABLE docket_leaf PARTITION OF docket DEFAULT;
    CREATE TABLE keepcase (stamp integer) PARTITION BY RANGE (stamp);
    CREATE TABLE keepcase_leaf PARTITION OF keepcase DEFAULT;
    CREATE FOREIGN DATA WRAPPER inert;
    CREATE SERVER inert_server FOREIGN DATA WRAPPER inert;
    CREATE TABLE no_write (stamp integer) PARTITION BY RANGE (stamp);
    CREATE FOREIGN TABLE no_write_leaf PARTITION OF no_write DEFAULT SERVER inert_server;
    CREATE TABLE accounts (username text PRIMARY KEY, email text NOT NULL, verifier text NOT NULL);
    CREATE TABLE "é""chalk
\\! ignored" ("mark" text PRIMARY KEY);
    CREATE TABLE errand ("key" text PRIMARY KEY REFERENCES "é""chalk
\\! ignored"("mark"));
    INSERT INTO "é""chalk
\\! ignored" VALUES ('é''\\path'), ('$seed$'), ('flint'), ('opal');
  `;
  // The fixture's own jobs connect through the exact container ID already in the run journal.
  const modules = [import.meta.resolve('../src/run/docker.ts'), import.meta.resolve('../src/run/store.ts')];
  const f = await fixture(t, {
    identities: { lark: {} },
    services: { kiln: {
      ...database, workload: { image: image.id },
      probe: { kind: 'argv', argv: ['pg_isready', '-h', '127.0.0.1', '-U', 'wren', '-d', 'shale'], timeoutMs: 15_000 },
      addEnv: { POSTGRES_USER: 'wren', POSTGRES_DB: 'shale', POSTGRES_PASSWORD: 'invented-container-init-only' },
    } },
    jobs: {
      migrate: { stage: 'beforeReady', needs: [{ target: 'kiln', condition: 'healthy' }],
        argv: [process.execPath, 'app.mjs', 'migrate'] },
      populate: seedJob({ ...baseSeed, seed: 58, rows: 4, tables: {
        'public.accounts': { app: true }, 'public.keepcase_leaf': { app: true },
      } }, { needs: ['migrate'], timeoutMs: 15_000 }),
      login: { stage: 'afterReady', needs: ['populate'], argv: [process.execPath, 'app.mjs', 'login'],
        environment: { LOGIN: ref('username'), EMAIL: ref('email'), PASS: ref('password') } },
    },
  });
  await writeFile(join(f.tree, 'app.mjs'), `
    import { createHash } from 'node:crypto';
    import { dockerBackend } from ${JSON.stringify(modules[0])};
    import { marks, openRunStore } from ${JSON.stringify(modules[1])};
    const journal = await openRunStore(${JSON.stringify(f.store)});
    const run = await journal.read(process.env.SBX_RUN_ID);
    const resource = run.resources.find(({ kind, logical, state }) =>
      kind === 'container' && logical === 'kiln' && state === 'recorded');
    const engine = dockerBackend(${JSON.stringify(socket)});
    const literal = (value) => "'" + value.replaceAll("'", "''") + "'";
    try {
      if (!resource || await engine.identify() !== run.engine) process.exitCode = 2;
      else {
        const { LOGIN, EMAIL, PASS } = process.env;
        const sql = process.argv[2] === 'migrate' ? ${JSON.stringify(migration)} :
          'INSERT INTO accounts VALUES (' + [LOGIN, EMAIL, createHash('sha256').update(PASS).digest('hex')].map(literal).join(',') + ')';
        const reply = await engine.exec(resource.id, { id: resource.id, labels: marks(run, resource) },
          ['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'psql', '-Xqw', '-h', '/var/run/postgresql',
            '-U', 'wren', '-d', 'shale', '-v', 'ON_ERROR_STOP=1', '-c', sql], { timeoutMs: 8000 });
        if (reply.code !== 0) process.exitCode = 3;
      }
    } finally { engine.close(); }
  `);
  await f.approve();
  const contents = [];
  for (let iteration = 0; iteration < 2; iteration++) {
    const engine = dockerBackend(socket);
    let session;
    try {
      session = await runFixture(f, { engine });
      const record = await readRecord(f.store, session.result.id);
      t.diagnostic('created ' + JSON.stringify(record.resources.map(({ kind, id, name }) => ({ kind, id, name }))));
      t.diagnostic('recorded fixture processes ' + JSON.stringify(record.processes.map(({ pid, state }) => ({ pid, state }))));
      assert.equal(record.resources.filter(({ kind }) => kind === 'volume').length, 1);
      const container = record.resources.find(({ kind }) => kind === 'container');
      const results = session.result.seeds?.['populate']?.tables;
      assert.ok(results && container);
      assert.deepEqual(results.map(({ table, status, rows }) => [table, status, rows]), [
        ['accounts', 'app', undefined], ['appendix', 'seeded', 4], ['blocked', 'skipped', undefined],
        ['docket', 'seeded', 4], ['docket_leaf', 'skipped', undefined],
        ['errand', 'seeded', 4], ['folio', 'seeded', 4], ['frond', 'seeded', 4],
        ['guild', 'seeded', 4], ['keepcase', 'skipped', undefined], ['keepcase_leaf', 'app', undefined],
        ['ledger', 'skipped', undefined],
        ['no_write', 'skipped', undefined], ['no_write_leaf', 'skipped', undefined], ['preface', 'skipped', undefined], ['é"chalk\n\\! ignored', 'skipped', undefined],
      ]);
      assert.equal(results.find(({ table }) => table === 'blocked')?.sqlstate, '23514');
      assert.equal(results.find(({ table }) => table === 'blocked')?.constraint, 'blocked_x_check');
      assert.equal(results.find(({ table }) => table === 'no_write')?.reason, 'SEED_FOREIGN_TABLE');
      assert.equal(results.find(({ table }) => table === 'keepcase')?.reason, 'SEED_PARTITION_POLICY');
      const sql = `SELECT json_build_object(
        'guild', (SELECT json_agg(g ORDER BY a,b) FROM guild g),
        'docket', (SELECT json_agg(stamp ORDER BY stamp) FROM docket_leaf),
        'keepcase', (SELECT count(*) FROM keepcase_leaf),
        'folio', (SELECT json_agg(row(a,b,tag,cost,born,total) ORDER BY id) FROM folio),
        'frond', (SELECT json_agg(f ORDER BY id) FROM frond f),
        'appendix', (SELECT json_agg(a ORDER BY id) FROM appendix a),
        'errand', (SELECT json_agg(e ORDER BY "key") FROM errand e),
        'login', (SELECT count(*) FROM accounts WHERE username='lark' AND email='lark@example.test' AND length(verifier)=64)
      )`;
      const reply = await engine.exec(container.id, { id: container.id, labels: marks(record, container) },
        ['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'psql', '-XqwAt', '-h', '/var/run/postgresql',
          '-U', 'wren', '-d', 'shale', '-v', 'ON_ERROR_STOP=1', '-c', sql], { timeoutMs: 8000 });
      assert.equal(reply.code, 0);
      const result = counts(JSON.parse(reply.stdout));
      assert.equal(Number(result.login), 1);
      assert.equal(Number(result.keepcase), 0);
      assert.equal(result.docket.length, 4);
      contents.push(result);
      if (iteration === 0) {
        // A running app can hold a lock. The seed reports that table instead of waiting it out.
        const execute = (argv: string[], command: { timeoutMs: number; signal?: AbortSignal }) =>
          engine.exec(container.id, { id: container.id, labels: marks(record, container) }, argv, command);
        const client = (text: string) => execute(['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'psql', '-XqwAt',
          '-h', '/var/run/postgresql', '-U', 'wren', '-d', 'shale', '-v', 'ON_ERROR_STOP=1', '-c', text],
        { timeoutMs: 20_000 });
        assert.equal((await client('CREATE SCHEMA busy; CREATE TABLE busy.pinned (x integer)')).code, 0);
        const holding = client('BEGIN; LOCK TABLE busy.pinned IN ROW EXCLUSIVE MODE; SELECT pg_sleep(9); COMMIT');
        const held = "SELECT count(*) FROM pg_locks WHERE relation = 'busy.pinned'::regclass " +
          "AND mode = 'RowExclusiveLock' AND granted";
        for (let attempt = 0; (await client(held)).stdout.trim() !== '1'; attempt++) {
          assert.ok(attempt < 50, 'The fixture lock was not taken.');
        }
        const report: Report = { seed: 1, tables: [] };
        await seedDatabase({ ...baseSeed, schemas: ['busy'], tables: {}, rows: 10 }, report, execute,
          new AbortController().signal, 30_000);
        assert.deepEqual(report.tables.map(({ status, reason, sqlstate }) => [status, reason, sqlstate]),
          [['skipped', 'SEED_REFUSED', '55P03']]);
        assert.equal((await holding).code, 0);
      }
    } finally {
      try {
        if (session) {
          const { record, issues } = await session.stop();
          assert.deepEqual(issues, []);
          for (const { kind, id } of record.resources) assert.equal(await engine.inspect(kind, id), null);
          t.diagnostic('removed ' + JSON.stringify(record.resources.map(({ kind, id }) => ({ kind, id }))));
        }
      } finally { engine.close(); }
    }
  }
  assert.deepEqual(contents[0], contents[1]);
});

void test('seeders share one set of steps, and the dialect is swappable', async () => {
  const { seeders } = await import('../src/seed/index.ts');
  const { seedWith } = await import('../src/seed/steps.ts');
  const { columnTypes, generateRows } = await import('../src/seed/generate.ts');
  assert.deepEqual(seeders.types(), ['mysql', 'postgres', 'sqlite']);
  assert.throws(() => seeders.get('oracle'), { code: 'PROVIDER_UNKNOWN' });
  for (const type of columnTypes) {
    const column = { name: 'c', type, notNull: true, labels: ['a'] };
    assert.notEqual(generateRows({ schema: 's', name: 't', columns: [column], unique: [], foreignKeys: [] }, 1, 1)[0], undefined, type);
  }
  const calls: [string, number][] = [];
  const memory: Seeder<(step: string) => string> = {
    type: 'memory', label: 'Memory',
    connect: () => (step) => step,
    catalog: async () => [
      { oid: 1, schema: 'app', name: 'teams', columns: [{ name: 'id', type: 'int4', notNull: true }], unique: [{ columns: ['id'] }], foreignKeys: [] },
      { oid: 2, schema: 'app', name: 'people', columns: [
        { name: 'id', type: 'int4', notNull: true }, { name: 'team', type: 'int4', notNull: true },
      ], unique: [{ columns: ['id'] }], foreignKeys: [{ schema: 'app', table: 'teams', columns: ['team'], references: ['id'] }] },
      { oid: 3, schema: 'app', name: 'remote', kind: 'f', columns: [], unique: [], foreignKeys: [] },
    ],
    hasRows: async () => false,
    keys: async () => [[1], [2], [3]],
    insert: async (_query, table, rows) => { calls.push([table.name, rows.length]); return { status: 'seeded', rows: rows.length }; },
    readable: (table) => table.kind !== 'f',
    excluded: (table) => (table.kind === 'f' ? 'SEED_FOREIGN_TABLE' : undefined),
  };
  const report: Report = { seed: 1, tables: [] };
  await seedWith(memory, { schemas: ['app'], rows: 3, tables: {} }, report, () => assert.fail('unexpected command'), AbortSignal.timeout(5_000));
  assert.deepEqual(calls, [['teams', 3], ['people', 3]]);
  assert.deepEqual(report.tables.map(({ table, status, reason }) => [table, status, reason]),
    [['people', 'seeded', undefined], ['remote', 'skipped', 'SEED_FOREIGN_TABLE'], ['teams', 'seeded', undefined]]);
});

void test('generation bounds include retries, impossible unique keys and unsafe seeds', async () => {
  const { generateRows, maxTableRows } = await import('../src/seed/generate.ts');
  const flags = table('flags', [column('active', 'bool')], { unique: [unique('active')] });
  assert.deepEqual(generateRows(flags, 0, 1), []);
  for (const count of [-1, 0.5, maxTableRows + 1]) {
    assert.throws(() => generateRows(flags, count, 1), { code: 'SEED_LIMIT' });
  }
  assert.throws(() => generateRows(flags, 1, Number.MAX_SAFE_INTEGER + 1), { code: 'SEED_LIMIT' });
  assert.throws(() => generateRows(flags, 3, 1), { code: 'SEED_UNIQUE_LIMIT' });
  const wide = table('wide', Array.from({ length: 101 }, (_, i) => column(String(i), 'bool', { generated: true })));
  assert.throws(() => generateRows(wide, maxTableRows, 1), { code: 'SEED_GENERATION_LIMIT' });
});

void test('nullable cycles and overlapping references respect match and uniqueness policies', async () => {
  const { generateRows, orderTables } = await import('../src/seed/generate.ts');
  const a = table('a', [column('x', 'int4')], { foreignKeys: [fk(['x'], 'b', ['x'])] });
  const b = table('b', [column('x', 'int4', { notNull: false })], {
    foreignKeys: [{ ...fk(['x'], 'a', ['x']), match: 'full' }], unique: [unique('x')],
  });
  assert.deepEqual(orderTables([a, b]), [b, a]);
  assert.deepEqual(generateRows(b, 2, 1), [{ x: null }, { x: null }]);
  b.unique = [{ columns: ['x'], nullsNotDistinct: true }];
  assert.throws(() => generateRows(b, 2, 1), { code: 'SEED_UNIQUE_LIMIT' });
  const twin = table('twin', [column('x', 'int4')], {
    unique: [unique('x')], foreignKeys: [fk(['x'], 'a', ['x']), fk(['x'], 'b', ['x'])],
  });
  assert.deepEqual(generateRows(twin, 1, 3, [[[7]], [[null], [7]]]), [{ x: 7 }]);
  assert.throws(() => generateRows(twin, 1, 3, [[[7]], [[8]]]), { code: 'SEED_UNIQUE_LIMIT' });
  assert.throws(() => generateRows(twin, 2, 3, [[[7]], [[7]]]), { code: 'SEED_UNIQUE_LIMIT' });
});

void test('seed policy applies catalog, partition and aggregate limits before inserting', async () => {
  const { seedWith, maxTables } = await import('../src/seed/steps.ts');
  const { maxTotalRows, maxTableRows } = await import('../src/seed/generate.ts');
  const model: Table[] = Array.from({ length: maxTables + 1 }, (_, i) => table(String(i), [column('id', 'int4')]));
  const writes: string[] = [];
  const dialect: Seeder<void> = {
    type: 'memory', label: 'Memory', connect() {}, catalog: async () => model,
    hasRows: async () => false, readable: () => false, excluded: () => undefined,
    keys: async () => assert.fail('unreadable keys'),
    insert: async (_, target, rows) => {
      writes.push(target.name);
      return { status: 'seeded', rows: target.name === 'wrong' ? 0 : rows.length };
    },
  };
  const report: Report = { seed: 12, tables: [] };
  const run = (tables: import('../src/seed/contracts.ts').Settings['tables']) =>
    seedWith(dialect, { schemas: ['public', 'z'], rows: maxTableRows, tables }, report,
      () => assert.fail('unexpected execution'), AbortSignal.timeout(5000));
  await assert.rejects(run({}), { code: 'SEED_CATALOG_LIMIT' });
  assert.equal(report.tables.length, 0);
  model.length = maxTotalRows / maxTableRows + 1;
  model.unshift(table('parent', [], { schema: 'z', oid: 1 }), table('partition', [], { ancestors: [1] }));
  await assert.rejects(run({ 'public.partition': { skip: 'external' }, 'z.parent': { rows: 1 } }),
    { code: 'SEED_TABLE_FAILED' });
  assert.equal(writes.length, 10);
  assert.equal(report.tables.at(-1)?.reason, 'SEED_PARTITION_POLICY');
  assert.equal(report.tables.filter(row => row.reason === 'SEED_TOTAL_LIMIT').length, 1);
  model.splice(0, model.length, table('wrong', [column('id', 'int4')], { foreignKeys: [fk(['id'], 'missing', ['id'])] }));
  report.tables.length = 0;
  await assert.rejects(run({}), { code: 'SEED_RESPONSE' });
  assert.equal(writes.at(-1), 'wrong');
});

void test('generation orders required cycles and respects unavailable and conflicting keys', async () => {
  const { generateRows, orderTables } = await import('../src/seed/generate.ts');
  const cycle = ['b', 'a'].map(name => table(name, [column('id', 'int4')],
    { foreignKeys: [fk(['id'], name === 'b' ? 'a' : 'b', ['id'])] }));
  assert.deepEqual(orderTables(cycle).map(row => row.name), ['a', 'b']);
  const model = table('self', [column('id', 'int4', { identity: true }),
    column('parent', 'int4', { notNull: false }), column('state', 'enum', { labels: [], notNull: false })],
  { foreignKeys: [fk(['id'], 'other', ['id']), fk(['parent'], 'self', ['id'])] });
  assert.deepEqual(generateRows(model, 1, 7), [{ parent: null, state: null }]);
  const shared = table('refs', [column('key', 'int4', { notNull: false })],
    { foreignKeys: ['a', 'b'].map(name => fk(['key'], name, ['id'])) });
  assert.throws(() => generateRows(shared, 1, 7, [[[5]], []]), { code: 'SEED_UNIQUE_LIMIT' });
});
