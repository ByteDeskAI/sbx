import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import planSchema from '../schema/plan-v1.json' with { type: 'json' };
import { compilePlan } from '../src/plan/compiler.js';
import { planReport } from '../src/plan/report.js';
import { runWorkloads } from '../src/run/runtime.js';
import type { TestContext } from 'node:test';
import type { Execute, ExecutionOutput } from '../src/seed/client.ts';
import type { Report } from '../src/seed/contracts.ts';
import { reviewData, readyData, readRecord, stopped, scope, type Active, type SeedRequest } from './seed-contracts.ts';
import * as mysql from '../src/seed/mysql.ts';
import * as sqlite from '../src/seed/sqlite.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.js';

import { planData, populateData } from './seed-contracts.ts';

interface Input { database: string; seeder?: string; file?: string; schemas?: readonly string[]; user?: string; name?: string; tables?: object }
type Fixture = Awaited<ReturnType<typeof fixture>>;
type ExecuteOn = (argv: string[], command: Parameters<Execute>[1], item: Active) => Promise<ExecutionOutput>;
const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));
const hostile = 'é"hi\'`\n\\! inert $$ ; -- /* 表';
const leaked = 'invented-private-row';
const reply = (...rows: unknown[]) => ({ code: 0, stdout: rows.map((row) => JSON.stringify(row)).join('\n') + '\n', stderr: '' });
const outcomes = (report: Report) => report.tables.map(({ table, status, reason, rows, sqlstate }) => [table, status, reason ?? rows, sqlstate]);

async function fixture<T extends object>(t: TestContext, data: T, files: Record<string, string> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-seeders-')));
  t.after(() => rm(base, { force: true, recursive: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = { launcher, grantStore: join(base, 'grants'), executableDirs: [dirname(process.execPath)] };
  await Promise.all([tree, store, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  const overlay = { apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, ...data };
  const save = () => writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay));
  await save();
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(tree, path)), { recursive: true });
    await writeFile(join(tree, path), text);
  }
  const approve = async () => {
    const review = reviewData(await reviewTrust({ tree }, authority));
    await enrollTrust({ tree }, authority, review.reviewId);
    return review;
  };
  return { tree, store, authority, overlay, save, approve };
}

const login = { database: 'kiln', user: 'wren', name: 'shale' };
const seedOverlay = (seed: Input, image = 'postgres:16-alpine') => ({
  services: { kiln: { run: 'container', workload: { image } } }, jobs: { populate: { stage: 'beforeReady', seed } },
});
const plannedSeed = async (t: TestContext, seed: Input, image?: string, files?: Record<string, string>) =>
  planData(await compilePlan(await fixture(t, seedOverlay(seed, image), files))).jobs[0].seed;

void test('MySQL SQL quotes names and values without a backslash, and refuses what it cannot quote', () => {
  const { identifier, literal, buildInsert } = mysql;
  assert.equal(identifier('a`b"c\'d 表\n; --'), '`a``b"c\'d 表\n; --`');
  assert.throws(() => identifier('a\\b'), { code: 'SEED_INVALID_VALUE' });
  assert.throws(() => identifier('a\0b'), { code: 'SEED_INVALID_VALUE' });
  assert.throws(() => literal('x\0y'), { code: 'SEED_INVALID_VALUE' });
  assert.throws(() => literal(Infinity), { code: 'SEED_INVALID_VALUE' });
  assert.equal(literal(null), 'NULL');
  assert.equal(literal('plain text 1.5 {"a":"b"}'), '\'plain text 1.5 {"a":"b"}\'');
  // A quote, a backslash, a line break or a character outside ASCII leaves the quoted form.
  for (const text of ["it's", 'a\\', 'a\nb', 'é', hostile]) {
    assert.equal(literal(text), "_utf8mb4 X'" + Buffer.from(text).toString('hex') + "'");
  }
  assert.equal(literal(true), '1');
  assert.equal(literal(false), '0');
  assert.equal(literal(12.5), '12.5');
  assert.equal(literal('\\x00ff5c27', { type: 'bytea' }), "X'00ff5c27'");
  assert.equal(literal('\\x00ff5c27', { type: 'bytea', length: 2 }), "X'00ff'");
  assert.equal(literal('\\x00ff', { type: 'text' }), "_utf8mb4 X'" + Buffer.from('\\x00ff').toString('hex') + "'");
  assert.equal(literal('0101', { type: 'bit' }), "b'0101'");
  assert.equal(literal('2040-02-29T10:11:12.500Z', { type: 'timestamp', native: 'datetime' }), "'2040-02-29 10:11:12.500'");
  assert.equal(literal('2040-02-29T10:11:12.500', { type: 'timestamp', native: 'timestamp' }), "'2012-02-29 10:11:12.500'");
  assert.equal(literal('2037-12-31T23:59:59.000', { type: 'timestamp', native: 'timestamp' }), "'2037-12-31 23:59:59.000'");
  const sql = buildInsert({ columns: [], schema: 'sh`ale', name: hostile.replaceAll('\\', '') }, [{ 'co`l': hostile, flag: true }]);
  assert.ok(!sql.includes('\\'));
  assert.ok(sql.startsWith('INSERT INTO `sh``ale`.`' + hostile.replaceAll('\\', '').replaceAll('`', '``') + '` (`co``l`, `flag`) VALUES ('));
  assert.ok(sql.endsWith("(_utf8mb4 X'" + Buffer.from(hostile).toString('hex') + "', 1)"));
  assert.throws(() => buildInsert({ columns: [], schema: 'shale', name: 'a\\b' }, [{ x: 1 }]), { code: 'SEED_INVALID_VALUE' });
});

void test('MySQL column types map to the generator names', () => {
  const type = (dataType: string, columnType: string, fields: object = {}) => mysql.columnType({ dataType, columnType, ...fields });
  for (const [input, expected] of [
    [type('tinyint', 'tinyint(1)'), { type: 'bool' }],
    [type('tinyint', 'tinyint unsigned'), { type: 'bool' }],
    [type('smallint', 'smallint'), { type: 'int2' }],
    [type('mediumint', 'mediumint'), { type: 'int4' }],
    [type('int', 'int unsigned'), { type: 'int4' }],
    [type('bigint', 'bigint'), { type: 'int8' }],
    [type('decimal', 'decimal(5,2)', { precision: 5, scale: 2 }), { type: 'numeric', precision: 5, scale: 2 }],
    [type('float', 'float'), { type: 'float4' }],
    [type('double', 'double'), { type: 'float8' }],
    [type('bit', 'bit(10)', { precision: 10 }), { type: 'bit', length: 10 }],
    [type('char', 'char(4)', { length: 4 }), { type: 'bpchar', length: 4 }],
    [type('varchar', 'varchar(12)', { length: 12 }), { type: 'varchar', length: 12 }],
    [type('longtext', 'longtext', { length: 4294967295 }), { type: 'text' }],
    [type('varbinary', 'varbinary(8)', { length: 8 }), { type: 'bytea', length: 8 }],
    [type('blob', 'blob', { length: 65535 }), { type: 'bytea', length: 65535 }],
    [type('date', 'date'), { type: 'date' }],
    [type('time', 'time'), { type: 'time' }],
    [type('datetime', 'datetime(3)'), { type: 'timestamp', native: 'datetime' }],
    [type('timestamp', 'timestamp'), { type: 'timestamp', native: 'timestamp' }],
    [type('json', 'json'), { type: 'json' }],
    [type('uuid', 'uuid'), { type: 'uuid' }],
    [type('enum', "enum('sage','och''re','a,b')"), { type: 'enum', labels: ['sage', "och're", 'a,b'] }],
    [type('set', "set('x','y')"), { type: 'enum', labels: ['x', 'y'] }],
    [type('year', 'year'), { type: 'unsupported' }],
    [type('geometry', 'geometry'), { type: 'unsupported' }],
  ]) assert.deepEqual(input, expected);
});

void test('SQLite SQL quotes names and values, and declared types map by affinity', () => {
  const { identifier, literal, buildInsert, columnType } = sqlite;
  assert.equal(identifier(hostile), '"' + hostile.replaceAll('"', '""') + '"');
  assert.equal(literal(hostile), "'" + hostile.replaceAll("'", "''") + "'");
  assert.throws(() => identifier('a\0b'), { code: 'SEED_INVALID_VALUE' });
  assert.throws(() => literal('x\0y'), { code: 'SEED_INVALID_VALUE' });
  assert.throws(() => literal(NaN), { code: 'SEED_INVALID_VALUE' });
  assert.deepEqual([null, true, false, 7, '42', '4.50', '\\x00ff', '2040-02-29T10:11:12.500Z', '.shell x'].map((value, i) =>
    literal(value, [undefined, undefined, undefined, undefined, { type: 'int8' }, { type: 'numeric' }, { type: 'bytea' }, { type: 'timestamp' }, { type: 'int4' }][i])),
  ['NULL', '1', '0', '7', '42', '4.50', "X'00ff'", "'2040-02-29 10:11:12.500'", "'.shell x'"]);
  assert.equal(literal('42', { type: 'text' }), "'42'");
  const table = { schema: 'main', name: hostile, columns: [{ name: 'c"1', type: 'text' }, { name: 'n', type: 'int4' }] };
  assert.equal(buildInsert(table, [{ 'c"1': hostile, n: 5 }, { 'c"1': null, n: 6 }]),
    `INSERT INTO "main".${identifier(hostile)} ("c""1", "n") SELECT * FROM (VALUES (${literal(hostile)}, 5), (NULL, 6))` +
    ` WHERE NOT EXISTS (SELECT 1 FROM "main".${identifier(hostile)})`);
  // A row of defaults names the rowid, under an alias no column uses.
  assert.match(buildInsert({ schema: 'main', name: 't', columns: [{ name: 'RowID', type: 'int4' }] }, [{}, {}]),
    /^INSERT INTO "main"\."t" \(_rowid_\) SELECT NULL FROM \(VALUES \(0\), \(0\)\) WHERE NOT EXISTS/);
  assert.throws(() => buildInsert({ schema: 'main', name: 't', withoutRowid: true, columns: [] }, [{}]), { code: 'SEED_TYPE_UNSUPPORTED' });
  for (const [declared, expected] of [
    ['INTEGER', { type: 'int4' }], ['int', { type: 'int4' }], ['BIGINT', { type: 'int8' }], ['UNSIGNED BIG INT', { type: 'int4' }],
    ['SMALLINT', { type: 'int2' }], ['TINYINT', { type: 'int2' }], ['INT8', { type: 'int8' }],
    ['TEXT', { type: 'text' }], ['CLOB', { type: 'text' }], ['VARCHAR(12)', { type: 'varchar', length: 12 }],
    ['NCHAR(4)', { type: 'varchar', length: 4 }], ['CHARACTER VARYING', { type: 'text' }],
    ['BLOB', { type: 'bytea' }], ['', { type: 'text' }], [null, { type: 'text' }],
    ['REAL', { type: 'float8' }], ['DOUBLE PRECISION', { type: 'float8' }], ['FLOAT', { type: 'float8' }],
    ['NUMERIC', { type: 'numeric' }], ['DECIMAL(5,2)', { type: 'numeric', precision: 5, scale: 2 }],
    ['DECIMAL(8)', { type: 'numeric', precision: 8, scale: 0 }], ['ANY', { type: 'numeric' }], ['MONEY', { type: 'numeric' }],
    ['BOOLEAN', { type: 'bool' }], ['bool', { type: 'bool' }], ['DATE', { type: 'date' }], ['TIME', { type: 'time' }],
    ['DATETIME', { type: 'timestamp' }], ['timestamp', { type: 'timestamp' }], ['UUID', { type: 'uuid' }], ['JSON', { type: 'json' }],
    // SQLite's own order: INT wins over CHAR, CHAR over BLOB, and BLOB over REAL.
    ['CHARINT', { type: 'int4' }], ['POINT', { type: 'int4' }], ['BLOBTEXT', { type: 'text' }], ['REALBLOB', { type: 'bytea' }],
  ]) assert.deepEqual(columnType(declared), expected, String(declared));
});

const names = ['accounts', 'apple', 'denied', 'filled', 'raced', 'stones', 'swapped', 'trinkets', 'zebra'];
const expectedTables = [
  ['accounts', 'app', undefined, undefined],
  ['apple', 'seeded', 2, undefined],
  ['denied', 'skipped', 'SEED_REFUSED', '23000'],
  ['filled', 'skipped', 'SEED_NOT_EMPTY', undefined],
  ['raced', 'skipped', 'SEED_NOT_EMPTY', undefined],
  ['stones', 'seeded', 2, undefined],
];

// A MySQL server that answers by the text of each statement. `apple` refers to `zebra`, and
// `trinkets` to the filled table.
function fakeMysql() {
  const calls: string[] = [];
  const stamp = '2026-01-02 03:04:05';
  const catalog = [
    ...names.map((name) => ['table', 'shale', name, stamp]),
    ...names.map((name) => ['column', 'shale', name, 'token', 'int', 'int', 1, 0, 0, 0, null, 10, 0]),
    ['column', 'shale', 'apple', 'zebra', 'varbinary', 'varbinary(4)', 1, 0, 0, 0, 4, null, null],
    ['column', 'shale', 'peek', 'token', 'int', 'int', 1, 0, 0, 0, null, 10, 0],
    ['index', 'shale', 'zebra', 'PRIMARY', 'token', null],
    ['index', 'shale', 'stones', 'prefix', 'token', 4],
    ['key', 'shale', 'apple', 'apple_zebra', 'zebra', 'shale', 'zebra', 'token'],
    ['key', 'shale', 'trinkets', 'trinkets_filled', 'token', 'annex', 'depot', 'code'],
  ];
  const execute: Execute = async (argv) => {
    assert.deepEqual(argv.slice(0, 2), ['/bin/sh', '-c']);
    assert.deepEqual(argv.slice(3, 6), ['sbx-seed', 'wren', 'shale']);
    assert.equal(argv.length, 7);
    const script = argv[2];
    assert.ok(script && argv[6]);
    for (const option of ['--no-defaults', '--protocol=SOCKET', '--socket=/var/run/mysqld/mysqld.sock', '--binary-mode',
      '--user="$1"', '--database="$2"', '--execute="$3"', 'MYSQL_PWD', 'command unset']) assert.ok(script.includes(option), option);
    assert.ok(!argv.some((part) => /password=|-p\b|outside\.invalid/.test(part.replace(script, ''))));
    const sql = argv[6];
    assert.ok(!sql.includes('\\'), 'The statement holds a backslash.');
    assert.match(sql, /^SET SESSION lock_wait_timeout = 5, innodb_lock_wait_timeout = 5, /);
    assert.match(sql, /\/\*!50708 SET SESSION max_execution_time = \d+ \*\/;\n\/\*M!100101 SET SESSION max_statement_time = \d+ \*\//);
    calls.push(sql);
    if (sql.includes('information_schema.COLUMNS')) return reply(...catalog);
    const locked = /LOCK TABLES `shale`\.`(\w+)` WRITE/.exec(sql)?.[1];
    if (locked === 'denied') {
      return { code: 1, stdout: '', stderr: `ERROR 1062 (23000) at line 9: Duplicate entry '${leaked}' for key 'denied.PRIMARY'\n` };
    }
    if (locked) return reply([{ raced: 'existing', swapped: 'unsafe' }[locked] ?? 'seeded', locked === 'raced' ? 0 : 2, 1]);
    if (sql.includes('CAST(') || sql.includes('HEX(')) return reply(['4815'], ['\\x00ff5c27']);
    return reply([sql.includes('`filled`') ? 1 : 0]);
  };
  return { calls, execute };
}

void test('MySQL seeds in foreign-key order and reports each table without row values', async () => {
  const { calls, execute } = fakeMysql();
  const report: Report = { seed: 9, tables: [] };
  await mysql.seedDatabase({ user: 'wren', name: 'shale', schemas: ['shale'], rows: 2,
    tables: { 'shale.accounts': { app: true } } }, report, execute, new AbortController().signal);
  assert.deepEqual(outcomes(report), [...expectedTables, ['swapped', 'skipped', 'SEED_UNSAFE_TABLE', undefined],
    ['trinkets', 'seeded', 2, undefined], ['zebra', 'seeded', 2, undefined]]);
  assert.ok(!JSON.stringify(report).includes(leaked));
  assert.ok(calls[0]);
  assert.match(calls[0], /TABLE_SCHEMA IN \('shale'\) AND TABLE_SCHEMA NOT IN \('information_schema', 'mysql', 'performance_schema', 'sys'\)/);
  const inserts = calls.filter((sql) => sql.includes('LOCK TABLES')).map((sql) => /LOCK TABLES `shale`\.`(\w+)`/.exec(sql)?.[1]);
  assert.ok(inserts.indexOf('zebra') < inserts.indexOf('apple'), inserts.join(' '));
  assert.ok(!inserts.includes('filled') && !inserts.includes('accounts'));
  const apple = calls.find((sql) => sql.includes('LOCK TABLES `shale`.`apple`'));
  // The write is guarded by the table's identity and its emptiness, inside the lock.
  assert.ok(apple);
  assert.match(apple, /SET autocommit = 0;\nLOCK TABLES `shale`\.`apple` WRITE;\nSET @sbx_status = CASE WHEN NOT \(\(SELECT COUNT\(\*\)/);
  assert.ok(apple.includes("<=> '2026-01-02 03:04:05') = 1) THEN 'unsafe'"));
  assert.match(apple, /WHEN EXISTS \(SELECT 1 FROM `shale`\.`apple`\) THEN 'existing' ELSE 'seeded' END/);
  // The key read from zebra is reused, and a binary column takes it as bytes.
  assert.ok(apple);
  assert.match(apple, /INSERT INTO `shale`\.`apple` \(`token`, `zebra`\) VALUES \(\d+, (?:''4815''|X''00ff5c27'')\)/);
  // A table in another database is read for its keys and never listed or written.
  assert.ok(calls.some((sql) => sql.includes('FROM `annex`.`depot`') && sql.includes('1 = 1')));
  assert.ok(!report.tables.some(({ schema }) => schema === 'annex'));
});

void test('the MySQL client maps timeouts, logins and a missing client to stable codes', async () => {
  const signal = new AbortController().signal;
  const run = (execute: Execute, at = signal, timeoutMs?: number) => mysql.seedDatabase({ user: 'wren', name: 'shale', schemas: ['shale'], rows: 1, tables: {} },
    { seed: 1, tables: [] }, execute, at, timeoutMs);
  for (const [code, stderr, expected] of [
    [1, 'ERROR 3024 (HY000) at line 4: Query execution was interrupted, maximum statement execution time exceeded', 'JOB_TIMEOUT'],
    [1, 'ERROR 1969 (70100) at line 4: Query execution was interrupted (max_statement_time exceeded)', 'JOB_TIMEOUT'],
    [1, "ERROR 1045 (28000): Access denied for user 'wren'@'localhost' (using password: NO)", 'SEED_PASSWORD_REQUIRED'],
    [1, "ERROR 2002 (HY000): Can't connect to local MySQL server through socket", 'SEED_CONNECTION'],
    [1, "ERROR 1049 (42000): Unknown database 'shale'", 'SEED_CONNECTION'],
    [1, "ERROR 1146 (42S02) at line 4: Table 'shale.t' doesn't exist", 'SEED_QUERY'],
    [127, 'sbx-seed: exec: line 13: mariadb: not found', 'SEED_CLIENT_UNAVAILABLE'],
  ] as const) await assert.rejects(run(async () => ({ code, stderr, stdout: '' })), { code: expected }, stderr);
  await assert.rejects(run(async () => { throw Object.assign(new Error('no shell'), { code: 'ENGINE_EXEC_START' }); }),
    { code: 'SEED_CLIENT_UNAVAILABLE' });
  await assert.rejects(run(async () => ({ code: 0, stdout: 'not json', stderr: '' })), { code: 'SEED_RESPONSE' });
  assert.throws(() => mysql.mysqlSeeder.connect({ user: 'wren', name: 'shale --host=outside.invalid', schemas: ['shale'], tables: {}, rows: 1 }, () => assert.fail('unexpected command'), signal), { code: 'SEED_CONNECTION' });
  const waiting: Execute = (_argv, command) => new Promise((_resolve, reject) =>
    command.signal.addEventListener('abort', () => reject(command.signal.reason), { once: true }));
  await assert.rejects(run(waiting, signal, 20), { code: 'JOB_TIMEOUT' });
  const stop = new AbortController();
  const stopped = new Error('stopped by the test');
  setTimeout(() => stop.abort(stopped), 10);
  await assert.rejects(run(waiting, stop.signal), stopped);
  await assert.rejects(run(() => assert.fail('An aborted job ran a command.'), stop.signal), stopped);
});

function fakeSqlite() {
  const calls: string[] = [];
  const tables = [...names, 'notes'];
  const catalog = [
    ...tables.map((name) => ['table', name, name === 'notes' ? 'virtual' : 'table', 0]),
    ...tables.map((name) => ['column', name, 'token', name === 'zebra' ? 'INT' : 'INTEGER', 1, 0, name === 'zebra' ? 1 : 0, 0]),
    ['column', 'apple', 'zebra', 'INT', 1, 0, 0, 0],
    ['column', 'apple', 'made', 'INT', 0, 0, 0, 2],
    ['column', 'notes', 'rank', '', 0, 0, 0, 1],
    ['index', 'zebra', 'sqlite_autoindex_zebra_1', 'token'],
    ['index', 'stones', 'expression', null],
    // The parent is named in another case and by its primary key.
    ['key', 'apple', 0, 'ZEBRA', 'zebra', null],
    ['key', 'trinkets', 0, 'filled', 'token', 'token'],
  ];
  const execute: Execute = async (argv) => {
    assert.deepEqual(argv.slice(0, 4), ['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'LC_ALL=C']);
    assert.deepEqual(argv.slice(4, -2), ['sqlite3', '-init', '/dev/null', '-batch', '-bail', '-noheader', '-list', '-cmd', '.timeout 5000']);
    assert.equal(argv.at(-2), 'file:/data/app%3f %23%25.db?mode=rw');
    const sql = argv.at(-1);
    assert.ok(sql);
    // An argument that starts with a dot would run as a shell command.
    assert.ok(sql.startsWith('PRAGMA foreign_keys = ON;\n'));
    calls.push(sql);
    if (sql.includes('pragma_table_list')) return reply(...catalog);
    const written = /BEGIN IMMEDIATE;\nSELECT json_array\('empty', NOT EXISTS \(SELECT 1 FROM "main"\."(\w+)"\)\)/.exec(sql)?.[1];
    if (written === 'denied') {
      return { code: 19, stdout: '["empty",1]\n', stderr: `Runtime error near line 4: CHECK constraint failed: ${leaked} (19)\n` };
    }
    if (written === 'swapped') return { code: 5, stdout: '', stderr: 'Error: stepping, database is locked (5)\n' };
    // A newer shell names the argument and gives no result code.
    if (written === 'trinkets') return { code: 1, stdout: '', stderr: `Error in 6th command line argument: UNIQUE constraint failed: ${leaked}\n` };
    if (written) return written === 'raced' ? reply(['empty', 0], ['rows', 0]) : reply(['empty', 1], ['rows', 2]);
    if (sql.includes('CAST(')) return reply(['4815']);
    return reply([sql.includes('"filled"') ? 1 : 0]);
  };
  return { calls, execute };
}

void test('SQLite seeds in foreign-key order and reports each table without row values', async () => {
  const { calls, execute } = fakeSqlite();
  const report: Report = { seed: 9, tables: [] };
  await sqlite.seedDatabase({ file: '/data/app? #%.db', schemas: ['main'], rows: 2, tables: { 'main.accounts': { app: true } } },
    report, execute, new AbortController().signal);
  assert.deepEqual(outcomes(report), [...expectedTables.slice(0, 4), ['notes', 'skipped', 'SEED_FOREIGN_TABLE', undefined],
    ...expectedTables.slice(4), ['swapped', 'skipped', 'SEED_REFUSED', 'HYT00'], ['trinkets', 'skipped', 'SEED_REFUSED', '23000'], ['zebra', 'seeded', 2, undefined]]);
  assert.ok(report.tables.every(({ schema }) => schema === 'main'));
  assert.ok(!JSON.stringify(report).includes(leaked));
  const inserts = calls.flatMap((sql) => /INSERT INTO "main"\."(\w+)"/.exec(sql)?.[1] ?? []);
  assert.ok(inserts.indexOf('zebra') < inserts.indexOf('apple'), inserts.join(' '));
  assert.ok(!inserts.some((name) => ['filled', 'accounts', 'notes'].includes(name)));
  const apple = calls.find((sql) => sql.includes('INSERT INTO "main"."apple"'));
  // The generated column is left out, and the key read from zebra's primary key is reused as a number.
  assert.ok(apple);
  assert.match(apple, /INSERT INTO "main"\."apple" \("token", "zebra"\) SELECT \* FROM \(VALUES \(\d+, 4815\), \(\d+, 4815\)\)/);
  assert.ok(apple.endsWith(` WHERE NOT EXISTS (SELECT 1 FROM "main"."apple");\nSELECT json_array('rows', changes());\nCOMMIT`));
  // An INTEGER PRIMARY KEY is the rowid, so SQLite assigns it. Zebra's INT key is written.
  const model = sqlite.catalogModel([['table', 't', 'table', 0], ['column', 't', 'id', 'integer', 0, 0, 1, 0],
    ['table', 'w', 'table', 1], ['column', 'w', 'id', 'INTEGER', 1, 0, 1, 0]]);
  assert.deepEqual(model.map(({ columns }) => columns[0]?.identity), [true, false]);
  assert.match(calls.find((sql) => sql.includes('INSERT INTO "main"."zebra"')) ?? '', /\("token"\) SELECT/);
});

void test('the SQLite client maps a missing file, a missing client, the deadline and cancellation', async () => {
  const signal = new AbortController().signal;
  const run = (execute: Execute, at = signal, timeoutMs?: number, file = '/data/app.db') => sqlite.seedDatabase(
    { file, schemas: ['main'], rows: 1, tables: {} }, { seed: 1, tables: [] }, execute, at, timeoutMs);
  for (const [code, stderr, expected] of [
    [1, 'Error: unable to open database "file:/data/app.db?mode=rw": unable to open database file', 'SEED_CONNECTION'],
    [127, 'env: can\'t execute \'sqlite3\': No such file or directory', 'SEED_CLIENT_UNAVAILABLE'],
    [1, 'env: sqlite3: No such file or directory', 'SEED_CLIENT_UNAVAILABLE'],
    [1, 'Parse error near line 2: no such table: pragma_table_list', 'SEED_QUERY'],
  ] as const) await assert.rejects(run(async () => ({ code, stderr, stdout: '' })), { code: expected }, stderr);
  for (const file of ['app.db', '', '/data/a\0b', '/' + 'a'.repeat(600)]) {
    await assert.rejects(async () => run(() => assert.fail('ran'), signal, undefined, file), { code: 'SEED_CONNECTION' });
  }
  await assert.rejects(run(async () => reply()), { code: 'SEED_NO_TABLES' });
  const waiting: Execute = (_argv, command) => new Promise((_resolve, reject) =>
    command.signal.addEventListener('abort', () => reject(command.signal.reason), { once: true }));
  await assert.rejects(run(waiting, signal, 20), { code: 'JOB_TIMEOUT' });
  const stop = new AbortController();
  const stopped = new Error('stopped by the test');
  setTimeout(() => stop.abort(stopped), 10);
  await assert.rejects(run(waiting, stop.signal), stopped);
});

void test('the plan chooses the seeder: the overlay, then the image recipe, then postgres', async (t) => {
  const percona = '.sbx/recipes/percona.yaml';
  const recipe = (image: string, seeder: string) => `apiVersion: recipe/v1alpha1\nimage: ${image}\ngenerated: []\nseeder: ${seeder}\n`;
  // An earlier plan gains only the seeder.
  assert.deepEqual(await plannedSeed(t, login),
    { schemas: ['public'], seed: 1, rows: 10, tables: {}, database: 'kiln', user: 'wren', name: 'shale', seeder: 'postgres' });
  for (const [seed, image, files, seeder, schemas] of [
    [login, 'busybox:1.37', {}, 'postgres', ['public']],
    [login, 'mysql:8.4', {}, 'mysql', ['shale']],
    [login, 'docker.io/library/mariadb:11', {}, 'mysql', ['shale']],
    [{ ...login, schemas: ['shale', 'annex'] }, 'mysql:8.4', {}, 'mysql', ['shale', 'annex']],
    [{ ...login, seeder: 'postgres' }, 'mysql:8.4', {}, 'postgres', ['public']],
    [{ ...login, seeder: 'mysql' }, 'example.invalid/team/db:1', {}, 'mysql', ['shale']],
    [login, 'percona:8', { [percona]: recipe('percona', 'mysql') }, 'mysql', ['shale']],
    // A repo recipe beats the built-in one for the same image.
    [login, 'postgres:16', { [percona]: recipe('postgres', 'mysql') }, 'mysql', ['shale']],
    [{ database: 'kiln', seeder: 'sqlite', file: '/data/app.db' }, 'busybox:1.37', {}, 'sqlite', ['main']],
    [{ database: 'kiln', file: '/data/app.db' }, 'litebox:1', { [percona]: recipe('litebox', 'sqlite') }, 'sqlite', ['main']],
  ] as const) {
    const planned = await plannedSeed(t, seed, image, files);
    assert.equal(planned.seeder, seeder, image);
    assert.deepEqual(planned.schemas, schemas, image);
  }
  const located = (file: string, line: number) => (error: unknown) => error instanceof Error && 'code' in error && error.code === 'PROVIDER_UNKNOWN' && /No seeder provider is named "oracle"/.test(error.message) &&
    'location' in error && !!error.location && typeof error.location === 'object' && 'file' in error.location &&
    error.location.file === file && 'line' in error.location && typeof error.location.line === 'number' && error.location.line >= line;
  await assert.rejects(plannedSeed(t, { ...login, seeder: 'oracle' }), located('sandbox.yaml', 1));
  await assert.rejects(plannedSeed(t, login, 'percona:8', { [percona]: recipe('percona', 'oracle') }), located('sandbox.yaml', 1));
  for (const [seed, code, image] of [
    [{ ...login, seeder: 'Oracle' }, 'INVALID_OVERLAY'],
    [{ ...login, seeder: 'sqlite' }, 'INVALID_SEED_TARGET'],
    [{ database: 'kiln', seeder: 'sqlite' }, 'INVALID_OVERLAY'],
    [{ database: 'kiln', file: '/data/app.db' }, 'INVALID_SEED_TARGET'],
    [{ database: 'kiln', file: '/data/app.db' }, 'INVALID_SEED_TARGET', 'mysql:8.4'],
    [{ database: 'kiln', seeder: 'sqlite', file: 'data/app.db' }, 'INVALID_OVERLAY'],
    [{ database: 'kiln', seeder: 'sqlite', file: '/data/a\0b' }, 'INVALID_OVERLAY'],
    [{ ...login, seeder: 'sqlite', file: '/data/app.db' }, 'INVALID_OVERLAY'],
    [{ database: 'kiln', seeder: 'sqlite', file: '/data/app.db', schemas: ['temp'] }, 'INVALID_OVERLAY'],
    [{ database: 'kiln', user: 'wren' }, 'INVALID_OVERLAY'],
  ] as const) await assert.rejects(plannedSeed(t, seed, image), { code }, JSON.stringify(seed));
});

void test('plans with each seeder match the published plan schema', async (t) => {
  const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
  ajv.addSchema(planSchema);
  const compiled = ajv.compile({ $ref: `${planSchema.$id}#/definitions/compiled` });
  const report = ajv.compile({ $ref: `${planSchema.$id}#/definitions/report` });
  const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  for (const [seed, image] of [
    [login], [login, 'mysql:8.4'], [{ database: 'kiln', seeder: 'sqlite', file: '/data/app.db', tables: { 'main.notes': { skip: 'app' } } }],
  ] as const) {
    const plan: unknown = await compilePlan(await fixture(t, seedOverlay(seed, image)));
    assert.ok(compiled(json(plan)), ajv.errorsText(compiled.errors));
    assert.ok(report(json(planReport(plan, true))), ajv.errorsText(report.errors));
    assert.equal(planData(planReport(plan, false)).jobs[0].seed.seeder, planData(plan).jobs[0].seed.seeder);
    const { seeder, ...rest } = planData(json(plan)).jobs[0].seed;
    assert.ok(seeder);
    const without = planData(json(plan));
    without.jobs[0].seed = rest;
    assert.equal(compiled(without), false, 'A seed job without a seeder passed.');
    without.jobs[0].seed = { ...rest, seeder, file: '/data/app.db', user: 'wren', name: 'shale' };
    assert.equal(compiled(without), false, 'A seed job with a login and a file passed.');
  }
});

void test('the seeder is part of the reviewed seed capability', async (t) => {
  const f = await fixture(t, seedOverlay({ ...login, schemas: ['shale'] }, 'mysql:8.4'));
  const review = await f.approve();
  assert.equal(scope(review).seeder, 'mysql');
  await checkTrust(f, f.authority);
  // The same settings under another seeder are another capability.
  f.overlay.jobs.populate.seed.seeder = 'postgres';
  await f.save();
  await assert.rejects(checkTrust(f, f.authority), { code: 'TRUST_SEED' });
  assert.equal(scope(await reviewTrust(f, f.authority)).seeder, 'postgres');
  const g = await fixture(t, seedOverlay({ database: 'kiln', seeder: 'sqlite', file: '/data/app.db' }, 'busybox:1.37'));
  assert.deepEqual([scope(await g.approve())].map(({ seeder, file, schemas }) => [seeder, file, schemas]), [['sqlite', '/data/app.db', ['main']]]);
  g.overlay.jobs.populate.seed.file = '/data/other.db';
  await g.save();
  await assert.rejects(checkTrust(g, g.authority), { code: 'TRUST_SEED' });
});

function fakeEngine(execute: ExecuteOn) {
  const objects = new Map<string, Active>();
  return {
    objects,
    identify: async () => 'fake:owned',
    image: async () => ({ id: 'image', volumes: [] }),
    plan: async (requests: SeedRequest[]) => requests.map((request) => ({ ...request, sealed: ['argv', 'env', 'health'] })),
    create: async ({ marks: labels, ...request }: SeedRequest) => {
      const id = 'id-' + (objects.size + 1);
      objects.set(id, { id, labels, running: true, request });
      return { id };
    },
    inspect: async (_kind: string, id: string) => objects.get(id) ?? null,
    start: async () => [],
    remove: async (_kind: string, id: string) => { objects.delete(id); },
    exec: async (id: string, _expected: object, argv: string[], command: Parameters<Execute>[1]) => {
      const item = objects.get(id);
      assert.ok(item);
      return execute(argv, command, item);
    },
  };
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

void test('a run uses the seeder the plan chose, from a repo recipe or the overlay', async (t) => {
  const recipe = 'apiVersion: recipe/v1alpha1\nimage: percona\ngenerated:\n  - {key: MYSQL_ROOT_PASSWORD, bytes: 24, encoding: hex}\nseeder: mysql\n';
  const f = await fixture(t, {
    source: { kind: 'compose', path: 'compose.yaml' },
    jobs: {
      populate: { stage: 'beforeReady', seed: { ...login, rows: 2, tables: { 'shale.accounts': { app: true } } } },
      fill: { stage: 'beforeReady', seed: { database: 'disk', seeder: 'sqlite', file: '/data/app? #%.db', rows: 2 } },
    },
  }, {
    '.sbx/recipes/percona.yaml': recipe,
    'compose.yaml': 'services:\n  kiln:\n    image: percona:8\n  disk:\n    image: busybox:1.37\n',
  });
  await f.approve();
  const servers = { mysql: fakeMysql(), sqlite: fakeSqlite() };
  let password: string | undefined;
  const engine = fakeEngine((argv, command, container) => {
    const generated = container.request.env?.['MYSQL_ROOT_PASSWORD'];
    if (generated) password = generated;
    // The generated password stays in the container's environment. No command line holds it.
    const value = password;
    assert.ok(!value || !argv.some((part) => part.includes(value)));
    return servers[argv[0] === '/bin/sh' ? 'mysql' : 'sqlite'].execute(argv, command);
  });
  const run = await runFixture(f, { engine });
  try {
    assert.ok(password);
    assert.match(password, /^[0-9a-f]{48}$/);
    assert.ok(servers.mysql.calls.length > 5 && servers.sqlite.calls.length > 5);
    const { populate, fill } = run.result.seeds ?? {};
    assert.ok(populate && fill);
    assert.deepEqual(outcomes(populate).slice(0, 6), expectedTables);
    assert.deepEqual(outcomes(fill).slice(1, 4), expectedTables.slice(1, 4));
    assert.ok(!JSON.stringify(run.result).includes(leaked) && !JSON.stringify(run.result).includes(password));
    const record = await readRecord(f.store, run.result.id);
    assert.ok(!JSON.stringify(record).includes(password));
  } finally {
    await run.stop();
    assert.equal(engine.objects.size, 0);
  }
});

// The opt-in tests below use a real engine. Their migration job runs a command in the run's own
// database container, found through the exact container ID in the run journal.
const docker = { skip: process.env['SBX_TEST_DOCKER'] !== '1', timeout: 240_000 };
const socket = process.env['SBX_TEST_DOCKER_SOCKET'] ?? '/var/run/docker.sock';
const modules = [import.meta.resolve('../src/run/docker.ts'), import.meta.resolve('../src/run/store.js')];
const migrationJob = (store: string, workload: string, argv: string[]) => `
  import { dockerBackend } from ${JSON.stringify(modules[0])};
  import { marks, openRunStore } from ${JSON.stringify(modules[1])};
  const run = await (await openRunStore(${JSON.stringify(store)})).read(process.env.SBX_RUN_ID);
  const resource = run.resources.find(({ kind, logical, state }) =>
    kind === 'container' && logical === ${JSON.stringify(workload)} && state === 'recorded');
  const engine = dockerBackend(${JSON.stringify(socket)});
  try {
    if (!resource || await engine.identify() !== run.engine) process.exitCode = 2;
    else {
      const reply = await engine.exec(resource.id, { id: resource.id, labels: marks(run, resource) },
        ${JSON.stringify(argv)}, { timeoutMs: 20_000 });
      if (reply.code !== 0) process.exitCode = 3;
    }
  } finally { engine.close(); }
`;

// Runs the fixture twice on the real engine. Each run returns the seed report and the table contents.
async function seededTwice(_t: TestContext, f: Fixture, workload: string, dump: string[]) {
  const { dockerBackend } = await import('../src/run/docker.ts');
  const { marks } = await import('../src/run/store.js');
  const runs = [];
  for (let iteration = 0; iteration < 2; iteration++) {
    const engine = dockerBackend(socket);
    let session;
    try {
      session = await runFixture(f, { engine });
      const record = await readRecord(f.store, session.result.id);
      const container = record.resources.find(({ kind, logical }) => kind === 'container' && logical === workload);
      assert.ok(container);
      const output = await engine.exec(container.id, { id: container.id, labels: marks(record, container) }, dump, { timeoutMs: 20_000 });
      assert.equal(output.code, 0, output.stderr);
      const entry = session.result.seeds?.['populate'];
      assert.ok(entry);
      runs.push({ tables: entry.tables, contents: output.stdout });
    } finally {
      try {
        if (session) {
          const { record, issues } = await session.stop();
          assert.deepEqual(issues, []);
          for (const { kind, id } of record.resources) assert.equal(await engine.inspect(kind, id), null);
        }
      } finally { engine.close(); }
    }
  }
  assert.deepEqual(runs[0], runs[1]);
  assert.ok(runs[0]);
  return runs[0];
}

const rootClient = 'unset MYSQL_HOST; exec "$(command -v mysql || command -v mariadb)" --no-defaults -uroot -p"$MYSQL_ROOT_PASSWORD" -N shale -e "$1"';

for (const [label, image] of [
  ['MySQL', process.env['SBX_TEST_MYSQL_IMAGE'] ?? 'mysql:8.4'], ['MariaDB', process.env['SBX_TEST_MARIADB_IMAGE'] ?? 'mariadb:11.8'],
] as const) {
  void test(`${label} accepts migrated rows through its socket and repeats them across two runs`, docker, async (t) => {
    const migration = `
      CREATE TABLE guild (a tinyint(1) NOT NULL, b enum('sage','och''re','slate') NOT NULL, label varchar(12) NOT NULL,
        PRIMARY KEY (a,b), UNIQUE KEY guild_label (label));
      CREATE TABLE folio (
        id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, a tinyint(1) NOT NULL, b enum('sage','och''re','slate') NOT NULL,
        tag varchar(8) UNIQUE, cost decimal(5,2) NOT NULL, born date NOT NULL, at_time timestamp DEFAULT CURRENT_TIMESTAMP,
        seen timestamp NOT NULL, moment datetime NOT NULL, big bigint NOT NULL, small smallint NOT NULL, ratio double NOT NULL,
        doc json NOT NULL, raw varbinary(8) NOT NULL, bits bit(10) NOT NULL, body text NOT NULL, code char(4) NOT NULL,
        total decimal(6,2) GENERATED ALWAYS AS (cost + 1) STORED,
        CONSTRAINT folio_guild FOREIGN KEY (a,b) REFERENCES guild(a,b));
      CREATE TABLE ledger (entry int);
      CREATE TRIGGER noted AFTER INSERT ON folio FOR EACH ROW INSERT INTO ledger VALUES (NEW.id);
      CREATE TABLE preface (id int PRIMARY KEY);
      INSERT INTO preface VALUES (415);
      CREATE TABLE appendix (id int PRIMARY KEY, bookmark int NOT NULL, FOREIGN KEY (bookmark) REFERENCES preface(id));
      CREATE TABLE blocked (x int, CHECK (x IS NULL));
      CREATE TABLE shapes (id int PRIMARY KEY, area geometry NOT NULL);
      CREATE TABLE accounts (username varchar(40) PRIMARY KEY);
      CREATE TABLE \`it's "odd" 表\` (\`mark; DROP TABLE guild; --\` varchar(40) PRIMARY KEY);
      INSERT INTO \`it's "odd" 表\` VALUES ('é''\\\\path'), ('$seed$'), ('flint'), ('opal');
      CREATE TABLE errand (\`key\` varchar(40) PRIMARY KEY, FOREIGN KEY (\`key\`) REFERENCES \`it's "odd" 表\`(\`mark; DROP TABLE guild; --\`));
      CREATE VIEW peek AS SELECT * FROM guild;
    `;
    const dump = `SELECT 'guild', a, b, label FROM guild ORDER BY a, b;
      SELECT 'folio', a, b, tag, cost, born, seen, moment, big, small, ratio, HEX(raw), BIN(bits), body, code, total FROM folio ORDER BY id;
      SELECT 'appendix', id, bookmark FROM appendix ORDER BY id; SELECT 'errand', HEX(\`key\`) FROM errand ORDER BY 2;
      SELECT 'counts', (SELECT COUNT(*) FROM ledger), (SELECT COUNT(*) FROM accounts), (SELECT COUNT(*) FROM folio WHERE JSON_VALID(doc))`;
    const f = await fixture(t, {
      services: { kiln: {
        run: 'container', workload: { image },
        // The image first starts a server without TCP to set itself up. A ping over TCP waits for the real one.
        probe: { kind: 'argv', timeoutMs: 120_000, argv: ['sh', '-c',
          '`command -v mysqladmin || command -v mariadb-admin` --no-defaults --protocol=TCP -h127.0.0.1 ping --silent'] },
        addEnv: { MYSQL_ROOT_PASSWORD: 'invented-container-init-only', MYSQL_DATABASE: 'shale', MYSQL_HOST: 'outside.invalid' },
      } },
      jobs: {
        migrate: { stage: 'beforeReady', needs: [{ target: 'kiln', condition: 'healthy' }], argv: [process.execPath, 'app.mjs'] },
        populate: { stage: 'beforeReady', needs: ['migrate'], timeoutMs: 60_000,
          seed: { database: 'kiln', user: 'root', name: 'shale', seed: 58, rows: 4, tables: { 'shale.accounts': { app: true } } } },
      },
    });
    await writeFile(join(f.tree, 'app.mjs'), migrationJob(f.store, 'kiln', ['sh', '-c', rootClient + ' --default-character-set=utf8mb4', 'sh', migration]));
    assert.equal(populateData(await compilePlan(f)).jobs.find(({ id }) => id === 'populate')?.seed?.seeder, 'mysql');
    await f.approve();
    const { tables, contents } = await seededTwice(t, f, 'kiln', ['sh', '-c', rootClient, 'sh', dump]);
    assert.deepEqual(tables.map(({ table, status, reason, rows }) => [table, status, reason ?? rows]), [
      ['accounts', 'app', undefined], ['appendix', 'seeded', 4], ['blocked', 'skipped', 'SEED_REFUSED'],
      ['errand', 'seeded', 4], ['folio', 'seeded', 4], ['guild', 'seeded', 4], ['it\'s "odd" 表', 'skipped', 'SEED_NOT_EMPTY'],
      ['ledger', 'skipped', 'SEED_NOT_EMPTY'], ['preface', 'skipped', 'SEED_NOT_EMPTY'], ['shapes', 'skipped', 'SEED_TYPE_UNSUPPORTED'],
    ]);
    assert.match(tables.find(({ table }) => table === 'blocked')?.sqlstate ?? '', /^(?:HY000|23000)$/);
    const lines = contents.trim().split('\n').map((line) => line.split('\t'));
    assert.deepEqual(Object.fromEntries([...Map.groupBy(lines, ([name]) => String(name))].map(([name, rows]) => [name, rows.length])),
      { guild: 4, folio: 4, appendix: 4, errand: 4, counts: 1 });
    assert.deepEqual(lines.at(-1), ['counts', '4', '0', '4']);
    assert.ok(lines.filter(([name]) => name === 'appendix').every(([, , bookmark]) => bookmark === '415'));
    // The four keys, one with a quote and a backslash, came back unchanged.
    assert.deepEqual(lines.filter(([name]) => name === 'errand').map(([, key]) => Buffer.from(key ?? '', 'hex').toString()).sort(),
      ['$seed$', 'flint', 'opal', "é'\\path"]);
    for (const [, , , , cost, born, seen, moment, , , , raw, bits, , code, total] of lines.filter(([name]) => name === 'folio')) {
      assert.ok(born && seen && moment && raw && bits && code);
      assert.equal(Number(total), Number(cost) + 1);
      assert.match(born + seen + moment, /^\d{4}-\d\d-\d\d(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d){2}$/);
      assert.ok(seen < '2038' && raw.length === 16 && bits.length <= 10 && code.length === 4);
    }
  });
}

void test('SQLite accepts migrated rows in its file and repeats them across two runs', docker, async (t) => {
  const image = process.env['SBX_TEST_SQLITE_IMAGE'] ?? 'keinos/sqlite3:latest';
  const file = '/tmp/app? #%.db';
  const migration = `
    CREATE TABLE guild (a BOOLEAN NOT NULL, label VARCHAR(12) NOT NULL, PRIMARY KEY (a, label), UNIQUE (label));
    CREATE TABLE folio (
      id INTEGER PRIMARY KEY AUTOINCREMENT, a BOOLEAN NOT NULL, label VARCHAR(12) NOT NULL, tag varchar(8) UNIQUE,
      cost DECIMAL(5,2) NOT NULL CHECK (cost > 0), born DATE NOT NULL, at_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      moment DATETIME NOT NULL, big BIGINT NOT NULL, ratio REAL NOT NULL, doc JSON NOT NULL CHECK (json_valid(doc)),
      raw BLOB NOT NULL, body TEXT NOT NULL, untyped NOT NULL, total NUMERIC GENERATED ALWAYS AS (cost + 1) STORED,
      FOREIGN KEY (a, label) REFERENCES guild(a, label));
    CREATE TABLE ledger (entry integer);
    CREATE TRIGGER noted AFTER INSERT ON folio BEGIN INSERT INTO ledger VALUES (NEW.id); END;
    CREATE TABLE preface (id INT PRIMARY KEY);
    INSERT INTO preface VALUES (415);
    CREATE TABLE appendix (id INT PRIMARY KEY, bookmark INT NOT NULL REFERENCES PREFACE) WITHOUT ROWID;
    CREATE TABLE blocked (x integer CHECK (x IS NULL));
    CREATE TABLE onlydefaults (id INTEGER PRIMARY KEY, mark TEXT DEFAULT 'set');
    CREATE TABLE strict_one (id INTEGER PRIMARY KEY, n INT NOT NULL, r REAL NOT NULL, t TEXT NOT NULL, b BLOB NOT NULL) STRICT;
    CREATE TABLE accounts (username TEXT PRIMARY KEY);
    CREATE TABLE "é""chalk
.shell touch /tmp/ran-a-dot-command" ("mark; DROP TABLE guild; --" TEXT PRIMARY KEY);
    INSERT INTO "é""chalk
.shell touch /tmp/ran-a-dot-command" VALUES ('é''\\path'), ('$seed$'), ('flint'), ('opal');
    CREATE TABLE errand ("key" TEXT PRIMARY KEY REFERENCES "é""chalk
.shell touch /tmp/ran-a-dot-command"("mark; DROP TABLE guild; --"));
    CREATE VIEW peek AS SELECT * FROM guild;
  `;
  const dump = `SELECT json_array('guild', a, label) FROM guild ORDER BY label;
    SELECT json_array('folio', a, label, tag, cost, born, moment, big, ratio, json_valid(doc), hex(raw), body, typeof(untyped), total) FROM folio ORDER BY id;
    SELECT json_array('appendix', id, bookmark) FROM appendix ORDER BY id; SELECT json_array('errand', "key") FROM errand ORDER BY 1;
    SELECT json_array('strict', typeof(n), typeof(r), typeof(t), typeof(b)) FROM strict_one;
    SELECT json_array('counts', (SELECT count(*) FROM ledger), (SELECT count(*) FROM accounts), (SELECT count(*) FROM onlydefaults WHERE mark = 'set'))`;
  const f = await fixture(t, {
    source: { kind: 'compose', path: 'compose.yaml' },
    jobs: {
      migrate: { stage: 'beforeReady', needs: ['disk'], argv: [process.execPath, 'app.mjs'] },
      populate: { stage: 'beforeReady', needs: ['migrate'], timeoutMs: 60_000,
        seed: { database: 'disk', seeder: 'sqlite', file, seed: 58, rows: 4, tables: { 'main.accounts': { app: true } } } },
    },
  }, { 'compose.yaml': `services:\n  disk:\n    image: ${image}\n    entrypoint: [sleep, "3600"]\n` });
  await writeFile(join(f.tree, 'app.mjs'), migrationJob(f.store, 'disk', ['sqlite3', '-init', '/dev/null', file, migration]));
  await f.approve();
  const { tables, contents } = await seededTwice(t, f, 'disk',
    ['sh', '-c', 'test ! -e /tmp/ran-a-dot-command && exec sqlite3 -init /dev/null "$1" "$2"', 'sh', file, dump]);
  assert.deepEqual(tables.map(({ schema, table, status, reason, rows, sqlstate }) =>
    [schema, table.split('\n')[0], status, reason ?? rows, sqlstate]), [
    ['main', 'accounts', 'app', undefined, undefined], ['main', 'appendix', 'seeded', 4, undefined],
    ['main', 'blocked', 'skipped', 'SEED_REFUSED', '23000'], ['main', 'errand', 'seeded', 4, undefined],
    ['main', 'folio', 'seeded', 4, undefined], ['main', 'guild', 'seeded', 4, undefined],
    ['main', 'ledger', 'skipped', 'SEED_NOT_EMPTY', undefined],
    ['main', 'onlydefaults', 'seeded', 4, undefined], ['main', 'preface', 'skipped', 'SEED_NOT_EMPTY', undefined],
    ['main', 'strict_one', 'seeded', 4, undefined], ['main', 'é"chalk', 'skipped', 'SEED_NOT_EMPTY', undefined],
  ]);
  const lines = contents.trim().split('\n').map((line) => {
    const row: unknown = JSON.parse(line);
    assert.ok(Array.isArray(row));
    const values: unknown[] = row;
    assert.ok(typeof values[0] === 'string');
    return values;
  });
  assert.deepEqual(Object.fromEntries([...Map.groupBy(lines, ([name]) => String(name))].map(([name, rows]) => [name, rows.length])),
    { guild: 4, folio: 4, appendix: 4, errand: 4, strict: 4, counts: 1 });
  assert.deepEqual(lines.at(-1), ['counts', 4, 0, 4]);
  assert.ok(lines.filter(([name]) => name === 'appendix').every(([, , bookmark]) => bookmark === 415));
  assert.deepEqual(lines.filter(([name]) => name === 'errand').map(([, key]) => key).sort(), ['$seed$', 'flint', 'opal', "é'\\path"]);
  assert.ok(lines.filter(([name]) => name === 'strict').every((row) => row.join() === 'strict,integer,real,text,blob'));
  for (const [, a, , , cost, born, moment, big, , valid, raw, , untyped, total] of lines.filter(([name]) => name === 'folio')) {
    assert.ok(typeof a === 'number' && typeof raw === 'string' && typeof cost === 'number' &&
      typeof born === 'string' && typeof moment === 'string');
    assert.ok([0, 1].includes(a) && Number.isInteger(big) && valid === 1 && raw.length === 24 && untyped === 'text');
    assert.equal(total, cost + 1);
    assert.match(born + ' ' + moment, /^\d{4}-\d\d-\d\d \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
  }
});
