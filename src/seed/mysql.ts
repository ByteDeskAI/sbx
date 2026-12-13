import type { ColumnType, ForeignKey } from './contracts.ts';
import type { Data } from '../compose/yaml.ts';
import { required, nameOf, numberOf, sorted, entry, rows as resultRows } from './model.ts';
import type { Execute } from './client.ts';
import type { Table, Row, Settings, Report, Seeder, Sql } from './contracts.ts';
import { RunError } from '../run/errors.ts';
import { commandClient, plainTimestamp, replyRows, sqlText } from './client.ts';
import { GenerationError, maxTableRows, tableKey } from './generate.ts';
import { maxTables, seedWith } from './steps.ts';

interface NativeColumn { dataType: string; columnType?: string; length?: number | null; precision?: number | null; scale?: number | null }
type CatalogTable = Table & { foreignKeys: ForeignKey[] };
const loginName = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/;
const systemSchemas = ['information_schema', 'mysql', 'performance_schema', 'sys'];
const plain = /^[ -&(-[\]-~]*$/; // Printable ASCII without the quote and the backslash.
const created = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;

// The mysql client reads a backslash as an escape inside any quoted text, also inside backticks,
// where the server does not. The SQL sent here therefore never holds a backslash: a name with one
// is refused and a value with one is written in hex.
export function identifier(value: string): string {
  if (sqlText(value).includes('\\')) throw new GenerationError('SEED_INVALID_VALUE');
  return '`' + value.replaceAll('`', '``') + '`';
}

const quoted = (text: string) => plain.test(sqlText(text)) ? "'" + text + "'" : "_utf8mb4 X'" + Buffer.from(text).toString('hex') + "'";

// The calendar repeats every 28 years, so a date past the TIMESTAMP range moves back and stays valid.
const inRange = (text: string) => text.replace(/^(20(?:3[89]|[4-9]\d))(?=-)/, (year) => String(Number(year) - 28));

export function literal(value: unknown, column?: ColumnType): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new GenerationError('SEED_INVALID_VALUE');
    return String(value);
  }
  const text = sqlText(String(value));
  if (column?.type === 'bytea' && /^\\x(?:[0-9a-f]{2})*$/i.test(text)) {
    return "X'" + text.slice(2, 2 + 2 * (column.length ?? Infinity)) + "'";
  }
  if (column?.type === 'bit' && /^[01]+$/.test(text)) return "b'" + text + "'";
  if (column?.type === 'timestamp') {
    const stamp = plainTimestamp(text);
    return quoted(column.native === 'timestamp' ? inRange(stamp) : stamp);
  }
  return quoted(text);
}

const integers: Record<string, string> = { smallint: 'int2', mediumint: 'int4', int: 'int4', integer: 'int4', bigint: 'int8' };
const texts = ['tinytext', 'text', 'mediumtext', 'longtext'];
const binaries = ['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob'];
const same = ['date', 'time', 'json', 'uuid'];

// Maps a column of information_schema.COLUMNS to the generator's type names.
export function columnType({ dataType, columnType: full = '', length, precision, scale }: NativeColumn): ColumnType {
  const type = String(dataType).toLowerCase();
  // The generator's smallest integer exceeds TINYINT, so every TINYINT is filled as a 0 or 1 flag.
  if (type === 'tinyint' || type === 'boolean') return { type: 'bool' };
  if (integers[type]) return { type: integers[type] };
  if (type === 'decimal') return { type: 'numeric', ...(precision !== undefined && { precision }), ...(scale !== undefined && { scale }) };
  if (type === 'float') return { type: 'float4' };
  if (type === 'double') return { type: 'float8' };
  if (type === 'bit') return { type: 'bit', length: precision ?? 1 };
  if (type === 'char') return { type: 'bpchar', ...(length !== undefined && { length }) };
  if (type === 'varchar') return { type: 'varchar', ...(length !== undefined && { length }) };
  if (texts.includes(type)) return { type: 'text' };
  if (binaries.includes(type)) return { type: 'bytea', ...(length !== undefined && { length }) };
  if (type === 'datetime' || type === 'timestamp') return { type: 'timestamp', native: type };
  if (same.includes(type)) return { type };
  if (type === 'inet4') return { type: 'inet' };
  if (type === 'enum' || type === 'set') {
    const labels = [...String(full).matchAll(/'((?:[^']|'')*)'/g)].map(([, label]) => required(label).replaceAll("''", "'"));
    // A SET label cannot hold a comma, so one label is also a valid SET value.
    return labels.length ? { type: 'enum', labels } : { type: 'unsupported' };
  }
  return { type: 'unsupported' };
}

const qualified = ({ schema, name }: Table) => identifier(schema) + '.' + identifier(name);
const list = (values: string[]) => values.map((value) => quoted(value)).join(', ');

function catalogSQL(schemas: string[]) {
  const wanted = (column: string) => `${column} IN (${list(schemas)}) AND ${column} NOT IN (${list(systemSchemas)})`;
  const from = (view: string, column = 'TABLE_SCHEMA') => `FROM information_schema.${view} WHERE ${wanted(column)}`;
  return [
    `SELECT JSON_ARRAY('table', TABLE_SCHEMA, TABLE_NAME, DATE_FORMAT(CREATE_TIME, '%Y-%m-%d %H:%i:%s'))
      ${from('TABLES')} AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${maxTables + 1}`,
    // MariaDB shows a missing default as the text NULL.
    `SELECT JSON_ARRAY('column', TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE = 'NO',
        COLUMN_DEFAULT IS NOT NULL AND COLUMN_DEFAULT <> 'NULL', EXTRA LIKE '%auto_increment%',
        COALESCE(GENERATION_EXPRESSION, '') <> '', CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE)
      ${from('COLUMNS')} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
    `SELECT JSON_ARRAY('index', TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, COLUMN_NAME, SUB_PART)
      ${from('STATISTICS')} AND NON_UNIQUE = 0 ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    `SELECT JSON_ARRAY('key', TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME,
        REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME)
      ${from('KEY_COLUMN_USAGE')} AND REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
    // MariaDB stores JSON as LONGTEXT with a check. Only MariaDB runs this statement.
    `/*M!100500 SELECT JSON_ARRAY('json', CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME)
      ${from('CHECK_CONSTRAINTS', 'CONSTRAINT_SCHEMA')} AND LEVEL = 'Column' AND CHECK_CLAUSE LIKE 'json_valid(%' */`,
  ].join(';\n');
}


const flag = (value: unknown) => value === 1 || value === true;

// Builds the table model from the tagged catalog rows.
export function catalogModel(rows: Data[][]): Table[] {
  const tables = new Map<string, CatalogTable>();
  const at = (schema: string, name: string) => tables.get(tableKey(schema, name));
  const indexes = new Map<Table, Map<string, (string | null)[]>>();
  const keys = new Map<Table, Map<string, ForeignKey>>();
  for (const [tag, db, relation, ...rest] of rows) {
    const schema = nameOf(db);
    const name = nameOf(relation);
    if (tag === 'table') {
      const [stamp] = rest;
      if (stamp !== null && (typeof stamp !== 'string' || !created.test(stamp))) throw new RunError('SEED_CATALOG', 'MySQL returned an invalid table identity.');
      tables.set(tableKey(schema, name), { schema, name, created: stamp, columns: [], unique: [], foreignKeys: [] });
      continue;
    }
    const table = at(schema, name);
    if (!table) continue; // A view, or a table past the limit.
    if (tag === 'column') {
      const [column, dataType, full, notNull, hasDefault, identity, generated, length, precision, scale] = rest;
      table.columns.push({
        name: nameOf(column), notNull: flag(notNull), default: flag(hasDefault), identity: flag(identity), generated: flag(generated),
        ...columnType({ dataType: nameOf(dataType), columnType: nameOf(full), length: numberOf(length),
          precision: numberOf(precision), scale: numberOf(scale) }),
      });
    } else if (tag === 'index') {
      const [index, column, part] = rest;
      // A prefix or an expression is not a unique column.
      entry(indexes, table, nameOf(index), []).push(column === null || part !== null ? null : nameOf(column));
    } else if (tag === 'key') {
      const [constraint, column, targetSchema, target, references] = rest;
      const key = entry(keys, table, nameOf(constraint), { schema: nameOf(targetSchema), table: nameOf(target), match: 'simple', columns: [], references: [] });
      key.columns.push(nameOf(column));
      key.references.push(nameOf(references));
    } else if (tag === 'json') {
      const column = table.columns.find((item) => item.name === rest[0]);
      if (column?.type === 'text') column.type = 'json';
    }
  }
  const model = [...tables.values()];
  for (const table of model) {
    table.unique = sorted(indexes.get(table)).flatMap((columns) => columns.every((value): value is string => value !== null) ? [{ columns, nullsNotDistinct: false }] : []);
    table.foreignKeys = sorted(keys.get(table));
  }
  // A referenced table in another database is read for its keys and never written.
  for (const { foreignKeys } of [...model]) {
    for (const { schema, table: name } of foreignKeys) {
      if (at(schema, name)) continue;
      const external = { schema, name, external: true, columns: [], unique: [], foreignKeys: [] };
      tables.set(tableKey(schema, name), external);
      model.push(external);
    }
  }
  return model;
}

// A table that was dropped and created again has a new creation time.
function unchanged(table: Table) {
  if (table.created === undefined) return '1 = 1';
  if (table.created !== null && !created.test(table.created)) {
    throw new RunError('SEED_CATALOG', 'MySQL returned an invalid table identity.');
  }
  return `(SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${quoted(table.schema)}
    AND TABLE_NAME = ${quoted(table.name)} AND TABLE_TYPE = 'BASE TABLE'
    AND DATE_FORMAT(CREATE_TIME, '%Y-%m-%d %H:%i:%s') <=> ${table.created === null ? 'NULL' : quoted(table.created)}) = 1`;
}

const existsSQL = (table: Table) => `SELECT JSON_ARRAY(EXISTS (SELECT 1 FROM ${qualified(table)}))`;

function keysSQL(table: Table, columns: string[]) {
  const types = new Map(table.columns.map((column) => [column.name, column]));
  // Text keeps exact numerics. Bytes use the generator's \x form, written here without a backslash.
  const values = columns.map((name) => {
    const { type, length } = types.get(name) ?? {};
    if (type === 'bytea') return `CONCAT(CHAR(92 USING utf8mb4), 'x', LOWER(HEX(${identifier(name)})))`;
    if (type === 'bit') return `LPAD(BIN(${identifier(name)} + 0), ${Number(length) || 1}, '0')`;
    return `CAST(${identifier(name)} AS CHAR)`;
  });
  return `SELECT JSON_ARRAY(${values.join(', ')}) FROM ${qualified(table)}
    WHERE ${unchanged(table)} AND ${columns.map((name) => identifier(name) + ' IS NOT NULL').join(' AND ')}
    ORDER BY ${columns.map(identifier).join(', ')} LIMIT ${maxTableRows}`;
}

export function buildInsert(table: Table, rows: Row[]): string {
  if (!rows.length) return '';
  const types = new Map(table.columns?.map((column) => [column.name, column]));
  const columns = Object.keys(required(rows[0]));
  const values = rows.map((row) => '(' + columns.map((name) => literal(row[name], types.get(name))).join(', ') + ')');
  return 'INSERT INTO ' + qualified(table) + ' (' + columns.map(identifier).join(', ') + ') VALUES ' + values.join(', ');
}

// MySQL has no anonymous block, so the branch is a prepared statement chosen by an expression.
// The write lock keeps other sessions out between the empty check and the insert. A failed
// statement ends the client, which closes the session and rolls the transaction back.
function tableSQL(table: Table, rows: Row[]) {
  const insert = buildInsert(table, rows) || 'DO 0';
  const text = (sql: string) => "'" + sql.replaceAll("'", "''") + "'";
  return [
    'SET autocommit = 0',
    `LOCK TABLES ${qualified(table)} WRITE`,
    `SET @sbx_status = CASE WHEN NOT (${unchanged(table)}) THEN 'unsafe'
      WHEN EXISTS (SELECT 1 FROM ${qualified(table)}) THEN 'existing' ELSE 'seeded' END`,
    `SET @sbx_insert = IF(@sbx_status = 'seeded', ${text(insert)}, 'DO 0')`,
    'PREPARE sbx_insert FROM @sbx_insert',
    'EXECUTE sbx_insert',
    `SET @sbx_rows = ${rows.length ? 'ROW_COUNT()' : '0'}`,
    `SET @sbx_end = IF(@sbx_status = 'seeded' AND @sbx_rows <> ${rows.length}, 'ROLLBACK', 'COMMIT')`,
    'PREPARE sbx_end FROM @sbx_end',
    'EXECUTE sbx_end',
    'UNLOCK TABLES',
    "SELECT JSON_ARRAY(@sbx_status, @sbx_rows, @sbx_end = 'COMMIT')",
  ].join(';\n');
}

// The official images set a password for every account, also over the socket. The script takes it
// from the container's own environment, where the image already keeps it, and hands it to the client
// as MYSQL_PWD. It never enters the plan, this process or any argv. Every other variable is dropped
// before the client starts, so the container's environment cannot redirect the connection.
const script = `PATH=/usr/local/bin:/usr/bin:/bin
case "$1" in
  root) set -- "\${MYSQL_ROOT_PASSWORD-\${MARIADB_ROOT_PASSWORD-}}" "$@";;
  *) set -- "\${MYSQL_PASSWORD-\${MARIADB_PASSWORD-}}" "$@";;
esac
for sbx_name in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'); do command unset "$sbx_name" 2>/dev/null; done
unset sbx_name
PATH=/usr/local/bin:/usr/bin:/bin LC_ALL=C
export PATH LC_ALL
if [ -n "$1" ]; then MYSQL_PWD=$1; export MYSQL_PWD; fi
shift
if command -v mysql >/dev/null 2>&1; then sbx_client=mysql; else sbx_client=mariadb; fi
exec "$sbx_client" --no-defaults --protocol=SOCKET --socket=/var/run/mysqld/mysqld.sock --user="$1" --database="$2" \\
  --default-character-set=utf8mb4 --connect-timeout=2 --batch --raw --skip-column-names --binary-mode --skip-reconnect \\
  --execute="$3"`;

// MySQL limits SELECT with max_execution_time, in milliseconds. MariaDB limits every statement with
// max_statement_time, in seconds. Each server runs only its own comment.
const session = (remaining: number) => [
  "SET SESSION lock_wait_timeout = 5, innodb_lock_wait_timeout = 5, time_zone = '+00:00', group_concat_max_len = 4294967295",
  `/*!50708 SET SESSION max_execution_time = ${remaining} */`,
  `/*M!100101 SET SESSION max_statement_time = ${Math.max(1, Math.ceil(remaining / 1000))} */`,
].join(';\n');

function mysql(settings: Settings, execute: Execute, signal: AbortSignal, timeoutMs?: number): Sql {
  if (![settings.user, settings.name].every((name) => typeof name === 'string' && loginName.test(name))) {
    throw new RunError('SEED_CONNECTION', 'The MySQL user and database must be literal names.');
  }
  return commandClient({
    client: 'mysql',
    argv: (sql, remaining) => ['/bin/sh', '-c', script, 'sbx-seed', required(settings.user), required(settings.name), session(remaining) + ';\n' + sql],
    reply(result, late) {
      if (result.code === 0) return replyRows(result.stdout, 'MySQL');
      // The message after the code can quote row values, so only the code and SQLSTATE are read.
      const [, code, state, statement] = /^ERROR (\d+) \(([0-9A-Z]{5})\)( at line \d+)?:/m.exec(result.stderr) ?? [];
      if (['3024', '1969'].includes(code ?? '')) throw late();
      if (statement) throw new RunError('SEED_QUERY', 'MySQL refused a seed query.', { ...(state && { sqlstate: state }) });
      if (['1045', '1698'].includes(code ?? '')) {
        throw new RunError('SEED_PASSWORD_REQUIRED',
          'Use a MySQL user whose password the image keeps in its environment, or one that logs in over the socket without a password.');
      }
      throw new RunError('SEED_CONNECTION', 'Could not connect to MySQL over the owned container socket.');
    },
  }, execute, signal, timeoutMs);
}

// The MySQL and MariaDB dialect. It reaches the database only through the engine's exec, running
// the mysql or mariadb client over the container's Unix socket. It never opens a host port.
export const mysqlSeeder = Object.freeze<Seeder>({
  type: 'mysql',
  label: 'MySQL',
  // A MySQL schema is a database. The seed fills the one it connects to unless the overlay names others.
  schemas: (settings) => [required(settings.name)],
  connect: mysql,
  catalog: async (query, settings) => catalogModel(resultRows(await query(catalogSQL(settings.schemas)))),
  hasRows: async (query, table) => Boolean(resultRows(await query(existsSQL(table)))[0]?.[0]),
  keys: async (query, table, columns) => resultRows(await query(keysSQL(table, columns))),
  async insert(query, table, rows) {
    const [[status, count, committed] = []] = resultRows(await query(tableSQL(table, rows)));
    return committed && typeof status === 'string' ? { status, rows: Number(count) } : {};
  },
  readable: () => true,
  excluded: () => undefined,
});

export function seedDatabase(settings: Settings, report: Report, execute: Execute, signal: AbortSignal, timeoutMs?: number): Promise<void> {
  return seedWith(mysqlSeeder, settings, report, execute, signal, timeoutMs);
}
