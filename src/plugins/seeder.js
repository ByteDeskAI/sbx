import { DiscoveryError } from '../errors.ts';
import { RunError } from '../run/errors.ts';
import { boundedExecute, maxStatement } from '../seed/client.js';
import { GenerationError } from '../seed/generate.js';
import { seedWith } from '../seed/steps.js';

export const seedLimits = Object.freeze({ outputBytes: 256 * 1024 });

const cut = (text) => Buffer.from(String(text ?? '')).subarray(0, seedLimits.outputBytes).toString('utf8');
// What a dialect needs to know of the job. Row counts, table rules and the random seed stay in the core.
const neutral = ({ user, name, file, schemas }) =>
  ({ ...(user !== undefined && { user }), ...(name !== undefined && { name }), ...(file !== undefined && { file }), schemas });

/**
 * A seeder dialect backed by one plug-in session. For every step the plug-in is asked twice: first
 * for the argv of the step, then to read what that argv printed. The core runs the argv through its
 * own `execute` inside the database container. So the plug-in only builds statements and parses
 * output. The shared steps keep the limits, the table order, the report and cancellation.
 */
export function pluginDialect(session, type) {
  const response = () => new RunError('SEED_RESPONSE', `${type} did not return the expected seed response.`);
  return {
    type, label: type,
    connect(settings, execute, signal, timeoutMs) {
      const { run } = boundedExecute(type, execute, signal, timeoutMs);
      const sent = neutral(settings);
      return async (op, params, field) => {
        const step = { op, settings: sent, ...params };
        const result = await run(async () => {
          const { argv } = await session.seed({ ...step, phase: 'build' });
          if (!argv) throw response();
          if (argv.some((part) => Buffer.byteLength(part) > maxStatement)) throw new GenerationError('SEED_STATEMENT_LIMIT');
          return argv;
        });
        // The rows went to the database. They are not sent to the plug-in a second time.
        const { rows: _rows, ...asked } = step;
        const output = { code: result.code, stdout: cut(result.stdout), stderr: cut(result.stderr) };
        const reply = await session.seed({ ...asked, phase: 'parse', output });
        if (reply.failed) throw new RunError('SEED_QUERY', `${type} refused a seed statement.`, { sqlstate: reply.failed });
        if (!Object.hasOwn(reply, field)) throw response();
        return reply;
      };
    },
    catalog: async (query) => (await query('catalog', {}, 'tables')).tables,
    hasRows: async (query, table) => (await query('hasRows', { table }, 'hasRows')).hasRows,
    keys: async (query, table, columns) => (await query('keys', { table, columns }, 'keys')).keys,
    insert: (query, table, rows) => query('insert', { table, rows }, 'status'),
    readable: (table) => table.readable !== false,
    excluded: (table) => table.excluded,
  };
}

/**
 * The seeder port, filled by an installed seeder plug-in. `seed` runs the shared seed steps with
 * the plug-in as the dialect. A plug-in that fails ends the job with its PLUGIN_ code.
 */
export function pluginSeeder(provider) {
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
        throw new RunError(error.code, error.message, { plugin: type });
      } finally {
        await session?.close();
      }
    },
  };
}
