import { createRegistry } from '../providers/registry.ts';
import { RunError } from '../run/errors.ts';
import { mysqlSeeder } from './mysql.js';
import { postgresSeeder } from './postgres.js';
import { sqliteSeeder } from './sqlite.js';
import { seedWith } from './steps.js';

/**
 * The seeder port. A seeder is the dialect for one kind of database. The shared steps in
 * steps.js keep the generator, the row limits, the fixed random seed, table ordering, the report
 * and cancellation.
 *
 * Rules every seeder keeps:
 * - Reach the database only through the `execute` it is given, which runs a command inside the
 *   database's own container. Never open a host port or use a network driver.
 * - Write only the tables it is asked to write.
 * - Stop when the signal aborts.
 *
 * @typedef {object} Seeder
 * @property {string} type Such as 'postgres'.
 * @property {string} label Name used in error messages.
 * @property {(settings: object, execute: Function, signal: AbortSignal, timeoutMs?: number) => Function} connect
 *   Returns `query`, which the other methods receive.
 * @property {(query: Function, settings: object) => Promise<object[]>} catalog Tables with columns
 *   whose `type` is one of `columnTypes` in generate.js. A column of any other type is unsupported.
 * @property {(query: Function, table: object) => Promise<boolean>} hasRows
 * @property {(query: Function, table: object, columns: string[]) => Promise<any[][]>} keys
 * @property {(query: Function, table: object, rows: any[][]) => Promise<{status: string, rows?: number}>} insert
 *   Status is 'seeded', 'existing', 'unsafe' or 'refused'.
 * @property {(table: object) => boolean} readable Whether keys can be read from the table.
 * @property {(table: object) => string | undefined} excluded A skip reason for a table the dialect never fills.
 * @property {(settings: object) => string[]} [schemas] The schemas a seed job fills when the overlay names none.
 *   Without it the default is `public`.
 * @property {boolean} [file] True when the database is a file in the container. The seed job then gives `file`
 *   in place of `user` and `name`.
 */
export const seeders = createRegistry('seeder', ['connect', 'catalog', 'hasRows', 'keys', 'insert', 'readable', 'excluded']);

seeders.register(postgresSeeder);
seeders.register(mysqlSeeder);
seeders.register(sqliteSeeder);

// A built-in dialect, or a seeder plug-in installed on this machine. Either way the shared steps run.
// `plugins` is `{ store, roots, pins }`, as the trust preflight approved it.
export async function seedDatabase(type, settings, report, execute, signal, timeoutMs, plugins) {
  if (seeders.has(type) || !plugins) return seedWith(seeders.get(type), settings, report, execute, signal, timeoutMs);
  const { selectPlugin } = await import('../plugins/provider.js');
  const { pluginSeeder } = await import('../plugins/seeder.js');
  let provider;
  try {
    provider = await selectPlugin('seeder', type, plugins);
  } catch (error) {
    throw new RunError(error.code, error.message, { plugin: type });
  }
  return pluginSeeder(provider).seed(settings, report, execute, signal, timeoutMs);
}
