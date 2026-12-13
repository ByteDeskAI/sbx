import type { Column, ColumnType, ForeignKey } from './contracts.ts';
import type { Data } from '../compose/yaml.ts';
import { required, nameOf, numberOf, sorted, entry, rows as resultRows } from './model.ts';
import type { Execute } from './client.ts';
import type { Table, Row, Settings, Report, Seeder, Sql } from './contracts.ts';
import { RunError } from '../run/errors.ts';
import { commandClient, plainTimestamp, replyRows, sqlText } from './client.ts';
import { GenerationError, maxTableRows } from './generate.ts';
import { maxTables, seedWith } from './steps.ts';

type LocalTable = Omit<Table, 'columns'> & { columns: (Column & { pk?: number; declared?: string })[]; primary?: string[] };
type Key = Omit<ForeignKey, 'references'> & { references: (string | null)[] };
const schema = 'main';
const databaseFile = /^\/[^\0]{1,511}$/;
const number = /^-?\d+(?:\.\d+)?$/;
const numbers = ['int2', 'int4', 'int8', 'numeric', 'float4', 'float8'];

export const identifier = (value: string): string => '"' + sqlText(value).replaceAll('"', '""') + '"';
// SQLite has no escape character inside a string, so a doubled quote is the only rule.
const quoted = (text: string) => "'" + sqlText(text).replaceAll("'", "''") + "'";

export function literal(value: unknown, column?: ColumnType): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new GenerationError('SEED_INVALID_VALUE');
    return String(value);
  }
  const text = sqlText(String(value));
  if (column?.type === 'bytea' && /^\\x(?:[0-9a-f]{2})*$/i.test(text)) return "X'" + text.slice(2) + "'";
  // A bare number keeps its storage class in a column without a declared type.
  if (numbers.includes(column?.type ?? '') && number.test(text)) return text;
  return quoted(column?.type === 'timestamp' ? plainTimestamp(text) : text);
}

const named: Record<string, string> = {
  BOOL: 'bool', BOOLEAN: 'bool', DATE: 'date', TIME: 'time', DATETIME: 'timestamp', TIMESTAMP: 'timestamp',
  UUID: 'uuid', GUID: 'uuid', JSON: 'json', JSONB: 'json',
};

// Maps a declared type to the generator's type names. SQLite stores any value in any column, so the
// declared name only says what the app expects. A few common names are read first. They all have
// NUMERIC affinity, so the affinity rules that follow, in SQLite's own order, never contradict them.
export function columnType(declared: unknown): ColumnType {
  const text = String(declared ?? '').trim().toUpperCase();
  const [, first, second] = /\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(text) ?? [];
  const base = text.replace(/\(.*$/s, '').trim();
  if (named[base]) return { type: named[base] };
  if (text.includes('INT')) {
    return { type: /BIGINT|INT8/.test(base) ? 'int8' : /SMALLINT|TINYINT|INT2/.test(base) ? 'int2' : 'int4' };
  }
  if (/CHAR|CLOB|TEXT/.test(text)) return first ? { type: 'varchar', length: Number(first) } : { type: 'text' };
  if (text.includes('BLOB')) return { type: 'bytea' };
  // A column without a type has BLOB affinity and keeps what it is given. Text is the common use.
  if (!text) return { type: 'text' };
  if (/REAL|FLOA|DOUB/.test(text)) return { type: 'float8' };
  return first ? { type: 'numeric', precision: Number(first), scale: Number(second ?? 0) } : { type: 'numeric' };
}

const qualified = ({ name }: Table) => identifier(schema) + '.' + identifier(name);

// pragma_table_list needs SQLite 3.37. It tells virtual and shadow tables from ordinary ones.
const listed = (types: string) => `t.schema = '${schema}' AND t.type IN (${types}) AND substr(t.name, 1, 7) <> 'sqlite_'`;
const catalogSQL = [
  `SELECT json_array('table', t.name, t.type, t.wr) FROM pragma_table_list t
    WHERE ${listed("'table', 'virtual', 'shadow'")} ORDER BY t.name LIMIT ${maxTables + 1}`,
  `SELECT json_array('column', t.name, c.name, c.type, c."notnull", c.dflt_value IS NOT NULL, c.pk, c.hidden)
    FROM pragma_table_list t, pragma_table_xinfo(t.name) c WHERE ${listed("'table'")} ORDER BY t.name, c.cid`,
  `SELECT json_array('index', t.name, i.name, x.name)
    FROM pragma_table_list t, pragma_index_list(t.name) i, pragma_index_info(i.name) x
    WHERE ${listed("'table'")} AND i."unique" = 1 AND i.partial = 0 ORDER BY t.name, i.name, x.seqno`,
  `SELECT json_array('key', t.name, f.id, f."table", f."from", f."to")
    FROM pragma_table_list t, pragma_foreign_key_list(t.name) f WHERE ${listed("'table'")} ORDER BY t.name, f.id, f.seq`,
].join(';\n');



// Builds the table model from the tagged catalog rows.
export function catalogModel(rows: Data[][]): Table[] {
  const model = new Map<string, LocalTable>();
  const indexes = new Map<Table, Map<string, (string | null)[]>>();
  const keys = new Map<Table, Map<number, Key>>();
  for (const [tag, relation, ...rest] of rows) {
    const name = nameOf(relation);
    if (tag === 'table') {
      const [kind, withoutRowid] = rest;
      model.set(name, { schema, name, kind: nameOf(kind), withoutRowid: withoutRowid === 1, columns: [], unique: [], foreignKeys: [] });
      continue;
    }
    const table = model.get(name);
    if (!table) continue;
    if (tag === 'column') {
      const [column, declared, notNull, hasDefault, pk, hidden] = rest;
      if (hidden === 1) continue; // A hidden column of a virtual table.
      table.columns.push({
        name: nameOf(column), notNull: notNull === 1, default: hasDefault === 1, identity: false, generated: Number(hidden) > 1, pk: Number(pk),
        declared: String(declared ?? '').trim().toUpperCase(), ...columnType(declared),
      });
    } else if (tag === 'index') {
      const [index, column] = rest;
      entry(indexes, table, nameOf(index), []).push(column === null ? null : nameOf(column)); // An expression has no column name.
    } else if (tag === 'key') {
      const [id, target, from, to] = rest;
      const key = entry(keys, table, required(numberOf(id) ?? undefined), { schema, table: nameOf(target), match: 'simple', columns: [], references: [] });
      key.columns.push(nameOf(from));
      key.references.push(to === null ? null : nameOf(to));
    }
  }
  // SQLite matches table names without regard to ASCII case.
  const byName = new Map([...model.values()].map((table) => [table.name.toLowerCase(), table]));
  for (const table of model.values()) {
    const primary = table.columns.filter(({ pk }) => (pk ?? 0) > 0).toSorted((a, b) => (a.pk ?? 0) - (b.pk ?? 0));
    // An INTEGER PRIMARY KEY is the rowid. SQLite assigns it when the insert leaves it out.
    if (primary.length === 1 && required(primary[0]).declared === 'INTEGER' && !table.withoutRowid) required(primary[0]).identity = true;
    table.primary = primary.map(({ name }) => name);
    table.unique = sorted(indexes.get(table)).flatMap((columns) => columns.every((value): value is string => value !== null) ? [{ columns, nullsNotDistinct: false }] : []);
  }
  for (const table of model.values()) {
    table.foreignKeys = sorted(keys.get(table)).map((key) => {
      const target = byName.get(String(key.table).toLowerCase());
      // A key that names no parent column refers to the parent's primary key.
      const references = key.references.every((item): item is string => item !== null) ? key.references : target?.primary ?? [];
      return { ...key, table: target?.name ?? key.table, references: references.length === key.columns.length ? references : [] };
    });
    for (const column of table.columns) {
      delete column.pk;
      delete column.declared;
    }
  }
  return [...model.values()].map(({ primary, ...table }) => table);
}

const existsSQL = (table: Table) => `SELECT json_array(EXISTS (SELECT 1 FROM ${qualified(table)}))`;

function keysSQL(table: Table, columns: string[]) {
  // Text keeps exact numerics. Bytes use the generator's \x form.
  const values = columns.map((name) => `CASE typeof(${identifier(name)}) WHEN 'blob'
    THEN '\\x' || lower(hex(${identifier(name)})) ELSE CAST(${identifier(name)} AS TEXT) END`);
  return `SELECT json_array(${values.join(', ')}) FROM ${qualified(table)}
    WHERE ${columns.map((name) => identifier(name) + ' IS NOT NULL').join(' AND ')}
    ORDER BY ${columns.map(identifier).join(', ')} LIMIT ${maxTableRows}`;
}

// The insert reads its rows from a VALUES list so that one statement can also test that the table is
// still empty. A row made only of defaults names the rowid, which SQLite then assigns.
export function buildInsert(table: Table, rows: Row[]): string {
  if (!rows.length) return '';
  const types = new Map(table.columns?.map((column) => [column.name, column]));
  const columns = Object.keys(required(rows[0]));
  const empty = ` WHERE NOT EXISTS (SELECT 1 FROM ${qualified(table)})`;
  if (!columns.length) {
    const rowid = ['rowid', '_rowid_', 'oid'].find((alias) => !table.columns?.some(({ name }) => name.toLowerCase() === alias));
    if (table.withoutRowid || !rowid) throw new GenerationError('SEED_TYPE_UNSUPPORTED');
    return `INSERT INTO ${qualified(table)} (${rowid}) SELECT NULL FROM (VALUES ${rows.map(() => '(0)').join(', ')})` + empty;
  }
  const values = rows.map((row) => '(' + columns.map((name) => literal(row[name], types.get(name))).join(', ') + ')');
  return `INSERT INTO ${qualified(table)} (${columns.map(identifier).join(', ')}) SELECT * FROM (VALUES ${values.join(', ')})` + empty;
}

// BEGIN IMMEDIATE takes the write lock, so no other connection can add a row before the commit.
// A failed statement ends the client, which leaves the transaction to be rolled back.
const tableSQL = (table: Table, rows: Row[]) => [
  'BEGIN IMMEDIATE',
  `SELECT json_array('empty', NOT EXISTS (SELECT 1 FROM ${qualified(table)}))`,
  ...(rows.length ? [buildInsert(table, rows), "SELECT json_array('rows', changes())"] : ["SELECT json_array('rows', 0)"]),
  'COMMIT',
].join(';\n');

// Result codes for a constraint, a busy database and a locked table, as the nearest SQLSTATE. Some
// versions of the shell print only the fixed message text.
const states: Record<string, string> = { 19: '23000', 5: 'HYT00', 6: 'HYT00' };
const messages: [RegExp, number][] = [[/ constraint failed\b/, 19], [/\bdatabase (?:table )?is locked\b/, 5]];

function sqlite(settings: Settings, execute: Execute, signal: AbortSignal, timeoutMs?: number): Sql {
  if (typeof settings.file !== 'string' || !databaseFile.test(settings.file)) {
    throw new RunError('SEED_CONNECTION', 'The SQLite database must be an absolute file path inside the container.');
  }
  // mode=rw opens an existing file and never creates one.
  const uri = 'file:' + settings.file.replace(/[%?#]/g, (character) => '%' + character.charCodeAt(0).toString(16)) + '?mode=rw';
  return commandClient({
    client: 'sqlite3',
    // sqlite3 runs an argument that starts with a dot as a shell command, so the SQL starts with a
    // pragma. The rest of the argument is only ever read as SQL. -init keeps a sqliterc file out.
    argv: (sql) => [
      '/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'LC_ALL=C',
      'sqlite3', '-init', '/dev/null', '-batch', '-bail', '-noheader', '-list', '-cmd', '.timeout 5000',
      uri, 'PRAGMA foreign_keys = ON;\n' + sql,
    ],
    reply(result) {
      if (result.code === 0) return replyRows(result.stdout, 'SQLite');
      if (/^env:.*sqlite3/m.test(result.stderr)) {
        throw new RunError('SEED_CLIENT_UNAVAILABLE', 'The owned image needs a usable sqlite3 executable.');
      }
      if (/unable to open database/i.test(result.stderr)) {
        throw new RunError('SEED_CONNECTION', 'Could not open the SQLite database file in the owned container.');
      }
      // The message can quote names and values, so only the result code is read.
      const code = /\((\d+)\)\s*$/m.exec(result.stderr)?.[1] ??
        messages.find(([message]) => message.test(result.stderr))?.[1] ?? result.code;
      throw new RunError('SEED_QUERY', 'SQLite refused a seed query.', { ...(states[code] && { sqlstate: states[code] }) });
    },
  }, execute, signal, timeoutMs);
}

const ordinary = (table: Table) => table.kind === 'table';

// The SQLite dialect. The database is a file in the container, and the sqlite3 shell there is the
// only way in. SQLite has one schema to fill, main.
export const sqliteSeeder = Object.freeze<Seeder>({
  type: 'sqlite',
  label: 'SQLite',
  file: true,
  schemas: () => [schema],
  connect: sqlite,
  catalog: async (query) => catalogModel(resultRows(await query(catalogSQL))),
  hasRows: async (query, table) => Boolean(resultRows(await query(existsSQL(table)))[0]?.[0]),
  keys: async (query, table, columns) => columns.length ? resultRows(await query(keysSQL(table, columns))) : [],
  async insert(query, table, rows) {
    const reply = new Map(resultRows(await query(tableSQL(table, rows))).map(([key, value]) => [key, value]));
    if (reply.get('empty') === 0) return { status: 'existing' };
    const count = reply.get('rows');
    return reply.get('empty') === 1 && typeof count === 'number' ? { status: 'seeded', rows: count } : {};
  },
  readable: ordinary,
  excluded: (table) => ordinary(table) ? undefined : 'SEED_FOREIGN_TABLE',
});

export function seedDatabase(settings: Settings, report: Report, execute: Execute, signal: AbortSignal, timeoutMs?: number): Promise<void> {
  return seedWith(sqliteSeeder, settings, report, execute, signal, timeoutMs);
}
