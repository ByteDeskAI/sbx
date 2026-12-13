import type { Data } from '../compose/yaml.ts';
import type { Table, Column, Row } from './contracts.ts';
import { required } from './model.ts';
type Next = (size: number) => number;
import { createHash } from 'node:crypto';

export const maxTableRows = 1_000;
export const maxTotalRows = 10_000;
export const tableKey = (schema: string, name: string): string => JSON.stringify([schema, name]);
const keyOf = ({ schema, name }: Table) => tableKey(schema, name);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function orderTables<T extends Table>(tables: T[]): T[] {
  const remaining = new Map(tables.toSorted((a, b) => compare(a.schema, b.schema) || compare(a.name, b.name))
    .map((table) => [keyOf(table), table]));
  const ordered: T[] = [];
  while (remaining.size) {
    const available = (table: T, breakNullable: boolean) => (table.foreignKeys ?? []).every((fk) => {
      const target = tableKey(fk.schema, fk.table);
      if (target === keyOf(table) || !remaining.has(target)) return true;
      if (!breakNullable) return false;
      const nullable = fk.columns.filter((name) => !table.columns.find((column) => column.name === name)?.notNull);
      return fk.match === 'full' ? nullable.length === fk.columns.length : nullable.length > 0;
    });
    const pending = [...remaining.values()];
    // Break nullable cycles first. PostgreSQL judges inserts that still have missing references.
    const table = pending.find((item) => available(item, false)) ??
      pending.find((item) => available(item, true)) ?? required(pending[0]);
    ordered.push(table);
    remaining.delete(keyOf(table));
  }
  return ordered;
}

export class GenerationError extends Error {
  readonly code: string;
  constructor(code: string) {
    super('The schema could not be filled within the generation limits.');
    this.code = code;
  }
}

function randomSource(seed: number, table: Table): Next {
  let state = createHash('sha256').update(JSON.stringify([seed, table.schema, table.name])).digest().readUInt32LE();
  // Mulberry32, with explicit 32-bit arithmetic.
  return (size) => {
    state = (state + 0x6d2b79f5) | 0;
    let roll = Math.imul(state ^ (state >>> 15), 1 | state);
    roll ^= roll + Math.imul(roll ^ (roll >>> 7), 61 | roll);
    return Math.floor(((roll ^ (roll >>> 14)) >>> 0) / 4294967296 * size);
  };
}

const letters = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const characters = (next: Next, length: number, alphabet = letters) =>
  Array.from({ length }, () => alphabet[next(alphabet.length)]).join('');
const hex = (next: Next, length: number) => characters(next, length, '0123456789abcdef');
const day = 86_400_000;
const dateOrigin = Date.UTC(2001, 0, 1);
const date = (next: Next) => new Date(dateOrigin + next(16_000) * day).toISOString().slice(0, 10);
const time = (next: Next) => new Date(next(day)).toISOString().slice(11, 23);

function numeric(next: Next, precision = 10, scale = 3) {
  const length = Math.min(precision, 24);
  const digits = String(next(9) + 1) + characters(next, length - 1, '0123456789');
  if (scale <= 0) return digits + '0'.repeat(-scale);
  const padded = digits.padStart(scale + 1, '0');
  return padded.slice(0, -scale) + '.' + padded.slice(-scale);
}

// The column types the generator knows. A seeder maps its own database's types to these names in
// the catalog it returns. A column of any other type is reported as unsupported.
export const columnTypes = Object.freeze([
  'bool', 'int2', 'int4', 'int8', 'oid', 'numeric', 'money', 'float4', 'float8', 'enum', 'text', 'varchar', 'name',
  'bpchar', 'date', 'time', 'timetz', 'timestamp', 'timestamptz', 'interval', 'uuid', 'json', 'jsonb', 'bytea', 'inet',
  'cidr', 'macaddr', 'macaddr8', 'bit', 'varbit', 'array',
]);

// Numbers are positive so that ordinary range checks such as CHECK (price > 0) hold.
function setting(column: Column, next: Next): Data {
  const { length, type, labels, precision, scale } = column;
  switch (type) {
    case 'bool': return Boolean(next(2));
    case 'int2': return next(30_000) + 1;
    case 'int4': return next(1_000_000) + 1;
    case 'int8': return String(next(1_000_000) + 1);
    case 'oid': return next(2 ** 32);
    case 'numeric': return numeric(next, precision ?? undefined, scale ?? undefined);
    case 'money': return numeric(next, 8, 2);
    case 'float4':
    case 'float8': return (next(2 ** 23) + 1) / 256;
    case 'enum': return labels?.length ? required(labels[next(labels.length)]) : null;
    case 'text':
    case 'varchar':
    case 'name':
    case 'bpchar': return characters(next, Math.min(length ?? 16, 32));
    case 'date': return date(next);
    case 'time': return time(next);
    case 'timetz': return time(next) + '+00';
    case 'timestamp': return date(next) + 'T' + time(next);
    case 'timestamptz': return date(next) + 'T' + time(next) + 'Z';
    case 'interval': return next(20_000) + ' seconds';
    case 'uuid': return hex(next, 8) + '-' + hex(next, 4) + '-4' + hex(next, 3) + '-8' + hex(next, 3) + '-' + hex(next, 12);
    case 'json':
    case 'jsonb': return JSON.stringify({ token: characters(next, 12) });
    case 'bytea': return '\\x' + hex(next, 24);
    case 'inet': return '192.0.2.' + next(256);
    case 'cidr': return '192.0.2.' + next(256) + '/32';
    case 'macaddr': return ['02', ...Array.from({ length: 5 }, () => hex(next, 2))].join(':');
    case 'macaddr8': return ['02', ...Array.from({ length: 7 }, () => hex(next, 2))].join(':');
    case 'bit': return characters(next, Math.min(length ?? 1, 1000), '01');
    case 'varbit': return characters(next, Math.min(length ?? 24, 24), '01');
    case 'array': return '{}';
    default: return null;
  }
}

const omitted = (column: Column) => column.identity || column.generated;
const canonical = (value: Data | undefined) => value == null ? null : String(value);

export function generateRows(table: Table, count: number, seed: number, keys: Data[][][] = []): Row[] {
  if (!Number.isInteger(count) || count < 0 || count > maxTableRows || !Number.isSafeInteger(seed)) {
    throw new GenerationError('SEED_LIMIT');
  }
  const next = randomSource(seed, table);
  const rows: Row[] = [];
  const unique = (table.unique ?? []).map((index) => ({ ...index, seen: new Set<string>() }));
  const foreignKeys = table.foreignKeys ?? [];
  const names = new Map(table.columns.map((column) => [column.name, column]));
  const assignedByForeignKey = new Set(foreignKeys.flatMap(({ columns }) => columns));
  const foreignUnique = foreignKeys.map((fk) => unique.flatMap(({ columns, seen }) => {
    const positions = columns.map((name) => fk.columns.indexOf(name));
    return positions.includes(-1) ? [] : [{ positions, seen }];
  }));

  let cells = 0;
  function candidate() {
    cells += table.columns.length;
    if (cells > 100_000) throw new GenerationError('SEED_GENERATION_LIMIT');
    const row = new Map<string, Data>();
    for (const column of table.columns) {
      if (omitted(column) || column.default && !assignedByForeignKey.has(column.name)) continue;
      row.set(column.name, setting(column, next));
    }
    const assigned = new Map<string, Data>();
    for (const [index, fk] of foreignKeys.entries()) {
      if (fk.columns.some((name) => omitted(required(names.get(name))))) continue;
      let pool = keys[index] ?? [];
      if (table.schema === fk.schema && table.name === fk.table) {
        pool = [...rows, Object.fromEntries(row)].map((item) => fk.references.map((name) => item[name] ?? null));
      }
      const eligible = pool.filter((tuple) => tuple.every((value, i) => value != null &&
        (!assigned.has(required(fk.columns[i])) || canonical(assigned.get(required(fk.columns[i]))) === canonical(value))) &&
        required(foreignUnique[index]).every(({ positions, seen }) =>
          !seen.has(JSON.stringify(positions.map((position) => canonical(tuple[position]))))));
      let tuple = eligible.length ? eligible[next(eligible.length)] : null;
      if (!tuple && fk.columns.some((name) => !required(names.get(name)).notNull) &&
          (fk.match !== 'full' || fk.columns.every((name) => !required(names.get(name)).notNull))) {
        tuple = fk.columns.map((name) => required(names.get(name)).notNull ? row.get(name) ?? null : null);
      }
      if (!tuple && pool.some((values) => values.every((value) => value != null))) return null;
      if (!tuple) continue; // The database reports an unsatisfied required reference.
      for (const [i, name] of fk.columns.entries()) {
        if (assigned.has(name) && canonical(assigned.get(name)) !== canonical(tuple[i])) return null;
        row.set(name, tuple[i] ?? null);
        assigned.set(name, tuple[i] ?? null);
      }
    }
    if ([...row].some(([name, value]) => value == null && required(names.get(name)).notNull)) {
      throw new GenerationError('SEED_TYPE_UNSUPPORTED');
    }
    return row;
  }

  while (rows.length < count) {
    let accepted = false;
    for (let attempt = 0; attempt < 256; attempt++) {
      const row = candidate();
      if (!row) continue;
      const signatures = unique.map(({ columns, nullsNotDistinct }) => {
        if (columns.some((name) => !row.has(name) || row.get(name) === null && !nullsNotDistinct)) return null;
        return JSON.stringify(columns.map((name) => canonical(row.get(name))));
      });
      if (signatures.some((signature, i) => signature !== null && required(unique[i]).seen.has(signature))) continue;
      signatures.forEach((signature, i) => { if (signature !== null) required(unique[i]).seen.add(signature); });
      rows.push(Object.fromEntries(row));
      accepted = true;
      break;
    }
    if (!accepted) throw new GenerationError('SEED_UNIQUE_LIMIT');
  }
  return rows;
}
