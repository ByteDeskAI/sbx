import assert from 'node:assert/strict';
import test from 'node:test';
import type { Seeder, Settings, Table } from '../src/seed/contracts.ts';
import { maxStatement, type Execute } from '../src/seed/client.ts';
import { catalogModel as mysqlCatalog, columnType, mysqlSeeder as mysql } from '../src/seed/mysql.ts';
import { literal, postgresSeeder as postgres } from '../src/seed/postgres.ts';
import { catalogModel as sqliteCatalog, sqliteSeeder as sqlite } from '../src/seed/sqlite.ts';

const settings: Settings = { name: 'db', user: 'fixture', schemas: ['db'], rows: 1, tables: {} };
const table: Table = { schema: 'db', name: 'items', oid: 42, columns: [] };
const invalid = { code: 'SEED_RESPONSE' };
const catalog = { code: 'SEED_CATALOG' };
const never: Execute = () => assert.fail('unexpected execution');
const signal = new AbortController().signal;

void test('MySQL catalog keeps complete unique keys and deduplicates external tables', () => {
  const model = mysqlCatalog([
    ['table', 'db', 'items', null], ['column', 'db', 'view'],
    ['column', 'db', 'items', 'body', 'text', 'text', 0, 0, 0, 0, null, null, null],
    ['json', 'db', 'items', 'missing'], ['json', 'db', 'items', 'body'],
    ['index', 'db', 'items', 'prefix', 'body', 4], ['index', 'db', 'items', 'expression', null, null],
    ['index', 'db', 'items', 'full', 'body', null],
    ['key', 'db', 'items', 'z', 'zid', 'other', 'parent', 'id'],
    ['key', 'db', 'items', 'a', 'aid', 'other', 'parent', 'id'],
  ]);
  assert.equal(model.length, 2);
  assert.equal(model[0]?.columns[0]?.type, 'json');
  assert.deepEqual(model[0]?.unique, [{ columns: ['body'], nullsNotDistinct: false }]);
  assert.deepEqual(model[0]?.foreignKeys?.map(key => key.columns), [['aid'], ['zid']]);
  assert.deepEqual(model[1], { schema: 'other', name: 'parent', external: true, columns: [], foreignKeys: [], unique: [] });
  assert.deepEqual(columnType({ dataType: 'bit' }), { type: 'bit', length: 1 });
  assert.deepEqual(columnType({ dataType: 'inet4' }), { type: 'inet' });
  assert.deepEqual(columnType({ dataType: 'enum' }), { type: 'unsupported' });
  assert.throws(() => mysqlCatalog([['table', 'db', 'items', 'invalid']]), catalog);
  assert.throws(() => mysqlCatalog([['table', 'db', 'items', 1]]), catalog);
  assert.throws(() => mysqlCatalog([['table', 0, 'items', null]]), invalid);
});

void test('SQLite resolves implicit composite references by primary key order and ignores hidden columns', () => {
  const [parent, child] = sqliteCatalog([
    ['index', 'view'], ['table', 'Parent', 'table', 1], ['table', 'child', 'table', 0],
    ['column', 'Parent', 'b', 'INTEGER', 1, 0, 2, 0], ['column', 'Parent', 'a', 'INTEGER', 1, 0, 1, 0],
    ['column', 'child', 'hidden', 'TEXT', 0, 0, 0, 1], ['column', 'child', 'body', null, 0, 0, 0, 0],
    ['index', 'child', 'expression', null], ['key', 'child', 2, 'PARENT', 'a', null],
    ['key', 'child', 2, 'PARENT', 'b', null], ['key', 'child', 1, 'parent', 'mismatch', null],
    ['key', 'child', 3, 'absent', 'unknown', null],
  ]);
  assert.deepEqual(parent?.columns.map(column => column.identity), [false, false]);
  assert.deepEqual(child?.columns.map(column => column.name), ['body']);
  assert.deepEqual(child?.unique, []);
  assert.deepEqual(child?.foreignKeys?.map(key => [key.table, key.references]),
    [['Parent', []], ['Parent', ['a', 'b']], ['absent', []]]);
  for (const id of [null, 'bad']) {
    assert.throws(() => sqliteCatalog([['table', 't', 'table', 0], ['key', 't', id, 't', 'id', 'id']]), invalid);
  }
});

void test('dialect adapters handle empty requests without inventing successful writes', async () => {
  assert.deepEqual(await sqlite.keys(() => assert.fail(), table, []), []);
  assert.deepEqual(await sqlite.insert(async sql => {
    assert.match(sql, /json_array\('rows', 0\)/);
    return [['empty', 1]];
  }, table, []), {});
  assert.deepEqual(await mysql.insert(async sql => {
    assert.match(sql, /DO 0/);
    return [];
  }, table, []), {});
  await assert.rejects(mysql.keys(async () => [], { ...table, created: 'bad' }, ['id']), catalog);
  const columns = [{ name: 'bin', type: 'bytea' }, { name: 'flag', type: 'bit' }];
  assert.deepEqual(await mysql.keys(async sql => {
    assert.match(sql, /LOWER\(HEX/);
    assert.match(sql, /LPAD\(BIN/);
    assert.match(sql, /CAST\(/);
    assert.match(sql, /<=> NULL/);
    return [['bytes', '1', 'x']];
  }, { ...table, columns, created: null }, ['bin', 'flag', 'other']), [['bytes', '1', 'x']]);
});

void test('PostgreSQL validates table identity and server replies before reporting rows', async () => {
  for (const oid of [0, -1, 1.5, 2 ** 32]) {
    await assert.rejects(postgres.hasRows(() => assert.fail(), { ...table, oid }), catalog);
  }
  assert.throws(() => literal(Infinity), { code: 'SEED_INVALID_VALUE' });
  assert.equal(postgres.excluded({ ...table, partition: true }), 'SEED_PARTITION_CHILD');
  await assert.rejects(postgres.catalog(async () => [{}], settings), invalid);
  await assert.rejects(postgres.keys(async () => [1], table, ['id']), invalid);
  await assert.rejects(postgres.hasRows(async () => 1, table), invalid);
  await assert.rejects(postgres.insert(async () => ({ rows: '1' }), table, []), invalid);
  assert.deepEqual(await postgres.insert(async sql => {
    assert.match(sql, /FOR i IN 1\.\.2 LOOP/);
    assert.match(sql, /DEFAULT VALUES/);
    return { status: 'seeded', rows: 2 };
  }, { ...table, kind: 'p' }, [{}, {}]), { status: 'seeded', rows: 2 });
});

for (const adapter of [mysql, postgres]) {
  void test(adapter.label + ' enforces connection, deadline and statement constraints before execution', async () => {
    assert.throws(() => adapter.connect({ ...settings, name: 'bad name' }, never, signal), { code: 'SEED_CONNECTION' });
    await assert.rejects(adapter.connect(settings, never, signal, 0)('query'), { code: 'JOB_TIMEOUT' });
    await assert.rejects(adapter.connect(settings, never, signal)('x'.repeat(maxStatement + 1)), { code: 'SEED_STATEMENT_LIMIT' });
    const unavailable = Object.assign(new Error('start'), { code: 'ENGINE_EXEC_START' });
    const query = adapter.connect(settings, async () => { throw unavailable; }, signal);
    await assert.rejects(query('query'), { code: adapter === mysql ? 'SEED_CLIENT_UNAVAILABLE' : 'SEED_PSQL_UNAVAILABLE' });
    const other = new Error('interrupted');
    await assert.rejects(adapter.connect(settings, async () => { throw other; }, signal)('query'), other);
  });
}

void test('database failures expose stable codes without echoing client diagnostics', async () => {
  const cases: [Seeder, number, string, string][] = [
    [mysql, 1, 'ERROR 1969 (70100):', 'JOB_TIMEOUT'], [mysql, 1, 'unknown', 'SEED_CONNECTION'],
    [mysql, 1, 'ERROR 1698 (28000):', 'SEED_PASSWORD_REQUIRED'],
    [postgres, 1, 'env: psql', 'SEED_PSQL_UNAVAILABLE'], [postgres, 2, 'no route', 'SEED_CONNECTION'],
    [postgres, 1, 'ERROR: 57014', 'JOB_TIMEOUT'], [postgres, 1, 'unclassified', 'SEED_QUERY'],
    [postgres, 0, '', 'SEED_RESPONSE'],
  ];
  for (const [adapter, code, description, expected] of cases) {
    const query = adapter.connect(settings, async () => ({ code, stdout: 'invalid', stderr: description + ' sample-row' }), signal);
    await assert.rejects(query('query'), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.equal(error.code, expected);
      assert.doesNotMatch(error.message, /sample-row/);
      return true;
    });
  }
});
