import type { Data } from '../compose/yaml.ts';
import type { Entry, Report, Rule, Seeder, Settings, Table } from './contracts.ts';
import type { Execute } from './client.ts';
import { required } from './model.ts';
import { RunError } from '../run/errors.ts';
import { GenerationError, generateRows, maxTotalRows, orderTables, tableKey } from './generate.ts';

export const maxTables = 256;
const sqlstate = /^[0-9A-Z]{5}$/;

const noProcess = <Q>(seeder: Seeder<Q>, table: Table, rule: Rule | undefined, partitionPolicy: Set<number>) => {
  if (rule?.app) return { status: 'app' };
  if (rule?.skip !== undefined) return { status: 'skipped', reason: 'SEED_CONFIG_SKIP' };
  const reason = seeder.excluded(table);
  if (reason) return { status: 'skipped', reason };
  if (table.oid !== undefined && partitionPolicy.has(table.oid)) return { status: 'skipped', reason: 'SEED_PARTITION_POLICY' };
  return undefined;
};

// The seed steps are the same for every database: read the catalog, order tables by their foreign
// keys, generate rows from a fixed seed, and write each empty table once, within the row limits.
// A seeder supplies only the dialect: how to connect, read the catalog, read keys and insert rows.
export async function seedWith<Q>(seeder: Seeder<Q>, settings: Settings, report: Report, execute: Execute,
  signal: AbortSignal, timeoutMs?: number): Promise<void> {
  const query = seeder.connect(settings, execute, signal, timeoutMs);
  const model = await seeder.catalog(query, settings);
  if (!Array.isArray(model) || model.length > maxTables) {
    throw new RunError('SEED_CATALOG_LIMIT', 'Seed jobs support at most 256 catalog tables including referenced tables.');
  }
  const byKey = new Map(model.map((table) => [tableKey(table.schema, table.name), table]));
  const selected = model.filter((table) => !table.external);
  if (!selected.length) {
    throw new RunError('SEED_NO_TABLES', 'No table was found in the seed schemas. Run the seed after the app creates them.');
  }
  const out = new Map<Table, Entry>();
  for (const table of selected) {
    const entry = { schema: table.schema, table: table.name, status: 'skipped', reason: 'SEED_INTERRUPTED' };
    out.set(table, entry);
    report.tables.push(entry);
  }
  report.tables.sort((a, b) => a.schema < b.schema ? -1 : a.schema > b.schema ? 1 :
    a.table < b.table ? -1 : a.table > b.table ? 1 : 0);
  const overrides = new Map<Table, Rule>();
  for (const [key, rule] of Object.entries(settings.tables)) {
    const matches = selected.filter(({ schema, name }) => schema + '.' + name === key);
    if (matches.length !== 1) {
      throw new RunError('SEED_TABLE_UNKNOWN', 'A seed rule must identify exactly one table in the selected schemas.');
    }
    overrides.set(required(matches[0]), rule);
  }
  const partitionPolicy = new Set([...overrides.keys()].flatMap(({ ancestors }) => ancestors ?? []));
  const pending: Table[] = [];
  let explicitFailed = false;
  for (const table of selected) {
    const rule = overrides.get(table);
    const outcome = noProcess(seeder, table, rule, partitionPolicy);
    if (outcome) {
      const entry = required(out.get(table));
      delete entry.reason;
      Object.assign(entry, outcome);
      if (rule?.rows !== undefined) explicitFailed = true;
    } else pending.push(table);
  }
  const order = orderTables(pending);
  const cache = new Map<string, Data[][]>();
  let written = 0;
  for (const table of order) {
    const entry = required(out.get(table));
    const rule = overrides.get(table);
    const count = rule?.rows ?? settings.rows;
    try {
      signal.throwIfAborted();
      if (await seeder.hasRows(query, table)) {
        Object.assign(entry, { status: 'skipped', reason: 'SEED_NOT_EMPTY' });
      } else if (written + count > maxTotalRows) {
        Object.assign(entry, { status: 'skipped', reason: 'SEED_TOTAL_LIMIT' });
      } else {
        const keys: Data[][][] = [];
        for (const fk of table.foreignKeys ?? []) {
          const target = byKey.get(tableKey(fk.schema, fk.table));
          const key = JSON.stringify([fk.schema, fk.table, fk.references]);
          if (target && target !== table && seeder.readable(target)) {
            if (!cache.has(key)) cache.set(key, await seeder.keys(query, target, fk.references));
            keys.push(required(cache.get(key)));
          } else keys.push([]);
        }
        const rows = generateRows(table, count, report.seed, keys);
        const result = await seeder.insert(query, table, rows);
        if (result.status === 'seeded' && result.rows === count) {
          delete entry.reason;
          Object.assign(entry, { status: 'seeded', rows: count });
          written += count;
          cache.clear();
        } else if (result.status === 'existing') {
          Object.assign(entry, { status: 'skipped', reason: 'SEED_NOT_EMPTY' });
        } else if (result.status === 'unsafe') {
          Object.assign(entry, { status: 'skipped', reason: 'SEED_UNSAFE_TABLE' });
        } else if (result.status === 'refused' && result.sqlstate && sqlstate.test(result.sqlstate)) {
          Object.assign(entry, { status: 'skipped', reason: 'SEED_REFUSED', sqlstate: result.sqlstate,
            ...(typeof result.constraint === 'string' && Buffer.byteLength(result.constraint) <= 63 &&
              { constraint: result.constraint }) });
        } else throw new RunError('SEED_RESPONSE', `${seeder.label} did not return the expected table result.`);
      }
    } catch (error) {
      if (!(error instanceof GenerationError) && (!(error instanceof RunError) || error.code !== 'SEED_QUERY')) throw error;
      Object.assign(entry, { status: 'skipped', reason: error instanceof GenerationError ? error.code : 'SEED_REFUSED',
        ...('sqlstate' in error && typeof error.sqlstate === 'string' && { sqlstate: error.sqlstate }) });
    }
    if (entry.status !== 'seeded' && rule?.rows !== undefined) explicitFailed = true;
  }
  if (explicitFailed) throw new RunError('SEED_TABLE_FAILED', 'At least one table with an explicit row count could not be seeded.');
}
