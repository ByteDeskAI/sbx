import { Ajv } from 'ajv';
import type { Data } from '../compose/yaml.ts';
import { RunError } from '../run/errors.ts';
import type { Table, Outcome } from './contracts.ts';

const ajv = new Ajv({ strict: true });
const text = { type: 'string' };
const names = { type: 'array', items: text };
const flag = { type: 'boolean' };
const size = { type: 'integer', nullable: true };
const valid = ajv.compile<Table[]>({
  type: 'array', items: {
    type: 'object', required: ['name', 'schema', 'columns'],
    properties: {
      schema: text, name: text, kind: text, oid: { type: 'integer' }, external: flag, partition: flag,
      ancestors: { type: 'array', nullable: true, items: { type: 'integer' } }, foreignDescendant: flag,
      columns: { type: 'array', items: {
        type: 'object', required: ['name', 'type'],
        properties: { name: text, type: text, length: size, precision: size, scale: size,
          labels: { ...names, nullable: true }, notNull: flag, default: flag, identity: flag, generated: flag },
      } },
      unique: { type: 'array', items: { type: 'object', required: ['columns'],
        properties: { columns: names, nullsNotDistinct: flag } } },
      foreignKeys: { type: 'array', items: { type: 'object', required: ['schema', 'table', 'columns', 'references'],
        properties: { schema: text, table: text, columns: names, references: names, match: text } } },
    },
  },
});
const validRows = ajv.compile<Data[][]>({ type: 'array', items: { type: 'array' } });
const validOutcome = ajv.compile<Outcome>({ type: 'object', properties: {
  status: text, rows: { type: 'integer' }, constraint: { ...text, nullable: true }, sqlstate: text,
} });

function unexpected(): never {
  throw new RunError('SEED_RESPONSE', 'The database did not return the expected seed response.');
}
export function tables(value: unknown): Table[] { return valid(value) ? value : unexpected(); }
export function rows(value: unknown): Data[][] { return validRows(value) ? value : unexpected(); }
export function outcome(value: unknown): Outcome { return validOutcome(value) ? value : unexpected(); }
export function nameOf(value: unknown): string { return typeof value === 'string' ? value : unexpected(); }
export function numberOf(value: unknown): number | null {
  return value === null || typeof value === 'number' ? value : unexpected();
}
export function required<T>(value: T | undefined): T { return value === undefined ? unexpected() : value; }
export function entry<K, V>(groups: Map<Table, Map<K, V>>, table: Table, key: K, initial: V): V {
  const group = groups.get(table) ?? new Map<K, V>();
  groups.set(table, group);
  const value = group.get(key) ?? initial;
  group.set(key, value);
  return value;
}
export function sorted<K extends string | number, V>(groups?: Map<K, V>): V[] {
  return [...groups ?? []].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, item]) => item);
}
