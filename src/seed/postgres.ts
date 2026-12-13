import { required, tables, rows as resultRows, outcome } from './model.ts';
import type { Execute } from './client.ts';
import type { Table, Row, Settings, Report, Seeder, Sql } from './contracts.ts';
import { performance } from 'node:perf_hooks';
import { RunError } from '../run/errors.ts';
import { GenerationError, maxTableRows } from './generate.ts';
import { maxTables, seedWith } from './steps.ts';

const maxStatement = 96 * 1024; // One argv element must also fit the Linux exec limit.
const defaultJobMs = 120_000;
const maxJobMs = 600_000;
const loginName = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/;

function sqlString(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new GenerationError('SEED_INVALID_VALUE');
  return value;
}

export const identifier = (value: string): string => '"' + sqlString(value).replaceAll('"', '""') + '"';
export function literal(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && !Number.isFinite(value)) throw new GenerationError('SEED_INVALID_VALUE');
  return "E'" + sqlString(String(value)).replaceAll('\\', '\\\\').replaceAll("'", "''") + "'";
}

const qualified = ({ schema, name }: Table) => identifier(schema) + '.' + identifier(name);
const fromRelation = (table: Table) => (table.kind === 'p' ? '' : 'ONLY ') + qualified(table);
const descendantSQL = (oid: string) => `
  WITH RECURSIVE descendants(id) AS (
    SELECT ${oid}
    UNION
    SELECT i.inhrelid FROM pg_inherits i JOIN descendants d ON i.inhparent = d.id
  )
  SELECT 1 FROM descendants d JOIN pg_class c ON c.oid = d.id WHERE c.relkind = 'f'`;

function catalogSQL(schemas: string[]) {
  return `
  WITH RECURSIVE selected AS (
    SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN (${schemas.map(literal).join(', ')})
      AND n.nspname <> 'information_schema' AND left(n.nspname::text, 3) <> 'pg_'
      AND c.relkind IN ('r', 'p', 'f')
    ORDER BY c.oid LIMIT ${maxTables + 1}
  ), candidates AS (
    SELECT oid FROM selected
    UNION
    SELECT con.confrelid FROM pg_constraint con JOIN selected s ON s.oid = con.conrelid WHERE con.contype = 'f'
  ), rels AS (
    SELECT c.oid, c.relkind, c.relispartition, n.nspname, c.relname,
      NOT EXISTS (SELECT 1 FROM selected s WHERE s.oid = c.oid) AS external
    FROM candidates r JOIN pg_class c ON c.oid = r.oid JOIN pg_namespace n ON n.oid = c.relnamespace
    ORDER BY c.oid LIMIT ${maxTables + 1}
  ), attrs AS (
    SELECT a.attrelid, a.attname, a.attnum, a.atttypid, a.atttypmod, a.attnotnull, a.atthasdef,
      a.attidentity, a.attgenerated
    FROM pg_attribute a JOIN rels r ON a.attrelid = r.oid
    WHERE a.attnum > 0 AND NOT a.attisdropped
  ), types(rel, num, oid, modifier, required, has_default) AS (
    SELECT a.attrelid, a.attnum, a.atttypid, a.atttypmod, a.attnotnull, a.atthasdef FROM attrs a
    UNION ALL
    SELECT d.rel, d.num, t.typbasetype, CASE WHEN d.modifier = -1 THEN t.typtypmod ELSE d.modifier END,
      d.required OR t.typnotnull, d.has_default OR t.typdefaultbin IS NOT NULL
    FROM types d JOIN pg_type t ON t.oid = d.oid WHERE t.typtype = 'd'
  ), column_model AS (
    SELECT a.attrelid, json_agg(json_build_object(
      'name', a.attname, 'notNull', d.required, 'default', d.has_default,
      'identity', a.attidentity <> '', 'generated', a.attgenerated <> '',
      'type', CASE WHEN t.typtype = 'e' THEN 'enum' WHEN t.typcategory = 'A' THEN 'array'
        WHEN n.nspname = 'pg_catalog' THEN t.typname::text ELSE 'unsupported' END,
      'length', CASE WHEN d.modifier < 0 THEN NULL WHEN t.typname IN ('varchar', 'bpchar') THEN d.modifier - 4
        WHEN t.typname IN ('bit', 'varbit') THEN d.modifier END,
      'precision', CASE WHEN t.typname = 'numeric' AND d.modifier >= 4 THEN (d.modifier - 4) >> 16 END,
      'scale', CASE WHEN t.typname = 'numeric' AND d.modifier >= 4 THEN (((d.modifier - 4) & 2047) # 1024) - 1024 END,
      'labels', CASE WHEN t.typtype = 'e' THEN (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder)
        FROM pg_enum e WHERE e.enumtypid = t.oid) END
    ) ORDER BY a.attnum) AS columns
    FROM attrs a JOIN types d ON (d.rel, d.num) = (a.attrelid, a.attnum)
    JOIN pg_type t ON t.oid = d.oid AND t.typtype <> 'd'
    JOIN pg_namespace n ON n.oid = t.typnamespace GROUP BY a.attrelid
  ), unique_model AS (
    SELECT i.indrelid, json_agg(json_build_object('columns', cols.names, 'nullsNotDistinct', i.indnullsnotdistinct)
      ORDER BY idx.relname COLLATE "C") AS indexes
    FROM pg_index i JOIN rels r ON r.oid = i.indrelid JOIN pg_class idx ON idx.oid = i.indexrelid
    CROSS JOIN LATERAL (
      SELECT json_agg(a.attname ORDER BY k.seq) AS names
      FROM unnest(i.indkey) WITH ORDINALITY k(num,seq)
      JOIN attrs a ON a.attrelid = i.indrelid AND a.attnum = k.num
      WHERE k.seq <= i.indnkeyatts
    ) cols
    WHERE i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL
    GROUP BY i.indrelid
  ), foreign_model AS (
    SELECT con.conrelid, json_agg(json_build_object(
      'schema', n.nspname, 'table', c.relname, 'match', CASE con.confmatchtype WHEN 'f' THEN 'full' ELSE 'simple' END,
      'columns', (SELECT json_agg(a.attname ORDER BY k.seq)
        FROM unnest(con.conkey) WITH ORDINALITY k(num,seq)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num),
      'references', (SELECT json_agg(a.attname ORDER BY k.seq)
        FROM unnest(con.confkey) WITH ORDINALITY k(num,seq)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.num)
    ) ORDER BY con.conname COLLATE "C", n.nspname COLLATE "C", c.relname COLLATE "C") AS keys
    FROM pg_constraint con JOIN rels r ON r.oid = con.conrelid
    JOIN pg_class c ON c.oid = con.confrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE con.contype = 'f' GROUP BY con.conrelid
  )
  SELECT coalesce(json_agg(json_build_object(
    'oid', r.oid::bigint, 'schema', r.nspname, 'name', r.relname, 'kind', r.relkind,
    'partition', r.relispartition, 'external', r.external,
    'ancestors', CASE WHEN r.relispartition THEN (
      WITH RECURSIVE ancestors(id) AS (
        SELECT inhparent FROM pg_inherits WHERE inhrelid = r.oid
        UNION
        SELECT i.inhparent FROM pg_inherits i JOIN ancestors a ON i.inhrelid = a.id
      ) SELECT json_agg(id::bigint) FROM ancestors
    ) END,
    'foreignDescendant', r.relkind = 'p' AND EXISTS (${descendantSQL('r.oid')}),
    'columns', coalesce(m.columns, '[]'), 'unique', coalesce(u.indexes, '[]'), 'foreignKeys', coalesce(f.keys, '[]')
  )), '[]')
  FROM rels r LEFT JOIN column_model m ON m.attrelid = r.oid
  LEFT JOIN unique_model u ON u.indrelid = r.oid LEFT JOIN foreign_model f ON f.conrelid = r.oid`;
}

export function buildInsert(table: Table, rows: Row[]): string {
  const into = 'INSERT INTO ' + qualified(table);
  if (!rows.length) return '';
  const columns = Object.keys(required(rows[0]));
  if (!columns.length) return into + ' DEFAULT VALUES';
  const values = rows.map((row) => '(' + columns.map((name) => literal(row[name])).join(', ') + ')');
  return into + ' (' + columns.map(identifier).join(', ') + ') VALUES ' + values.join(', ');
}

function oidOf(table: Table) {
  if (table.oid === undefined || !Number.isInteger(table.oid) || table.oid < 1 || table.oid >= 2 ** 32) {
    throw new RunError('SEED_CATALOG', 'PostgreSQL returned an invalid table identity.');
  }
  return table.oid + '::oid';
}

const condition = (table: Table) => `EXISTS (SELECT 1 FROM pg_class
  WHERE oid = ${oidOf(table)} AND oid = to_regclass(${literal(qualified(table))})
    AND (relkind = 'r' OR relkind = 'p' AND NOT EXISTS (${descendantSQL(oidOf(table))})))`;
const lockSQL = (table: Table, write: boolean) => 'LOCK TABLE ' + (table.kind === 'p' ? '' : 'ONLY ') + qualified(table) +
  ' IN ' + (write || table.kind === 'p' ? 'SHARE ROW EXCLUSIVE' : 'ACCESS SHARE') + ' MODE';

function guardedRead(table: Table, query: string, fallback: string) {
  const body = `
  DECLARE result json := ${literal(fallback)};
  BEGIN
    IF ${condition(table)} THEN
      ${lockSQL(table, false)};
      IF ${condition(table)} THEN
        EXECUTE ${literal(query)} INTO result;
      END IF;
    END IF;
    PERFORM set_config('sbx.seed_result', result::text, true);
  END;`;
  return `DO ${literal(body)}; SELECT current_setting('sbx.seed_result')`;
}

const existsSQL = (table: Table) => guardedRead(table,
  `SELECT to_json(EXISTS (SELECT 1 FROM ${fromRelation(table)}))`, 'false');

function tableSQL(table: Table, rows: Row[]) {
  const insert = buildInsert(table, rows);
  const repeatedDefaults = insert.endsWith(' DEFAULT VALUES');
  const statement = rows.length === 0 ? 'NULL;' :
    repeatedDefaults ? `FOR i IN 1..${rows.length} LOOP
      EXECUTE ${literal(insert)};
      GET DIAGNOSTICS affected = ROW_COUNT;
      inserted := inserted + affected;
    END LOOP;` : `EXECUTE ${literal(insert)}; GET DIAGNOSTICS inserted = ROW_COUNT;`;
  const body = `
  DECLARE result json; state text; constraint_name text; inserted bigint := 0; affected bigint;
  BEGIN
    IF NOT ${condition(table)} THEN
      result := '{"status":"unsafe"}';
    ELSE
      ${lockSQL(table, true)};
      IF NOT ${condition(table)} OR EXISTS (
        SELECT 1 FROM pg_rewrite WHERE ev_class = ${oidOf(table)} AND ev_type = '3'
      ) THEN
        result := '{"status":"unsafe"}';
      ELSIF EXISTS (SELECT 1 FROM ${fromRelation(table)}) THEN
        result := '{"status":"existing"}';
      ELSE
        -- The app's triggers may use unqualified names, which resolve as they would for the app.
        PERFORM set_config('search_path', ${literal(identifier(table.schema) + ', public')}, true);
        ${statement}
        SET CONSTRAINTS ALL IMMEDIATE;
        PERFORM set_config('search_path', 'pg_catalog', true);
        IF inserted <> ${rows.length} THEN
          RAISE EXCEPTION USING ERRCODE = 'P0001';
        END IF;
        result := json_build_object('status', 'seeded', 'rows', inserted);
      END IF;
    END IF;
    PERFORM set_config('sbx.seed_result', result::text, true);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, constraint_name = CONSTRAINT_NAME;
    PERFORM set_config('sbx.seed_result', json_build_object(
      'status', 'refused', 'sqlstate', state, 'constraint',
      CASE WHEN EXISTS (SELECT 1 FROM pg_constraint WHERE conname::text = constraint_name)
        OR EXISTS (SELECT 1 FROM pg_class WHERE relname::text = constraint_name AND relkind IN ('i', 'I'))
        THEN constraint_name END
    )::text, true);
  END;`;
  return `DO ${literal(body)}; SELECT current_setting('sbx.seed_result')`;
}

function keysSQL(table: Table, columns: string[]) {
  const values = columns.map((name) => identifier(name) + '::text');
  // Sort the serialized text with the C collation. Text transport retains exact numerics and bytes.
  const query = `SELECT coalesce(json_agg(k::json ORDER BY k), '[]') FROM (
    SELECT json_build_array(${values.join(', ')})::text COLLATE "C" AS k FROM ${fromRelation(table)}
    WHERE ${columns.map((name) => identifier(name) + ' IS NOT NULL').join(' AND ')}
    ORDER BY k LIMIT ${maxTableRows}
  ) AS keys`;
  return guardedRead(table, query, '[]');
}

function psql(settings: Settings, execute: Execute, signal: AbortSignal, timeoutMs?: number): Sql {
  if (![settings.user, settings.name].every((name) => typeof name === 'string' && loginName.test(name))) {
    throw new RunError('SEED_CONNECTION', 'The PostgreSQL role and database must be literal names.');
  }
  const budget = Math.min(timeoutMs ?? defaultJobMs, maxJobMs);
  const deadline = performance.now() + budget;
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
  return async (sql) => {
    signal.throwIfAborted();
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new RunError('JOB_TIMEOUT', 'The seed job exceeded its deadline.');
    if (Buffer.byteLength(sql) > maxStatement) throw new GenerationError('SEED_STATEMENT_LIMIT');
    const argv = [
      '/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'LC_ALL=C',
      'PGCLIENTENCODING=UTF8', 'PGPASSFILE=/dev/null', 'PGCONNECT_TIMEOUT=2',
      'PGOPTIONS=-c search_path=pg_catalog -c row_security=off -c DateStyle=ISO -c TimeZone=UTC' +
        ' -c client_min_messages=error -c lock_timeout=5000 -c statement_timeout=' + remaining,
      'psql', '--no-psqlrc', '--no-password', '--quiet', '--tuples-only', '--no-align',
      '--host=/var/run/postgresql', '--port=5432', '--username=' + settings.user, '--dbname=' + settings.name,
      '--set=ON_ERROR_STOP=1', '--set=VERBOSITY=sqlstate', '-c', sql,
    ];
    let result;
    try {
      result = await execute(argv, { timeoutMs: remaining, signal: attempt });
    } catch (error) {
      signal.throwIfAborted();
      if (attempt.aborted) throw new RunError('JOB_TIMEOUT', 'The seed job exceeded its deadline.');
      if (error instanceof Error && 'code' in error && error.code === 'ENGINE_EXEC_START') {
        throw new RunError('SEED_PSQL_UNAVAILABLE', 'Could not start psql in the owned image.');
      }
      throw error;
    }
    signal.throwIfAborted();
    if (attempt.aborted) throw new RunError('JOB_TIMEOUT', 'The seed job exceeded its deadline.');
    if ([126, 127].includes(result.code) || result.code === 1 && /^env:.*psql/m.test(result.stderr)) {
      throw new RunError('SEED_PSQL_UNAVAILABLE', 'The owned image needs a usable psql executable.');
    }
    if (result.code === 2) {
      if (/no password supplied|password authentication failed/i.test(result.stderr)) {
        throw new RunError('SEED_PASSWORD_REQUIRED', 'Use a PostgreSQL role that can log in over the container socket without a password.');
      }
      throw new RunError('SEED_CONNECTION', 'Could not connect to PostgreSQL over the owned container socket.');
    }
    if (result.code !== 0) {
      if (/\b57014\b/.test(result.stderr)) throw new RunError('JOB_TIMEOUT', 'The seed job exceeded its deadline.');
      const state = /^(?:ERROR|FATAL):\s+([0-9A-Z]{5})\s*$/m.exec(result.stderr)?.[1];
      throw new RunError('SEED_QUERY', 'PostgreSQL refused a seed query.', { ...(state && { sqlstate: state }) });
    }
    try { const value: unknown = JSON.parse(result.stdout); return value; }
    catch { throw new RunError('SEED_RESPONSE', 'PostgreSQL did not return the expected seed response.'); }
  };
}

const foreign = (table: Table) => table.kind === 'f' || table.foreignDescendant;

// Extension point 4: the PostgreSQL dialect. It reaches the database only through the engine's exec,
// running psql over the container's Unix socket. It never opens a host port.
export const postgresSeeder = Object.freeze<Seeder>({
  type: 'postgres',
  label: 'PostgreSQL',
  connect: psql,
  catalog: async (query, settings) => tables(await query(catalogSQL(settings.schemas))),
  async hasRows(query, table) {
    const value = await query(existsSQL(table));
    if (typeof value !== 'boolean') throw new RunError('SEED_RESPONSE', 'Expected a PostgreSQL existence result.');
    return value;
  },
  keys: async (query, table, columns) => resultRows(await query(keysSQL(table, columns))),
  insert: async (query, table, rows) => outcome(await query(tableSQL(table, rows))),
  readable: (table) => !foreign(table),
  excluded(table) {
    if (foreign(table)) return 'SEED_FOREIGN_TABLE';
    if (table.partition) return 'SEED_PARTITION_CHILD';
    return undefined;
  },
});

export function seedDatabase(settings: Settings, report: Report, execute: Execute, signal: AbortSignal, timeoutMs?: number): Promise<void> {
  return seedWith(postgresSeeder, settings, report, execute, signal, timeoutMs);
}
