import type { Report, Seeder, Settings } from './contracts.ts';
import type { Execute } from './client.ts';
import type { selectPlugin as select } from '../plugins/provider.ts';
import { createRegistry } from '../providers/registry.ts';
import { RunError } from '../run/errors.ts';
import { mysqlSeeder } from './mysql.ts';
import { postgresSeeder } from './postgres.ts';
import { sqliteSeeder } from './sqlite.ts';
import { seedWith } from './steps.ts';

/**
 * The seeder port. A seeder is the dialect for one kind of database. The shared steps in
 * steps.ts keep the generator, the row limits, the fixed random seed, table ordering, the report
 * and cancellation.
 *
 * Rules every seeder keeps:
 * - Reach the database only through the `execute` it is given, which runs a command inside the
 *   database's own container. Never open a host port or use a network driver.
 * - Write only the tables it is asked to write.
 * - Stop when the signal aborts.
 *
 */
export const seeders = createRegistry<Seeder>('seeder', ['connect', 'catalog', 'hasRows', 'keys', 'insert', 'readable', 'excluded']);

seeders.register(postgresSeeder);
seeders.register(mysqlSeeder);
seeders.register(sqliteSeeder);

// A built-in dialect, or a seeder plug-in installed on this machine. Either way the shared steps run.
// `plugins` is `{ store, roots, pins }`, as the trust preflight approved it.
export async function seedDatabase(type: string, settings: Settings, report: Report, execute: Execute,
  signal: AbortSignal, timeoutMs?: number, plugins?: Parameters<typeof select>[2]): Promise<void> {
  if (seeders.has(type) || !plugins) return seedWith(seeders.get(type), settings, report, execute, signal, timeoutMs);
  const { selectPlugin } = await import('../plugins/provider.ts');
  const { pluginSeeder } = await import('../plugins/seeder.ts');
  let provider;
  try {
    provider = await selectPlugin('seeder', type, plugins);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    throw new RunError(error.code, error.message, { plugin: type });
  }
  return pluginSeeder(provider).seed(settings, report, execute, signal, timeoutMs);
}
