import type { Execute } from '../seed/client.ts';
import type { DataObject, Data } from '../compose/yaml.ts';
import type { Session, Seed, SeedReply } from './methods.ts';
import type { PluginProvider } from './provider.ts';

interface Settings { user?: string; name?: string; file?: string; schemas: string[] }
interface Report { seed: number; tables: DataObject[] }
type Fields = 'tables' | 'hasRows' | 'keys' | 'status';
type Reply<F extends Fields> = Extract<SeedReply, { [K in F]: Data }>;
type Params = Pick<Seed, 'table' | 'rows' | 'columns'>;
type Query = <F extends Fields>(op: Seed['op'], params: Params, field: F) => Promise<Reply<F>>;
interface Dialect {
  type: string;
  label: string;
  connect(settings: Settings, execute: Execute, signal: AbortSignal, timeoutMs?: number): Query;
  catalog(query: Query): Promise<DataObject[]>;
  hasRows(query: Query, table: DataObject): Promise<boolean>;
  keys(query: Query, table: DataObject, columns: string[]): Promise<Data[]>;
  insert(query: Query, table: DataObject, rows: Data[]): Promise<Reply<'status'>>;
  readable(table: DataObject): boolean;
  excluded(table: DataObject): Data | undefined;
}
interface Seeder {
  type: string;
  label: string;
  plugin: PluginProvider<'seeder'>['plugin'];
  seed(settings: Settings, report: Report, execute: Execute, signal: AbortSignal, timeoutMs?: number): Promise<void>;
}
function hasField<F extends Fields>(reply: SeedReply, field: F): reply is Reply<F> {
  return Object.hasOwn(reply, field);
}
import { DiscoveryError } from '../errors.ts';
import { RunError } from '../run/errors.ts';
import { boundedExecute, maxStatement } from '../seed/client.ts';
import { GenerationError } from '../seed/generate.js';
import { seedWith } from '../seed/steps.js';

export const seedLimits = Object.freeze({ outputBytes: 256 * 1024 });

const cut = (text: string) => Buffer.from(String(text ?? '')).subarray(0, seedLimits.outputBytes).toString('utf8');
// What a dialect needs to know of the job. Row counts, table rules and the random seed stay in the core.
const neutral = ({ user, name, file, schemas }: Settings) =>
  ({ ...(user !== undefined && { user }), ...(name !== undefined && { name }), ...(file !== undefined && { file }), schemas });

/**
 * A seeder dialect backed by one plug-in session. For every step the plug-in is asked twice: first
 * for the argv of the step, then to read what that argv printed. The core runs the argv through its
 * own `execute` inside the database container. So the plug-in only builds statements and parses
 * output. The shared steps keep the limits, the table order, the report and cancellation.
 */
export function pluginDialect(session: Session<'seeder'>, type: string): Dialect {
  const response = () => new RunError('SEED_RESPONSE', `${type} did not return the expected seed response.`);
  return {
    type, label: type,
    connect(settings, execute, signal, timeoutMs) {
      const { run } = boundedExecute(type, execute, signal, timeoutMs);
      const sent = neutral(settings);
      return async (op, params, field) => {
        const step = { op, settings: sent, ...params };
        const result = await run(async () => {
          const built = await session.seed({ ...step, phase: 'build' });
          if (!('argv' in built)) throw response();
          const { argv } = built;
          if (argv.some((part) => Buffer.byteLength(part) > maxStatement)) throw new GenerationError('SEED_STATEMENT_LIMIT');
          return argv;
        });
        // The rows went to the database. They are not sent to the plug-in a second time.
        const { rows: _rows, ...asked } = step;
        const output = { code: result.code, stdout: cut(result.stdout), stderr: cut(result.stderr) };
        const reply = await session.seed({ ...asked, phase: 'parse', output });
        if ('failed' in reply) throw new RunError('SEED_QUERY', `${type} refused a seed statement.`, { sqlstate: reply.failed });
        if (!hasField(reply, field)) throw response();
        return reply;
      };
    },
    catalog: async (query) => (await query('catalog', {}, 'tables')).tables,
    hasRows: async (query, table) => (await query('hasRows', { table }, 'hasRows')).hasRows,
    keys: async (query, table, columns) => (await query('keys', { table, columns }, 'keys')).keys,
    insert: (query, table, rows) => query('insert', { table, rows }, 'status'),
    readable: (table) => table['readable'] !== false,
    excluded: (table) => table['excluded'],
  };
}

/**
 * The seeder port, filled by an installed seeder plug-in. `seed` runs the shared seed steps with
 * the plug-in as the dialect. A plug-in that fails ends the job with its PLUGIN_ code.
 */
export function pluginSeeder(provider: PluginProvider<'seeder'>): Seeder {
  const type = provider.type;
  return {
    type, label: type, plugin: provider.plugin,
    async seed(settings, report, execute, signal, timeoutMs) {
      let session;
      try {
        session = await provider.open();
        await seedWith(pluginDialect(session, type), settings, report, execute, signal, timeoutMs);
      } catch (error) {
        if (!(error instanceof DiscoveryError)) throw error;
        throw new RunError(String(error.code), error.message, { plugin: type });
      } finally {
        await session?.close();
      }
    },
  };
}
